import { describe, it, expect } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { A2AAuditLog, a2aAuditFromEnv, newTaskId, newTraceId } from '../src/core/a2a/index.js';
import { runWithTenant } from '../src/core/tenancy/tenant_context.js';

describe('SERAPH A2A audit log', () => {
  it('returns one trace in the order it happened, apart from other traces', () => {
    let now = 1000;
    const log = new A2AAuditLog(':memory:', () => now++);
    const t1 = newTraceId();
    const t2 = newTraceId();
    const task = newTaskId(t1);

    log.record({ trace_id: t1, kind: 'request_received', actor: 'assistant', reason: 'owner asked for a report' });
    log.record({ trace_id: t2, kind: 'request_received', actor: 'assistant' });
    log.record({ trace_id: t1, kind: 'routing_decision', actor: 'assistant', target: 'research-and-writing', reason: 'report drafting', detail: { confidence: 0.91 } });
    log.record({ trace_id: t1, kind: 'handoff', actor: 'assistant', target: 'research-and-writing', task_id: task });

    const trace = log.trace(t1);
    expect(trace.map((r) => r.kind)).toEqual(['request_received', 'routing_decision', 'handoff']);
    expect(trace[1]).toMatchObject({ target: 'research-and-writing', detail: { confidence: 0.91 }, at: 1002 });
    expect(trace[2].task_id).toBe(task);
    expect(log.trace(t2)).toHaveLength(1);
    log.close();
  });

  it('lists the newest records first and filters them', () => {
    const log = new A2AAuditLog();
    const trace = newTraceId();
    log.record({ trace_id: trace, kind: 'handoff', actor: 'assistant', target: 'accounting' });
    log.record({ trace_id: trace, kind: 'guard_block', actor: 'assistant', target: 'accounting', reason: 'missing role' });
    log.record({ trace_id: trace, kind: 'handoff', actor: 'assistant', target: 'architecture' });

    expect(log.recent().map((r) => r.target)).toEqual(['architecture', 'accounting', 'accounting']);
    expect(log.recent({ kind: 'guard_block' })).toHaveLength(1);
    expect(log.recent({ target: 'accounting', limit: 1 })).toHaveLength(1);
    expect(log.recentTraces(0)).toEqual([trace]);
  });

  it('is append-only: the store offers no way to change or remove a record', () => {
    const log = new A2AAuditLog() as unknown as Record<string, unknown>;
    for (const name of ['update', 'delete', 'remove', 'clear', 'truncate']) expect(log[name]).toBeUndefined();
  });

  it('bounds an oversized detail and reason', () => {
    const log = new A2AAuditLog();
    const trace = newTraceId();
    log.record({ trace_id: trace, kind: 'error', actor: 'assistant', reason: 'r'.repeat(2000), detail: { blob: 'x'.repeat(10_000) } });
    const [record] = log.trace(trace);
    expect(record.reason).toHaveLength(500);
    expect(record.detail).toMatchObject({ truncated: true });
  });

  it('never throws from record, and reports the failure', () => {
    const errors: unknown[] = [];
    const log = new A2AAuditLog(':memory:', Date.now, (err) => errors.push(err));
    log.close();
    // A closed connection reopens, so break the insert with a value SQLite cannot bind
    log.record({ trace_id: newTraceId(), kind: 'error', actor: 'assistant', task_id: Symbol('x') as unknown as string });
    expect(errors).toHaveLength(1);
  });

  it('keeps the log in the process when PIPELINE_A2A_AUDIT_DB=off', () => {
    const log = a2aAuditFromEnv({ PIPELINE_A2A_AUDIT_DB: 'off' });
    const trace = newTraceId();
    log.record({ trace_id: trace, kind: 'request_received', actor: 'assistant' });
    expect(log.trace(trace)).toHaveLength(1);
  });

  it('stores the tenant from the request scope, or the explicit one, and filters by it', () => {
    const log = new A2AAuditLog();
    const trace = newTraceId();
    runWithTenant({ tenantId: 'tenant-a' }, () => log.record({ trace_id: trace, kind: 'request_received', actor: 'assistant' }));
    log.record({ trace_id: trace, kind: 'handoff', actor: 'assistant', tenant_id: 'tenant-b' });

    expect(log.trace(trace).map((r) => r.tenant_id)).toEqual(['tenant-a', 'tenant-b']);
    expect(log.recent({ tenantId: 'tenant-b' })).toHaveLength(1);
    log.close();
  });

  it('chains every record to the one before it and verifies the chain', () => {
    const log = new A2AAuditLog();
    for (let i = 0; i < 4; i++) log.record({ trace_id: newTraceId(), kind: 'handoff', actor: 'assistant', detail: { i } });
    expect(log.verify()).toEqual({ ok: true, checked: 4 });
    log.close();
  });

  it('detects a row edited or deleted outside the store', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-audit-'));
    const file = path.join(dir, 'a2a.db');
    try {
      const log = new A2AAuditLog(file);
      log.record({ trace_id: newTraceId(), kind: 'handoff', actor: 'assistant', detail: { real: true } });
      log.record({ trace_id: newTraceId(), kind: 'handoff', actor: 'assistant' });
      log.close();

      const Database = (await import('better-sqlite3')).default;
      const raw = new Database(file);
      raw.prepare("UPDATE a2a_audit SET detail = '{\"real\":false}' WHERE seq = 1").run();
      raw.close();

      const reopened = new A2AAuditLog(file);
      expect(reopened.verify()).toMatchObject({ ok: false, brokenAt: 1 });
      reopened.close();

      const again = new Database(file);
      again.prepare('DELETE FROM a2a_audit WHERE seq = 1').run();
      again.close();
      const afterDelete = new A2AAuditLog(file);
      expect(afterDelete.verify()).toMatchObject({ ok: false, brokenAt: 2 });
      afterDelete.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes detail and reason before storing them', () => {
    const log = new A2AAuditLog();
    const trace = newTraceId();
    const key = `sk-${'A'.repeat(24)}`;
    log.record({
      trace_id: trace,
      kind: 'error',
      actor: 'assistant',
      reason: `upstream said Bearer abcdefghijklmnopqrstuvwxyz`,
      detail: { note: key },
    });
    const [record] = log.trace(trace);
    expect(JSON.stringify(record.detail)).not.toContain(key);
    expect(JSON.stringify(record.detail)).toContain('REDACTED');
    expect(record.reason).not.toContain('abcdefghijklmnopqrstuvwxyz');
    log.close();
  });

  it('migrates a log written before the tenant and chain columns existed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-audit-old-'));
    const file = path.join(dir, 'old.db');
    try {
      const Database = (await import('better-sqlite3')).default;
      const raw = new Database(file);
      raw.exec(`CREATE TABLE a2a_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, trace_id TEXT NOT NULL, task_id TEXT,
        kind TEXT NOT NULL, actor TEXT NOT NULL, target TEXT, reason TEXT, detail TEXT)`);
      raw.prepare('INSERT INTO a2a_audit (at, trace_id, kind, actor) VALUES (?, ?, ?, ?)').run(1, 'tr_old', 'request_received', 'assistant');
      raw.close();

      const log = new A2AAuditLog(file);
      log.record({ trace_id: newTraceId(), kind: 'handoff', actor: 'assistant', tenant_id: 'tenant-a' });
      // The legacy row has no hash and is skipped; the first chained row still starts at GENESIS.
      expect(log.verify()).toEqual({ ok: true, checked: 1 });
      expect(log.recent({ tenantId: 'tenant-a' })).toHaveLength(1);
      log.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
