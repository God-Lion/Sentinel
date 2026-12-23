import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EVENT_GENESIS_HASH,
  EventBusBridge,
  EventStore,
  OptimisticConcurrencyError,
  PreBusFilter,
  canonicalJson,
  computeEventHash,
  eventStoreFromEnv,
  newEventId,
  type EventAppendInput,
  type PublishedEventEnvelope,
} from '../src/core/events/index.js';

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function baseEvent(overrides: Partial<EventAppendInput> = {}): EventAppendInput {
  return {
    idempotencyKey: 'idem-1',
    aggregateType: 'task',
    aggregateId: 'TASK-1',
    eventType: 'task.status_changed',
    correlationId: 'corr-1',
    payload: { status: 'todo', title: 'Build spine' },
    ...overrides,
  };
}

describe('EventStore (Append-Only SQLite + CWE-532 + Transactional Outbox)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sentinel-events-store-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('generates valid RFC 9562 UUIDv7 IDs and canonical key-sorted JSON', () => {
    const id = newEventId(1_797_974_400_000);
    expect(id).toMatch(UUID_V7_RE);
    expect(canonicalJson({ z: 1, a: undefined, b: [1, undefined, { d: 4, c: 3 }] })).toBe(
      '{"b":[1,null,{"c":3,"d":4}],"z":1}'
    );
  });

  it('chains monotonic seq and SHA-256 hashes, and scrubs CWE-532 secrets before hashing', () => {
    let clock = 1_700_000_000_000;
    const store = new EventStore(':memory:', { now: () => clock++ });

    const first = store.append(
      baseEvent({
        idempotencyKey: 'k1',
        payload: {
          apiKey: 'sk-1234567890abcdefghijklmnop',
          note: 'Connect via postgres://admin:supersecret@db.local:5432/app with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig',
          tokenCount: 42,
        },
      })
    );
    expect(first.deduplicated).toBe(false);
    expect(first.record.seq).toBe(1);
    expect(first.record.version).toBe(1);
    expect(first.record.prevHash).toBe(EVENT_GENESIS_HASH);
    expect(first.record.eventId).toMatch(UUID_V7_RE);
    expect(first.record.payloadJson).not.toContain('sk-1234567890');
    expect(first.record.payloadJson).not.toContain('supersecret');
    expect(first.record.payloadJson).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(first.record.payloadJson).toContain('"tokenCount":42');
    expect(first.record.hash).toBe(
      computeEventHash({
        seq: first.record.seq,
        eventId: first.record.eventId,
        payloadJson: first.record.payloadJson,
        prevHash: EVENT_GENESIS_HASH,
      })
    );

    const second = store.append(baseEvent({ idempotencyKey: 'k2', expectedVersion: 1 }));
    expect(second.record.seq).toBe(2);
    expect(second.record.version).toBe(2);
    expect(second.record.prevHash).toBe(first.record.hash);
    expect(store.outboxStats()).toEqual({ pending: 2, published: 0, deadLetter: 0 });
    store.close();
  });

  it('deduplicates strictly on idempotencyKey without creating duplicate outbox rows', () => {
    const store = new EventStore(':memory:');
    const r1 = store.append(baseEvent({ idempotencyKey: 'dup-key' }));
    const r2 = store.append(baseEvent({ idempotencyKey: 'dup-key', payload: { status: 'done' } }));
    expect(r1.deduplicated).toBe(false);
    expect(r2.deduplicated).toBe(true);
    expect(r2.record.seq).toBe(r1.record.seq);
    expect(r2.record.hash).toBe(r1.record.hash);
    expect(store.count()).toBe(1);
    expect(store.outboxStats().pending).toBe(1);
    store.close();
  });

  it('enforces optimistic concurrency via expectedVersion', () => {
    const store = new EventStore(':memory:');
    store.append(baseEvent({ idempotencyKey: 'v1', expectedVersion: 0 }));
    expect(() =>
      store.append(baseEvent({ idempotencyKey: 'v2-stale', expectedVersion: 0 }))
    ).toThrow(OptimisticConcurrencyError);
    expect(store.count()).toBe(1);
    store.close();
  });

  it('respects PIPELINE_EVENTS_DB via eventStoreFromEnv', () => {
    expect(eventStoreFromEnv({ PIPELINE_EVENTS_DB: 'off' })).toBeUndefined();
    const customPath = join(tempDir, 'custom-events.db');
    const store = eventStoreFromEnv({ PIPELINE_EVENTS_DB: customPath });
    expect(store).toBeDefined();
    store!.append(baseEvent({ idempotencyKey: 'env-1' }));
    expect(store!.count()).toBe(1);
    store!.close();
  });
});

