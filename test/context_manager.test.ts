import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DedupGuard,
  StatusNarrator,
  ThreadTracker,
  contextStoreFromEnv,
} from '../src/core/context/index.js';
import { EventBusBridge, EventStore } from '../src/core/events/index.js';

describe('StatusNarrator', () => {
  it('translates internal runtime/Autopilot/HITL states and strips secrets and stack traces', () => {
    const narrator = new StatusNarrator();

    const wait = narrator.narrate({ internalCode: 'WAITING_IO', seq: 1, taskLabel: 'Deploy' });
    expect(wait.summary).toContain('Deploy: Waiting for an external response');

    const veto = narrator.narrate({
      internalCode: 'SUSPENDED_AWAITING_CO_CEO_DECISION',
      seq: 2,
      approvalHandle: 'apr_123',
    });
    expect(veto.summary).toContain('Co-CEO validation');
    expect(veto.summary).toContain('apr_123');
    expect(veto.actionHint).toBeDefined();

    const rolled = narrator.narrate({
      internalCode: 'ROLLED_BACK',
      seq: 3,
      detail: 'Bearer super-secret-jwt-token-value\n    at foo (/src/a.ts:1:1)\n    at bar (/src/b.ts:2:2)',
    });
    expect(rolled.summary).not.toContain('super-secret-jwt-token-value');
    expect(rolled.summary).not.toContain('at foo');

    for (const code of ['REMEDIATION_IN_PROGRESS', 'AGENT_TOKEN_CONTAINED', 'DEFERRED_PRE_BUS']) {
      expect(narrator.narrate({ internalCode: code, seq: 4 }).fingerprint).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('narrates committed Phase 2 SentinelEventRecord entries deterministically', () => {
    const store = new EventStore(':memory:');
    const { record } = store.append({
      idempotencyKey: 'ev-1',
      aggregateType: 'task',
      aggregateId: 'TASK-7',
      eventType: 'task.waiting_io',
      correlationId: 'corr-7',
      payload: { title: 'Sync ledger', reason: 'Waiting for bank API' },
    });
    const narrated = new StatusNarrator().narrateEvent(record);
    expect(narrated.seq).toBe(record.seq);
    expect(narrated.internalCode).toBe('WAITING_IO');
    expect(narrated.taskId).toBe('TASK-7');
    expect(narrated.summary).toContain('Sync ledger');
    store.close();
  });
});

describe('DedupGuard (keyed by (seq, fingerprint))', () => {
  it('emits deltas, suppresses stale seq and duplicates, and supports condense mode', () => {
    let now = 1_000_000;
    const guard = new DedupGuard({ cooldownMs: 10_000, now: () => now });
    const fpA = 'a'.repeat(64);
    const fpB = 'b'.repeat(64);

    // First emit succeeds
    expect(guard.evaluate('s1', { seq: 10, fingerprint: fpA, summary: 'Waiting' })).toMatchObject({
      action: 'emit',
      text: 'Waiting',
    });
    // Out-of-order stale seq suppressed
    expect(guard.evaluate('s1', { seq: 9, fingerprint: fpB, summary: 'Old' })).toMatchObject({
      action: 'suppress',
      reason: 'stale_seq',
    });
    // Exact (seq, fingerprint) replay suppressed
    expect(guard.evaluate('s1', { seq: 10, fingerprint: fpA, summary: 'Waiting' })).toMatchObject({
      action: 'suppress',
      reason: 'duplicate_fingerprint',
    });
    // Newer seq with same fingerprint within cooldown suppressed
    now += 2_000;
    expect(guard.evaluate('s1', { seq: 11, fingerprint: fpA, summary: 'Waiting' })).toMatchObject({
      action: 'suppress',
      reason: 'duplicate_fingerprint',
    });
    // Changed fingerprint emits immediately
    expect(guard.evaluate('s1', { seq: 12, fingerprint: fpB, summary: 'Done' })).toMatchObject({
      action: 'emit',
      text: 'Done',
    });
    // Same fingerprint after cooldown expires emits again
    now += 15_000;
    expect(guard.evaluate('s1', { seq: 13, fingerprint: fpB, summary: 'Done' })).toMatchObject({
      action: 'emit',
      text: 'Done',
    });

    expect(guard.stats()).toMatchObject({ emitted: 3, suppressed: 3, condensed: 0 });
    expect(guard.stats().dedupRate).toBeCloseTo(0.5, 5);

    const condensing = new DedupGuard({ cooldownMs: 10_000, repeatMode: 'condense', now: () => now });
    expect(condensing.evaluate('s2', { seq: 1, fingerprint: fpA, summary: 'Running' }).action).toBe('emit');
    expect(condensing.evaluate('s2', { seq: 2, fingerprint: fpA, summary: 'Running' })).toMatchObject({
      action: 'condense',
      text: 'No change since the last status update.',
    });
  });
});

describe('ThreadTracker (SQLite Persistence, Compaction & Event Sourcing Integration)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sentinel-context-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists threads, scrubs secrets, tags untrusted data, tracks approvals, and compacts rolling summaries', async () => {
    const dbPath = join(tempDir, 'context.db');
    const eventStore = new EventStore(':memory:');
    const eventBridge = new EventBusBridge({ store: eventStore });

    const tracker = new ThreadTracker(dbPath, {
      maxTurnsBeforeCompact: 5,
      keepRecentTurns: 2,
      maxSummaryChars: 500,
      eventBridge,
    });

    for (let i = 1; i <= 6; i++) {
      await tracker.recordTurn({
        sessionId: 'sess-1',
        role: i === 3 ? 'system_event' : i % 2 === 1 ? 'user' : 'assistant',
        summary: i === 1 ? 'Use key sk-1234567890abcdefghijklmnop for auth' : `Turn summary #${i}`,
        topics: ['phase-3'],
        decisions: i === 2 ? ['Keep SQLite first'] : [],
        openQuestions: i === 4 ? ['Enable VAD canary?'] : [],
        untrusted: i === 3,
      });
    }

    tracker.addPendingApproval('sess-1', 'apr_202_abc');
    const state = tracker.getState('sess-1');
    expect(state.turnCount).toBe(6);
    expect(state.activeTopics).toEqual(['phase-3']);
    expect(state.decisions).toEqual(['Keep SQLite first']);
    expect(state.openQuestions).toEqual(['Enable VAD canary?']);
    expect(state.pendingApprovals).toEqual(['apr_202_abc']);
    expect(state.rollingSummary.length).toBeGreaterThan(0);
    expect(state.rollingSummary.length).toBeLessThanOrEqual(500);
    expect(state.rollingSummary).not.toContain('sk-1234567890');
    expect(tracker.recentTurns('sess-1')).toHaveLength(2);

    // Events emitted to Phase 2 EventStore
    const types = eventStore.readAfter(0).map((e) => e.eventType);
    expect(types.filter((t) => t === 'session.turn_recorded')).toHaveLength(6);
    expect(types).toContain('session.summary_compacted');

    // Untrusted turn tagging & approval/question resolution
    await tracker.recordTurn({
      sessionId: 'sess-1',
      role: 'system_event',
      summary: 'External email content',
      untrusted: true,
    });
    const windowText = tracker.buildContextWindow('sess-1');
    expect(windowText).toContain('[UNTRUSTED DATA]');
    expect(windowText).toContain('apr_202_abc');

    tracker.resolvePendingApproval('sess-1', 'apr_202_abc');
    tracker.resolveOpenQuestion('sess-1', 'Enable VAD canary?');
    tracker.close();

    // Restart from disk verifies durability
    const reopened = new ThreadTracker(dbPath);
    const reloaded = reopened.getState('sess-1');
    expect(reloaded.pendingApprovals).toEqual([]);
    expect(reloaded.openQuestions).toEqual([]);
    expect(reloaded.decisions).toEqual(['Keep SQLite first']);
    reopened.close();
    eventStore.close();
  });

  it('respects PIPELINE_CONTEXT_DB via contextStoreFromEnv', () => {
    expect(contextStoreFromEnv({ PIPELINE_CONTEXT_DB: 'off' })).toBeUndefined();
    const store = contextStoreFromEnv({ PIPELINE_CONTEXT_DB: join(tempDir, 'env-ctx.db') });
    expect(store).toBeDefined();
    store!.close();
  });
});
