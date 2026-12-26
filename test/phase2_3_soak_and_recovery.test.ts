import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { DedupGuard } from '../src/core/context/dedup_guard.js';
import { EventBusBridge, EventStore, type PublishedEventEnvelope } from '../src/core/events/index.js';
import { AdaptiveFullDuplexVad } from '../src/core/voice/adaptive_vad.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sentinel-soak-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 2-4 crash/replay soak & CWE-532 scrubbing', () => {
  it('survives mid-outbox crash, replays cleanly on reopen, deduplicates via DedupGuard, and scrubs secrets', async () => {
    const dir = makeTempDir();
    const dbFile = path.join(dir, 'events.db');
    let clock = 1_700_000_000_000;

    // 1. Write events containing secrets and simulate publisher crashing before ack
    const store1 = new EventStore(dbFile, { now: () => clock });
    const failingBridge = new EventBusBridge({
      store: store1,
      baseBackoffMs: 1,
      maxAttempts: 3,
      now: () => clock,
      sink: async () => {
        throw new Error('simulated broker outage');
      },
    });

    const e1 = await failingBridge.publish({
      idempotencyKey: 'soak-1',
      aggregateType: 'task',
      aggregateId: 'T-1',
      eventType: 'task.status_changed',
      correlationId: 'corr-soak',
      payload: { status: 'running', note: 'auth Bearer sk-1234567890abcdefghijklmnop' },
    });
    const e2 = await failingBridge.publish({
      idempotencyKey: 'soak-2',
      aggregateType: 'task',
      aggregateId: 'T-2',
      eventType: 'task.status_changed',
      correlationId: 'corr-soak',
      payload: { status: 'waiting_io', apiKey: 'sk-abcdef1234567890abcdef123456' },
    });
    expect(e1.status).toBe('committed');
    expect(e2.status).toBe('committed');

    const failDrain = await failingBridge.drainOutbox();
    expect(failDrain.retried).toBe(2);
    expect(store1.outboxStats().pending).toBe(2);
    store1.close();

    // 2. Reopen SQLite DB simulating process restart and replay outbox
    clock += 10_000;
    const delivered: PublishedEventEnvelope[] = [];
    const store2 = new EventStore(dbFile, { now: () => clock });
    const recoveringBridge = new EventBusBridge({
      store: store2,
      baseBackoffMs: 1,
      maxAttempts: 3,
      now: () => clock,
      sink: async (_channel, env) => {
        delivered.push(env);
      },
    });

    const okDrain = await recoveringBridge.drainOutbox();
    try {
      expect(okDrain.published).toBe(2);
      expect(store2.outboxStats()).toEqual({ pending: 0, published: 2, deadLetter: 0 });
      expect(delivered.map((d) => d.seq)).toEqual([1, 2]);

      // Confirm zero raw secrets persisted in event_log or delivered envelope
      const rawLog = JSON.stringify(store2.readAfter(0));
      expect(rawLog).not.toContain('sk-1234567890');
      expect(rawLog).not.toContain('sk-abcdef123456');
      expect(JSON.stringify(delivered)).not.toContain('sk-1234567890');

      // 3. DedupGuard suppresses duplicate replay and stale seq notifications
      const dedup = new DedupGuard({ cooldownMs: 30_000, now: () => clock });
      const first = dedup.evaluate('sess-1', { seq: 10, fingerprint: 'fp-a', summary: 'Task T-1 running.' });
      const dup = dedup.evaluate('sess-1', { seq: 10, fingerprint: 'fp-a', summary: 'Task T-1 running.' });
      const stale = dedup.evaluate('sess-1', { seq: 9, fingerprint: 'fp-z', summary: 'Stale.' });
      expect(first.action).toBe('emit');
      expect(dup.action).toBe('suppress');
      expect(stale.action).toBe('suppress');
      expect(stale.reason).toBe('stale_seq');
    } finally {
      store2.close();
    }
  });

  it('scrubs secrets and omits raw PCM buffers from AdaptiveFullDuplexVad telemetry', () => {
    const vad = new AdaptiveFullDuplexVad();
    vad.fallbackToStatic('mic error with Bearer sk-9999999999abcdefghijklmnop');
    const serialized = JSON.stringify(vad.getTelemetry());
    expect(serialized).not.toContain('sk-9999999999');
    expect(serialized).not.toContain('"audio"');
    expect(serialized).not.toContain('"pcm"');
  });

  it('recovers and expires WAITING_IO suspension across BoardStore restart', () => {
    const dir = makeTempDir();
    const boardDb = path.join(dir, 'board.db');
    let clock = 1_700_000_000_000;

    const store1 = new BoardStore(boardDb);
    let taskId = '';
    try {
      const board1 = new BoardService({ store: store1, launcher: {} as any, now: () => clock, artifactsOf: async () => [], log: () => undefined });
      const task = board1.create('godlion', {
        title: 'External webhook task',
        description: 'Waits for callback',
        status: 'todo',
        assignee: { kind: 'team' },
        priority: 1,
      });
      taskId = task.id;
      store1.update(task.id, { status: 'running' }, clock);
      store1.acquirePathLease(task.id, dir, 'src/a', 'owner-1', clock, 60_000);
      store1.partitions().suspendForIo(task.id, {
        partitionKey: 'godlion',
        idempotencyKey: 'wait-key-1',
        reason: 'Awaiting callback with Bearer sk-5555555555abcdefghijklmnop',
        ttlMs: 5_000,
        now: clock,
      });
      expect(store1.get(task.id)?.status).toBe('waiting_io');
      expect(store1.listPathLeases(clock)).toHaveLength(0);
    } finally {
      store1.close();
    }

    // Reopen BoardStore after TTL elapses and sweep expired WAITING_IO entries
    clock += 10_000;
    const store2 = new BoardStore(boardDb);
    try {
      const persisted = store2.partitions().getIoWait(taskId);
      expect(persisted?.reason).not.toContain('sk-5555555555');

      const expired = store2.partitions().sweepExpiredIoWaits(clock);
      expect(expired.map((w) => w.taskId)).toContain(taskId);
      expect(store2.get(taskId)?.status).not.toBe('waiting_io');
      expect(store2.partitions().listActiveIoWaits()).toHaveLength(0);
    } finally {
      store2.close();
    }
  });
});
