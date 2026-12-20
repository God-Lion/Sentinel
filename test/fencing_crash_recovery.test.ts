import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SessionEnvelopeRegistry,
  StaleRevisionError,
  assertEnvelopeCurrent,
} from '../src/core/runtime/session_envelope.js';
import { BoardStore } from '../src/core/board/store.js';
import { ChatStore } from '../src/core/chat/store.js';
import { acquireServerLease, readServerLease, sweepStaleServerLease } from '../src/core/server/lease.js';

describe('Phase 2: Fencing & Crash Recovery', () => {
  describe('SessionEnvelope incarnation fencing', () => {
    it('creates, binds, and fences stale incarnations after reset', () => {
      const reg = new SessionEnvelopeRegistry();
      const first = reg.getOrCreate('chat:conv-1', 'run-1');
      expect(first.lifecycleRevision).toBe(1);
      expect(first.ownerRunId).toBe('run-1');

      const bound = reg.bindRun('chat:conv-1', 'run-2', 1);
      expect(bound.ownerRunId).toBe('run-2');
      expect(() => reg.bindRun('chat:conv-1', 'run-3', 99)).toThrow(StaleRevisionError);

      const second = reg.resetIncarnation('chat:conv-1', 'run-3');
      expect(second.lifecycleRevision).toBe(2);
      expect(second.sessionId).not.toBe(first.sessionId);

      // Stale completion from incarnation 1 is rejected
      expect(() => reg.assertCurrent(first)).toThrow(StaleRevisionError);
      // Forged revision with wrong sessionId is also rejected
      expect(() =>
        assertEnvelopeCurrent(second, { sessionId: first.sessionId, lifecycleRevision: second.lifecycleRevision })
      ).toThrow(StaleRevisionError);
      // Active incarnation passes
      expect(reg.assertCurrent(second).sessionId).toBe(second.sessionId);
    });
  });

  describe('BoardStore CAS & startup crash sweep', () => {
    const makeTask = (store: BoardStore, id: string, now: number) =>
      store.insert(
        {
          id,
          app: 'software_engineering',
          title: `Task ${id}`,
          description: 'desc',
          status: 'todo',
          assignee: { kind: 'profile', id: 'software_engineering' },
          priority: 1,
          highImpact: false,
          autonomous: true,
          targetDirectory: '.',
          workspaceRoot: '/repo',
          budgetUsd: 5,
          verificationCommands: null,
          requireChanges: false,
          readOnly: false,
          referenceArtifactIds: null,
          envProbes: null,
          origin: 'user',
          createdBy: 'owner',
          parentTaskId: null,
          rootTaskId: id,
          depth: 0,
          sourceArtifactIds: [],
          fingerprint: null,
          createdByRunId: null,
          goalId: null,
        },
        now
      );

    it('rejects stale board mutations via updateIfRevision CAS', () => {
      const store = new BoardStore(':memory:');
      const t = makeTask(store, 'TASK-1', 1000);
      const ok = store.updateIfRevision(t.id, t.revision, { title: 'Updated title' }, 2000);
      expect(ok.ok).toBe(true);
      if (!ok.ok) throw new Error('expected ok');
      expect(ok.task.revision).toBeGreaterThan(t.revision);

      // Stale worker holding the old revision is rejected
      const stale = store.updateIfRevision(t.id, t.revision, { title: 'Stale overwrite' }, 3000);
      expect(stale.ok).toBe(false);
      if (stale.ok) throw new Error('expected conflict');
      expect(stale.conflict).toBe('stale_revision');
      expect(stale.currentRevision).toBe(ok.task.revision);
      expect(store.get(t.id)?.title).toBe('Updated title');
      store.close();
    });

    it('sweeps orphaned running tasks, expired leases, and open runs after simulated crash', () => {
      const store = new BoardStore(':memory:');
      const t1 = makeTask(store, 'TASK-CRASH-1', 1000);
      const t2 = makeTask(store, 'TASK-LIVE-2', 1000);

      expect(store.claim(t1.id, 'dead-worker', 1000, ['todo'], 2)).toBe(true);
      expect(store.claim(t2.id, 'live-worker', 1000, ['todo'], 2)).toBe(true);

      // t1 has an expired lease; t2 has a live lease
      store.acquirePathLease(t1.id, '/repo', 'src/a', 'dead-worker', 1000, 500);
      store.acquirePathLease(t2.id, '/repo', 'src/b', 'live-worker', 1000, 60_000);

      const run1 = store.addRun({
        taskId: t1.id,
        rootTaskId: t1.id,
        initiativeId: 'init-1',
        mode: 'engineer',
        trigger: 'autopilot',
        startedAt: 1000,
      });

      const sweep = store.sweepOrphanedRuns(2000, { maxInterruptions: 2 });
      expect(sweep.expiredLeases).toBe(1);
      expect(sweep.recoveredTasks).toEqual([t1.id]);
      expect(sweep.interruptedRuns).toBe(1);

      expect(store.get(t1.id)?.status).toBe('todo');
      expect(store.get(t2.id)?.status).toBe('running');
      const runs = store.runsOf(t1.id);
      expect(runs.find((r) => r.id === run1)?.status).toBe('interrupted');

      // Second crash hits maxInterruptions=2 and transitions to failed instead of infinite retry
      expect(store.claim(t1.id, 'dead-worker-2', 3000, ['todo'], 2)).toBe(true);
      store.addRun({
        taskId: t1.id,
        rootTaskId: t1.id,
        initiativeId: 'init-2',
        mode: 'engineer',
        trigger: 'autopilot',
        startedAt: 3000,
      });
      const sweep2 = store.sweepOrphanedRuns(4000, { maxInterruptions: 2 });
      expect(sweep2.recoveredTasks).toEqual([t1.id]);
      expect(store.get(t1.id)?.status).toBe('failed');
      store.close();
    });
  });

  describe('ChatStore durable lifecycleRevision fencing', () => {
    it('blocks late post-clear partial and settle commits', () => {
      const store = new ChatStore(':memory:');
      const conv = store.create({ title: 'Fenced chat' });
      expect(conv.lifecycleRevision).toBe(1);

      const pending = store.append(conv.id, { role: 'assistant', content: 'starting', status: 'pending' });
      store.markCleared(conv.id);
      expect(store.currentLifecycleRevision(conv.id)).toBe(2);

      // Late worker holding revision 1 cannot overwrite or settle
      store.setPartial(pending.id, 'stale partial', undefined, 1);
      expect(store.getMessage(pending.id)?.content).toBe('starting');

      const settled = store.settle(pending.id, { content: 'stale final', expectedLifecycleRevision: 1 });
      expect(settled).toBeUndefined();
      expect(store.getMessage(pending.id)?.status).toBe('pending');

      // Current revision 2 succeeds
      const ok = store.settle(pending.id, { content: 'fresh final', expectedLifecycleRevision: 2 });
      expect(ok?.status).toBe('complete');
      expect(ok?.content).toBe('fresh final');
      store.close();
    });
  });

  describe('ServerLease TTL & startup sweep', () => {
    it('sweeps expired server leases even when PID is alive', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agentp-lease-'));
      try {
        const env: NodeJS.ProcessEnv = { PIPELINE_DB_DIR: dir };
        acquireServerLease({ port: 8787, ttlMs: 10 }, env);
        await new Promise((r) => setTimeout(r, 25));
        const inspected = readServerLease(env);
        expect(inspected.stale).toBe(true);
        const swept = sweepStaleServerLease(env);
        expect(swept.swept).toBe(true);
        expect(readServerLease(env).lease).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
