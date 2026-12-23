import { describe, it, expect } from 'vitest';
import {
  EventBusBridge,
  EventStore,
  ProjectionEngine,
  ShadowEventWriter,
  createApprovalProjection,
  createAuditProjection,
  createTaskProjection,
  reconcileShadowAudit,
  reconcileShadowBoard,
  replayCorrelation,
  replayFromSeq,
  verifyIntegrity,
  verifyProjectionParity,
  type TaskProjectionState,
} from '../src/core/events/index.js';
import { BoardStore } from '../src/core/board/store.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';
import { AuditQueue } from '../src/core/telemetry/event_stream.js';

describe('ProjectionEngine, Snapshots & Integrity Reconciler', () => {
  it('catches up checkpoints, writes periodic snapshots, and rebuilds from snapshot + tail only', () => {
    const store = new EventStore(':memory:');
    const engine = new ProjectionEngine(store);
    engine.register(createTaskProjection(5));
    engine.register(createApprovalProjection(5));

    for (let i = 1; i <= 7; i++) {
      store.append({
        idempotencyKey: `t-${i}`,
        aggregateType: 'task',
        aggregateId: 'TASK-99',
        eventType: i === 1 ? 'task.created' : 'task.spend_added',
        correlationId: 'corr-99',
        payload:
          i === 1
            ? { app: 'godlion', title: 'Ship event spine', status: 'running', tokensSpent: 0, costUsd: 0, revision: 1 }
            : { tokens: 100, costUsd: 0.1 },
      });
    }
    store.append({
      idempotencyKey: 'apr-1',
      aggregateType: 'approval_gate',
      aggregateId: 'apr_1',
      eventType: 'approval.requested',
      correlationId: 'corr-99',
      payload: { reason: 'Tier 3 action' },
    });
    store.append({
      idempotencyKey: 'apr-2',
      aggregateType: 'approval_gate',
      aggregateId: 'apr_1',
      eventType: 'approval.decided',
      correlationId: 'corr-99',
      payload: { decision: 'approved', reason: 'Signed off' },
    });

    const report = engine.catchUp();
    expect(report.task_board).toEqual({ processed: 7, lastSeq: 9, snapshotsWritten: 1 });
    expect(report.approval_gates).toEqual({ processed: 2, lastSeq: 9, snapshotsWritten: 0 });
    expect(store.getCheckpoint('task_board')).toBe(9);

    const live = engine.getState<TaskProjectionState>('task_board', 'TASK-99')!;
    expect(live.tokensSpent).toBe(600);
    expect(live.costUsd).toBeCloseTo(0.6, 6);

    // Rebuild uses snapshot at version 5 + only 2 tail events (6 and 7)
    const rebuilt = engine.rebuildAggregate<TaskProjectionState>('task_board', 'task', 'TASK-99');
    expect(rebuilt.fromSnapshotVersion).toBe(5);
    expect(rebuilt.replayedEvents).toBe(2);
    expect(rebuilt.state).toEqual(live);

    // Parity & replay helpers
    expect(verifyProjectionParity(store, engine, 'task_board')).toEqual({
      ok: true,
      checkedAggregates: 1,
      driftedAggregates: [],
    });
    expect(replayCorrelation(store, 'corr-99')).toHaveLength(9);
    expect(replayFromSeq(store, 8).map((e) => e.seq)).toEqual([8, 9]);

    // Simulated in-memory drift is caught by verifyProjectionParity
    const mutatedLive = engine.getState<TaskProjectionState>('task_board', 'TASK-99')!;
    mutatedLive.status = 'corrupted';
    expect(verifyProjectionParity(store, engine, 'task_board')).toEqual({
      ok: false,
      checkedAggregates: 1,
      driftedAggregates: ['TASK-99'],
    });
    store.close();
  });

  it('verifies healthy SHA-256 chains and detects payload, prevHash, and seq gap tampering', () => {
    const makeStore = () => {
      const s = new EventStore(':memory:');
      for (let i = 1; i <= 3; i++) {
        s.append({
          idempotencyKey: `chk-${i}`,
          aggregateType: 'session',
          aggregateId: 's1',
          eventType: 'session.turn_recorded',
          correlationId: 'c1',
          payload: { turn: i },
        });
      }
      return s;
    };

    const clean = makeStore();
    expect(verifyIntegrity(clean)).toEqual({ ok: true, checked: 3, lastSeq: 3 });
    clean.close();

    const payloadTampered = makeStore();
    payloadTampered.rawDb
      .prepare('UPDATE event_log SET payload_json = ? WHERE seq = 2')
      .run('{"turn":999}');
    expect(verifyIntegrity(payloadTampered)).toMatchObject({ ok: false, brokenAtSeq: 2 });
    payloadTampered.close();

    const prevHashTampered = makeStore();
    prevHashTampered.rawDb
      .prepare('UPDATE event_log SET prev_hash = ? WHERE seq = 3')
      .run('f'.repeat(64));
    expect(verifyIntegrity(prevHashTampered)).toMatchObject({ ok: false, brokenAtSeq: 3 });
    prevHashTampered.close();

    const gapTampered = makeStore();
    gapTampered.rawDb.prepare('DELETE FROM event_log WHERE seq = 2').run();
    expect(verifyIntegrity(gapTampered)).toMatchObject({ ok: false, brokenAtSeq: 3 });
    gapTampered.close();
  });
});