describe('PreBusFilter (Fail-Closed)', () => {
  it('defers schema_invalid, payload_too_large, and secret_residual while scrubbing secrets', async () => {
    const filter = new PreBusFilter({
      maxPayloadBytes: 64,
      extraSecretPatterns: [/MY_CUSTOM_SECRET_[A-Z0-9]+/],
    });

    const invalid = await filter.evaluate({
      ...baseEvent({ eventType: 'INVALID TYPE' }),
      payload: { password: 'should-be-redacted' },
    });
    expect(invalid.status).toBe('defer');
    if (invalid.status === 'defer') {
      expect(invalid.code).toBe('schema_invalid');
      expect(invalid.canonicalPayloadJson).not.toContain('should-be-redacted');
    }

    const oversized = await filter.evaluate(
      baseEvent({ payload: { blob: 'x'.repeat(100) } })
    );
    expect(oversized.status).toBe('defer');
    if (oversized.status === 'defer') expect(oversized.code).toBe('payload_too_large');

    const residual = await filter.evaluate(
      baseEvent({ payload: { note: 'MY_CUSTOM_SECRET_999' } })
    );
    expect(residual.status).toBe('defer');
    if (residual.status === 'defer') expect(residual.code).toBe('secret_residual');
  });

  it('defers on semantic rejection, thrown error, and timeout (fail-closed)', async () => {
    const rejectFilter = new PreBusFilter({
      semanticFilter: () => ({ allowed: false, reason: 'disallowed intent' }),
    });
    const r1 = await rejectFilter.evaluate(baseEvent());
    expect(r1).toMatchObject({ status: 'defer', code: 'semantic_rejected', reason: 'disallowed intent' });

    const errorFilter = new PreBusFilter({
      semanticFilter: () => {
        throw new Error('local model crashed');
      },
    });
    const r2 = await errorFilter.evaluate(baseEvent());
    expect(r2).toMatchObject({ status: 'defer', code: 'semantic_error' });

    const timeoutFilter = new PreBusFilter({
      timeoutMs: 25,
      semanticFilter: (_ctx, signal) =>
        new Promise((resolve) => {
          const t = setTimeout(() => resolve({ allowed: true }), 200);
          signal.addEventListener('abort', () => clearTimeout(t), { once: true });
        }),
    });
    const r3 = await timeoutFilter.evaluate(baseEvent());
    expect(r3).toMatchObject({ status: 'defer', code: 'semantic_timeout' });

    const passFilter = new PreBusFilter({
      semanticFilter: () => ({ allowed: true, intent: 'task_update', entities: ['TASK-1'] }),
    });
    const r4 = await passFilter.evaluate(baseEvent());
    expect(r4).toMatchObject({ status: 'pass', intent: 'task_update', entities: ['TASK-1'] });
  });
});

