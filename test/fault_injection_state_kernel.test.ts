import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatStore } from '../src/core/chat/store.js';
import { BoardStore } from '../src/core/board/store.js';
import { AsyncHandoffBus } from '../src/core/chat/handoff_bus.js';
import { PAYLOAD_BOUNDS, PayloadBoundsError } from '../src/core/security/provenance.js';
import { runBoundedDrain } from '../src/core/server/start.js';
import { openDatabase } from '../src/core/utils/sqlite_file.js';
import { exportSessionBundle, verifySessionBundle } from '../src/core/utils/session_export.js';
import { checkEnvExampleDrift, checkRuntimeDbRegistryDrift } from '../src/core/utils/db_registry.js';

describe('Fault-Injection & Residual-Risk Verification', () => {
  it('(a) cross-connection stale lifecycleRevision race on setPartial and settle is fenced atomically in SQLite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentp-cas-race-'));
    const dbPath = join(dir, 'chat.db');
    const workerA = new ChatStore(dbPath);
    const workerB = new ChatStore(dbPath);
    try {
      const conv = workerA.create({ title: 'Cross-process race' });
      expect(conv.lifecycleRevision).toBe(1);
      const pending = workerA.append(conv.id, { role: 'assistant', content: 'init', status: 'pending' });

      // Worker B (separate connection, no shared in-memory epoch map) resets the session -> lifecycleRevision = 2
      workerB.markCleared(conv.id);
      expect(workerB.currentLifecycleRevision(conv.id)).toBe(2);

      // Worker A tries to commit partial + settle using stale revision 1 -> both rejected inside BEGIN IMMEDIATE
      const partialLanded = workerA.setPartial(pending.id, 'ghost partial from worker A', undefined, 1);
      expect(partialLanded).toBe(false);
      expect(workerB.getMessage(pending.id)?.content).toBe('init');

      const settled = workerA.settle(pending.id, {
        content: 'ghost final from worker A',
        expectedLifecycleRevision: 1,
      });
      expect(settled).toBeUndefined();
      expect(workerB.getMessage(pending.id)?.status).toBe('pending');

      // Worker B commits with active revision 2 -> succeeds
      const fresh = workerB.settle(pending.id, {
        content: 'authoritative final from worker B',
        expectedLifecycleRevision: 2,
      });
      expect(fresh?.status).toBe('complete');
      expect(fresh?.content).toBe('authoritative final from worker B');
    } finally {
      workerA.close();
      workerB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(b) SIGKILL mid-run followed by sweepOrphanedRuns respects approval gates, budget caps, and DB clock', () => {
    const store = new BoardStore(':memory:');
    const now = Date.now();
    const makeTask = (id: string, opts: { budgetUsd?: number; costUsd?: number } = {}) =>
      store.insert(
        {
          id,
          app: 'software_engineering',
          title: id,
          description: 'desc',
          status: 'todo',
          assignee: { kind: 'profile', id: 'software_engineering' },
          priority: 1,
          highImpact: false,
          autonomous: true,
          targetDirectory: '.',
          workspaceRoot: '/repo',
          budgetUsd: opts.budgetUsd ?? 5,
          costUsd: opts.costUsd ?? 0,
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

    try {
      const orphaned = makeTask('TASK-SIGKILL-1');
      const suspendedApproval = makeTask('TASK-APPROVAL-2');
      const overBudget = makeTask('TASK-BUDGET-3', { budgetUsd: 2.0, costUsd: 2.5 });

      expect(store.claim(orphaned.id, 'killed-pid', now, ['todo'], 5)).toBe(true);
      expect(store.claim(suspendedApproval.id, 'killed-pid', now, ['todo'], 5)).toBe(true);
      expect(store.claim(overBudget.id, 'killed-pid', now, ['todo'], 5)).toBe(true);

      // Expired lease in the past relative to DB clock
      store.acquirePathLease(orphaned.id, '/repo', 'src/x', 'killed-pid', now - 60_000, 1_000);
      store.addRun({
        taskId: orphaned.id,
        rootTaskId: orphaned.id,
        initiativeId: 'init-sigkill',
        mode: 'engineer',
        trigger: 'autopilot',
        startedAt: now - 30_000,
      });
      // Suspended run awaiting manual approval must NOT be re-queued
      store.addRun({
        taskId: suspendedApproval.id,
        rootTaskId: suspendedApproval.id,
        initiativeId: 'init-approval',
        mode: 'engineer',
        trigger: 'autopilot',
        startedAt: now - 30_000,
        status: 'suspended',
      });
      store.addRun({
        taskId: overBudget.id,
        rootTaskId: overBudget.id,
        initiativeId: 'init-budget',
        mode: 'engineer',
        trigger: 'autopilot',
        startedAt: now - 30_000,
      });

      // Omit `now` to exercise SQLite's own DB-consistent clock
      const res = store.sweepOrphanedRuns();
      expect(res.expiredLeases).toBe(1);
      expect(res.recoveredTasks).toContain(orphaned.id);
      expect(res.recoveredTasks).toContain(overBudget.id);
      expect(res.recoveredTasks).not.toContain(suspendedApproval.id);
      expect(res.failedTasks).toEqual([overBudget.id]);

      expect(store.get(orphaned.id)?.status).toBe('todo');
      expect(store.get(suspendedApproval.id)?.status).toBe('running');
      expect(store.get(overBudget.id)?.status).toBe('failed');
      expect(store.get(overBudget.id)?.finishedAt).toBeTypeOf('number');
    } finally {
      store.close();
    }
  });

  it('(c) runBoundedDrain strictly caps slow onDrain hooks inside the SIGTERM grace window and aborts signal', async () => {
    let signalAborted = false;
    const res = await runBoundedDrain(async (signal) => {
      signal.addEventListener('abort', () => {
        signalAborted = true;
      });
      await new Promise((r) => setTimeout(r, 2_000));
    }, 500);

    expect(res.budgetMs).toBe(200);
    expect(res.timedOut).toBe(true);
    expect(signalAborted).toBe(true);
    expect(res.elapsedMs).toBeLessThan(1_000);
  });

  it('(d) AsyncHandoffBus enforces PAYLOAD_BOUNDS (413) on oversized handoff delivery payloads', () => {
    const bus = new AsyncHandoffBus();
    const receipt = bus.enqueueJob({ title: 'Big output', conversationId: 'conv-big', userId: 'u1' });
    const huge = 'x'.repeat(PAYLOAD_BOUNDS.maxContentChars + 10);
    expect(() => bus.notifyCompleted(receipt.jobId, huge)).toThrow(PayloadBoundsError);
  });

  it('(e) verifySessionBundle handles active concurrent writes AND an empty/mid-migration DB cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentp-midmig-'));
    const dbDir = join(dir, 'db');
    const outDir = join(dir, 'exports');
    const chat = new ChatStore(join(dbDir, 'chat.db'));
    // Empty/mid-migration DB with 0 user tables
    const emptyDb = openDatabase(join(dbDir, 'lessons.db'));
    try {
      const conv = chat.create({ title: 'Concurrent stress' });
      for (let i = 0; i < 10; i++) {
        chat.append(conv.id, { role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` });
      }
      const exportPromise = exportSessionBundle({
        rootDir: dir,
        dbDir,
        outputDir: outDir,
        label: 'mid-migration',
        git: async () => '',
      });
      for (let i = 10; i < 20; i++) {
        chat.append(conv.id, { role: 'assistant', content: `concurrent-${i}` });
      }
      const bundle = await exportPromise;
      const verified = verifySessionBundle(bundle.filePath);
      expect(verified.ok).toBe(true);
      expect(verified.issues).toEqual([]);
      expect(verified.checkedDatabases).toBe(2);
    } finally {
      chat.close();
      emptyDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(f) CI drift guard: every runtime PIPELINE_*_DB reader in src/ is registered in db_registry.ts and .env.example', () => {
    const runtimeDrift = checkRuntimeDbRegistryDrift();
    expect(runtimeDrift.scannedFiles).toBeGreaterThan(50);
    expect(runtimeDrift.unregisteredDbVars).toEqual([]);
    expect(runtimeDrift.hasDrift).toBe(false);

    const envDrift = checkEnvExampleDrift();
    expect(envDrift.hasDrift).toBe(false);
    expect(envDrift.missingDbVars).toEqual([]);
    expect(envDrift.missingSecurityVars).toEqual([]);
  });
});