describe('Dual-Write Shadow Verification (audit.db & board.db)', () => {
  it('mirrors real AuditQueue + AuditStore writes and reconciles 100% parity', async () => {
    const auditStore = new AuditStore(':memory:');
    const eventStore = new EventStore(':memory:');
    const bridge = new EventBusBridge({ store: eventStore });
    const shadow = new ShadowEventWriter(bridge);
    const engine = new ProjectionEngine(eventStore);
    engine.register(createAuditProjection());

    const queue = new AuditQueue();
    queue.attach(auditStore);
    queue.attachShadowWriter(shadow);

    await queue.add('test_audit', {
      runId: 'run-1',
      tenantId: 'default',
      workflowName: 'bash_exec',
      taskTree: { cmd: 'pnpm typecheck', token: 'secret-should-be-redacted' },
      tokenCount: 150,
      durationMs: 40,
      actorId: 'agent:eng',
      timestamp: '2026-12-23T12:00:00.000Z',
    });
    await queue.add('test_audit', {
      runId: 'run-1',
      tenantId: 'default',
      workflowName: 'quality_gate',
      taskTree: { passed: true },
      tokenCount: 50,
      durationMs: 12,
      actorId: 'system:gate',
      timestamp: '2026-12-23T12:00:01.000Z',
    });

    // Wait for non-blocking microtask shadow writes
    await new Promise((resolve) => setTimeout(resolve, 25));

    const parity = reconcileShadowAudit(eventStore, auditStore);
    expect(parity).toEqual({
      ok: true,
      sourceCount: 2,
      eventCount: 2,
      missingIds: [],
      extraIds: [],
      mismatchedIds: [],
    });

    engine.catchUp('audit_summary');
    expect(engine.getState('audit_summary', 'run-1')).toMatchObject({
      runId: 'run-1',
      recordCount: 2,
      totalTokens: 200,
    });

    // Verify mismatch detection when a row is added directly without shadow mirroring
    auditStore.append({
      runId: 'run-2',
      tenantId: 'default',
      workflowName: 'unmirrored',
      taskTree: {},
      tokenCount: 0,
      durationMs: 1,
      actorId: 'test',
      timestamp: '2026-12-23T12:00:02.000Z',
    });
    const drifted = reconcileShadowAudit(eventStore, auditStore);
    expect(drifted.ok).toBe(false);
    expect(drifted.missingIds).toEqual(['3']);

    auditStore.close();
    eventStore.close();
  });

  it('mirrors BoardStore lifecycle and reconciles 100% parity (and detects out-of-band drift)', async () => {
    const boardStore = new BoardStore(':memory:');
    const eventStore = new EventStore(':memory:');
    const bridge = new EventBusBridge({ store: eventStore });
    const shadow = new ShadowEventWriter(bridge);
    const engine = new ProjectionEngine(eventStore);
    engine.register(createTaskProjection());

    const now = 1_700_000_000_000;
    const t1 = boardStore.insert(
      {
        id: 'TASK-1',
        app: 'godlion',
        title: 'Event store',
        description: 'Build it',
        status: 'todo',
        assignee: { kind: 'agent', agentId: 'software-engineer' },
        priority: 2,
        highImpact: false,
        targetDirectory: 'src',
        workspaceRoot: '.',
        budgetUsd: 5,
        origin: 'human',
        createdBy: 'owner',
        parentTaskId: null,
        rootTaskId: 'TASK-1',
        depth: 0,
        sourceArtifactIds: [],
        fingerprint: 'fp1',
        createdByRunId: null,
      },
      now
    );
    await shadow.mirrorBoardTask(t1, 'task.created');

    const t1Updated = boardStore.update('TASK-1', { status: 'done' }, now + 1000)!;
    await shadow.mirrorBoardTask(t1Updated, 'task.status_changed');

    boardStore.addSpend('TASK-1', 250, 0.25, now + 2000);
    await shadow.mirrorBoardTask(boardStore.get('TASK-1')!, 'task.updated');

    const t2 = boardStore.insert(
      {
        id: 'TASK-2',
        app: 'serafort',
        title: 'Temporary task',
        description: 'Will be removed',
        status: 'backlog',
        assignee: null,
        priority: 1,
        highImpact: false,
        targetDirectory: 'src',
        workspaceRoot: '.',
        budgetUsd: 1,
        origin: 'human',
        createdBy: 'owner',
        parentTaskId: null,
        rootTaskId: 'TASK-2',
        depth: 0,
        sourceArtifactIds: [],
        fingerprint: 'fp2',
        createdByRunId: null,
      },
      now + 3000
    );
    await shadow.mirrorBoardTask(t2, 'task.created');
    boardStore.remove('TASK-2');
    await shadow.mirrorBoardTask(t2, 'task.removed');

    expect(reconcileShadowBoard(eventStore, boardStore, engine)).toEqual({
      ok: true,
      sourceCount: 1,
      eventCount: 1,
      missingIds: [],
      extraIds: [],
      mismatchedIds: [],
    });

    // Out-of-band update to board.db without mirroring is caught
    boardStore.update('TASK-1', { status: 'failed' }, now + 4000);
    const drifted = reconcileShadowBoard(eventStore, boardStore, engine);
    expect(drifted.ok).toBe(false);
    expect(drifted.mismatchedIds).toEqual(['TASK-1']);

    boardStore.close();
    eventStore.close();
  });
});
