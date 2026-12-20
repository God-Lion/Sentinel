import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReplayEventLedger } from '../src/core/server/event_ledger.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';
import { toOtlpPayload } from '../src/core/telemetry/trace_store.js';
import { StaleEpochError } from '../src/core/utils/lease.js';

describe('Phase 4 — Audit/event retention, secret redaction, and fault-injection recovery', () => {
  it('redacts secrets across ReplayEventLedger, AuditStore, and OTLP trace export', () => {
    const fakeSecret = 'sk-proj-1234567890abcdefghijklmnop';
    const ledger = new ReplayEventLedger(':memory:');
    try {
      ledger.openRun({ runId: 'run-redact', initiativeId: 'init-redact', leaseEpoch: 1 });
      const ev = ledger.appendEvent({
        runId: 'run-redact',
        seq: 1,
        event: 'tool_error',
        payload: JSON.stringify({ error: `Bearer ${fakeSecret}` }),
        leaseEpoch: 1,
      });
      expect(ev.payload).not.toContain(fakeSecret);
      const replayed = ledger.replay('run-redact');
      expect(replayed[0]?.payload).not.toContain(fakeSecret);
    } finally {
      ledger.close();
    }

    const audit = new AuditStore(':memory:', 100);
    try {
      audit.append({
        runId: 'run-redact',
        tenantId: 'default',
        workflowName: 'test-wf',
        taskTree: { note: `token=${fakeSecret}` },
        tokenCount: 10,
        durationMs: 5,
        actorId: 'agent',
        timestamp: new Date().toISOString(),
      });
      const rows = audit.recent({ limit: 10 });
      expect(JSON.stringify(rows[0]?.taskTree)).not.toContain(fakeSecret);
      expect(audit.verify().ok).toBe(true);
    } finally {
      audit.close();
    }

    const otlp = toOtlpPayload({
      traceId: '0123456789abcdef0123456789abcdef',
      initiativeId: 'init-redact',
      profile: 'default',
      status: 'COMPLETED',
      startedAt: 1000,
      finishedAt: 2000,
      spans: [
        {
          spanId: '0123456789abcdef',
          name: 'tool.call',
          kind: 'tool',
          startMs: 1000,
          endMs: 1500,
          status: 'failed',
          attributes: { error: `Authorization: Bearer ${fakeSecret}` },
        },
      ],
    });
    expect(JSON.stringify(otlp)).not.toContain(fakeSecret);
  });

  it('enforces TTL pruning on ReplayEventLedger and preserves hash-chain integrity on AuditStore head-pruning', () => {
    let nowMs = 1_700_000_000_000;
    const ledger = new ReplayEventLedger(':memory:', {
      maxAgeMs: 10_000,
      clock: () => nowMs,
    });
    try {
      ledger.openRun({ runId: 'old-run', initiativeId: 'init-old', leaseEpoch: 1 });
      ledger.transitionStatus('old-run', 'done', 1);

      nowMs += 20_000;
      ledger.openRun({ runId: 'fresh-run', initiativeId: 'init-fresh', leaseEpoch: 1 });

      expect(ledger.getRun('old-run')).toBeUndefined();
      expect(ledger.getRun('fresh-run')).toBeDefined();
    } finally {
      ledger.close();
    }

    let auditClock = Date.parse('2026-12-20T00:00:00.000Z');
    const audit = new AuditStore(':memory:', 50, { maxAgeDays: 7, now: () => auditClock });
    try {
      // Old entry (15 days ago) + fresh entries
      audit.append({
        runId: 'old-audit',
        tenantId: 'default',
        workflowName: 'wf',
        taskTree: { step: 1 },
        tokenCount: 1,
        durationMs: 1,
        actorId: 'a',
        timestamp: new Date(auditClock - 15 * 24 * 60 * 60 * 1000).toISOString(),
      });
      audit.append({
        runId: 'new-audit',
        tenantId: 'default',
        workflowName: 'wf',
        taskTree: { step: 2 },
        tokenCount: 1,
        durationMs: 1,
        actorId: 'a',
        timestamp: new Date(auditClock).toISOString(),
      });
      const dropped = audit.prune();
      expect(dropped).toBe(1);
      expect(audit.recent({ limit: 10 }).map((r) => r.runId)).toEqual(['new-audit']);
      expect(audit.verify().ok).toBe(true);
    } finally {
      audit.close();
    }
  });

  it('fault-injection: rejects stale lease writers after supersession and recovers mid-turn abort from SQLite WAL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phase4-wal-'));
    const ledgerPath = join(dir, 'events.db');
    const auditPath = join(dir, 'audit.db');

    try {
      const ledger1 = new ReplayEventLedger(ledgerPath);
      ledger1.openRun({ runId: 'run-ep1', initiativeId: 'init-shared', leaseEpoch: 1 });
      ledger1.appendEvent({ runId: 'run-ep1', seq: 1, event: 'progress', payload: '{"step":"read"}', leaseEpoch: 1 });
      ledger1.appendEvent({ runId: 'run-ep1', seq: 2, event: 'checkpoint', payload: '{"stage":"plan"}', leaseEpoch: 1 });

      // Superseding epoch 2 takes over the same initiative
      ledger1.openRun({ runId: 'run-ep2', initiativeId: 'init-shared', leaseEpoch: 2 });

      // Stale epoch 1 writer is fenced out on both appendEvent and transitionStatus
      expect(() =>
        ledger1.appendEvent({ runId: 'run-ep1', seq: 3, event: 'progress', payload: '{"stale":true}', leaseEpoch: 1 })
      ).toThrow(StaleEpochError);
      expect(() => ledger1.transitionStatus('run-ep1', 'done', 1)).toThrow(StaleEpochError);

      // Mid-turn abort on epoch 2 writes terminal rolled_back event before process crash/reopen
      ledger1.appendEvent({ runId: 'run-ep2', seq: 1, event: 'rolled_back', payload: '{"reason":"mid_turn_abort"}', leaseEpoch: 2 });
      ledger1.transitionStatus('run-ep2', 'rolled_back', 2);
      ledger1.close();

      const audit1 = new AuditStore(auditPath, 100);
      audit1.append({
        runId: 'run-ep2',
        tenantId: 'default',
        workflowName: 'recovery-check',
        taskTree: { status: 'rolled_back' },
        tokenCount: 42,
        durationMs: 120,
        actorId: 'SoftwareEngineerAgent',
        timestamp: new Date().toISOString(),
      });
      audit1.close();

      // Reopen fresh instances from WAL-backed SQLite files to verify replay & hash-chain parity
      const ledger2 = new ReplayEventLedger(ledgerPath);
      const recoveredRun = ledger2.getRun('run-ep2');
      expect(recoveredRun?.status).toBe('rolled_back');
      expect(recoveredRun?.leaseEpoch).toBe(2);
      const events = ledger2.replay('run-ep2');
      expect(events).toHaveLength(1);
      expect(events[0]?.event).toBe('rolled_back');
      expect(events[0]?.protected).toBe(true);
      ledger2.close();

      const audit2 = new AuditStore(auditPath, 100);
      expect(audit2.verify().ok).toBe(true);
      expect(audit2.recent({ limit: 5 })[0]?.runId).toBe('run-ep2');
      audit2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