describe('EventBusBridge (Write-First / Publish-After Outbox + Deferred Backlog)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sentinel-events-bridge-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('routes failed pre-bus events to deferred backlog and never publishes them to outbox or sink', async () => {
    const store = new EventStore(':memory:');
    const published: PublishedEventEnvelope[] = [];
    const bridge = new EventBusBridge({
      store,
      filter: new PreBusFilter({
        semanticFilter: (ctx) =>
          ctx.payload.allow === true
            ? { allowed: true, intent: 'ok' }
            : { allowed: false, reason: 'blocked by entity filter' },
      }),
      sink: (_ch, env) => {
        published.push(env);
      },
    });

    const deferredRes = await bridge.publish(
      baseEvent({ idempotencyKey: 'def-1', payload: { allow: false, apiKey: 'sk-abcdef1234567890abcd' } })
    );
    expect(deferredRes.status).toBe('deferred');
    expect(store.count()).toBe(0);
    expect(store.outboxStats().pending).toBe(0);
    expect(store.deferredCount('deferred')).toBe(1);
    const savedDeferred = store.listDeferred('deferred')[0];
    expect(savedDeferred.payloadJson).not.toContain('sk-abcdef1234567890abcd');

    await bridge.drainOutbox();
    expect(published).toHaveLength(0);

    // Promote once filter allows it
    const okBridge = new EventBusBridge({
      store,
      sink: (_ch, env) => {
        published.push(env);
      },
    });
    const replayed = await okBridge.replayDeferred(savedDeferred.id);
    expect(replayed.status).toBe('committed');
    expect(store.getDeferred(savedDeferred.id)?.status).toBe('requeued');
    await okBridge.drainOutbox();
    expect(published).toHaveLength(1);
    store.close();
  });

  it('persists outbox across simulated restarts and delivers strictly in seq ASC order', async () => {
    const dbPath = join(tempDir, 'restart-events.db');
    const delivered: number[] = [];

    // Process 1 commits 3 events and crashes before draining outbox
    const store1 = new EventStore(dbPath);
    const bridge1 = new EventBusBridge({
      store: store1,
      sink: (_ch, env) => {
        delivered.push(env.seq);
      },
    });
    await bridge1.publish(baseEvent({ idempotencyKey: 'r1' }));
    await bridge1.publish(baseEvent({ idempotencyKey: 'r2' }));
    await bridge1.publish(baseEvent({ idempotencyKey: 'r3' }));
    expect(delivered).toEqual([]);
    expect(store1.outboxStats().pending).toBe(3);
    store1.close();

    // Process 2 reopens the SQLite file and drains pending outbox in exact order
    const store2 = new EventStore(dbPath);
    const bridge2 = new EventBusBridge({
      store: store2,
      sink: (_ch, env) => {
        delivered.push(env.seq);
      },
    });
    const drain = await bridge2.drainOutbox();
    expect(drain).toEqual({ attempted: 3, published: 3, retried: 0, deadLettered: 0 });
    expect(delivered).toEqual([1, 2, 3]);
    expect(store2.outboxStats()).toEqual({ pending: 0, published: 3, deadLetter: 0 });
    store2.close();
  });

  it('applies exponential backoff retries and dead-letters after maxAttempts', async () => {
    let nowMs = 1_000_000;
    const store = new EventStore(':memory:', { now: () => nowMs });
    const bridge = new EventBusBridge({
      store,
      maxAttempts: 3,
      baseBackoffMs: 100,
      maxBackoffMs: 1000,
      now: () => nowMs,
      sink: () => {
        throw new Error('sink down');
      },
    });

    await bridge.publish(baseEvent({ idempotencyKey: 'retry-1' }));

    // Attempt 1 fails -> backoff 100ms
    expect(await bridge.drainOutbox({ nowMs })).toEqual({
      attempted: 1,
      published: 0,
      retried: 1,
      deadLettered: 0,
    });
    // Too early for attempt 2
    expect(await bridge.drainOutbox({ nowMs: nowMs + 50 })).toEqual({
      attempted: 0,
      published: 0,
      retried: 0,
      deadLettered: 0,
    });
    // Attempt 2 fails -> backoff 200ms
    nowMs += 100;
    expect(await bridge.drainOutbox({ nowMs })).toEqual({
      attempted: 1,
      published: 0,
      retried: 1,
      deadLettered: 0,
    });
    // Attempt 3 fails -> dead_letter
    nowMs += 200;
    expect(await bridge.drainOutbox({ nowMs })).toEqual({
      attempted: 1,
      published: 0,
      retried: 0,
      deadLettered: 1,
    });
    expect(bridge.metrics()).toMatchObject({
      outboxPending: 0,
      outboxPublished: 0,
      outboxDeadLetter: 1,
      latestSeq: 1,
    });
    store.close();
  });
});
