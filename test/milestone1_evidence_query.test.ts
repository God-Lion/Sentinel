import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { A2AAuditLog } from '../src/core/a2a/audit.js';
import { TaskLedger } from '../src/core/a2a/task_ledger.js';
import { createContext, createTask, replySuccess } from '../src/core/a2a/types.js';
import { useA2ARuntime, type A2ARuntime } from '../src/core/a2a/state.js';
import { profilesAuditHistoryTool } from '../src/core/a2a/tools.js';
import {
  buildA2ACommunicationEdges,
  queryA2AEvidence,
  queryTraceEvidence,
} from '../src/core/telemetry/evidence_query.js';
import { RunTraceCollector, runTraceCollector } from '../src/core/telemetry/trace_store.js';
import { buildSystemSnapshot } from '../src/core/channels/system_snapshot.js';

const tmpDirs: string[] = [];
function makeTmpDb(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seraph-m1-'));
  tmpDirs.push(dir);
  return path.join(dir, name);
}

afterEach(() => {
  useA2ARuntime(undefined);
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Milestone 1: evidence_query & grounded snapshot', () => {
  it('keeps handoff pending with hasCompletion=false when no completion event or reply exists', () => {
    const audit = new A2AAuditLog(':memory:', () => 1_000);
    audit.record({
      trace_id: 'trace-open-1',
      kind: 'handoff',
      actor: 'ux-ui-designer',
      target: 'software-engineer',
      task_id: 'task-open-1',
      reason: 'Submit design specification',
    });

    const edges = buildA2ACommunicationEdges(audit.trace('trace-open-1'), []);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      traceId: 'trace-open-1',
      taskId: 'task-open-1',
      sender: 'ux-ui-designer',
      recipient: 'software-engineer',
      kind: 'handoff',
      outcome: 'pending',
      hasCompletion: false,
    });
    audit.close();
  });

  it('joins A2AAuditLog and TaskLedger with filtering and reply summaries', () => {
    let now = 10_000;
    const audit = new A2AAuditLog(':memory:', () => now);
    const ledger = new TaskLedger(':memory:', () => now);

    const ctx = createContext({
      trace_id: 'trace-full-1',
      principal: { id: 'owner', roles: ['owner'], attributes: {} },
    });
    const task = createTask({
      sender: 'assistant',
      recipient: 'software-engineering',
      instruction: 'Fix token refresh bug',
      context: ctx,
    });
    ledger.create(task);
    audit.record({
      trace_id: task.trace_id,
      task_id: task.task_id,
      kind: 'routing_decision',
      actor: 'assistant',
      target: 'software-engineering',
      reason: 'High confidence match for code-implementation',
    });
    audit.record({
      trace_id: task.trace_id,
      task_id: task.task_id,
      kind: 'handoff',
      actor: 'assistant',
      target: 'software-engineering',
      reason: 'Delegated fix',
    });

    now += 2_500;
    const reply = replySuccess(task, { ok: true }, 'Patched refresh handler and tests pass.', now);
    ledger.complete(task.task_id, reply);
    audit.record({
      trace_id: task.trace_id,
      task_id: task.task_id,
      kind: 'handoff_result',
      actor: 'software-engineering',
      target: 'assistant',
      detail: { status: 'succeeded' },
    });

    const result = queryA2AEvidence({
      traceId: task.trace_id,
      runtime: { audit, ledger },
    });
    expect(result.available).toBe(true);
    expect(result.auditReadable).toBe(true);
    expect(result.edges).toHaveLength(2);
    const handoff = result.edges.find((e) => e.kind === 'handoff')!;
    expect(handoff).toMatchObject({
      sender: 'assistant',
      recipient: 'software-engineering',
      outcome: 'succeeded',
      hasCompletion: true,
      durationMs: 2_500,
      replySummary: 'Patched refresh handler and tests pass.',
    });

    const filtered = queryA2AEvidence({
      target: 'nonexistent-profile',
      runtime: { audit, ledger },
    });
    expect(filtered.edges).toHaveLength(0);

    audit.close();
    ledger.close();
  });

  it('retrieves persisted execution traces and diagnostics across collector restart', () => {
    const dbPath = makeTmpDb('audit.db');
    const c1 = new RunTraceCollector(() => 100_000);
    c1.enablePersistence(dbPath);
    const traceId = c1.startTrace('init-stall-1', 'software-engineering');
    c1.recordSpan(traceId, {
      name: 'lane.wait',
      kind: 'queue',
      startMs: 100_000,
      endMs: 101_200,
      durationMs: 1_200,
      queueWaitMs: 1_200,
      status: 'completed',
    });
    c1.finishTrace('init-stall-1', 'FAILED_EXECUTION');
    c1.closePersistence();

    const c2 = new RunTraceCollector(() => 105_000);
    c2.enablePersistence(dbPath);
    try {
      const items = queryTraceEvidence({ id: traceId, collector: c2 });
      expect(items).toHaveLength(1);
      expect(items[0]!.traceId).toBe(traceId);
      expect(items[0]!.diagnostic.signature).toBe('scheduler_stall');
      expect(items[0]!.diagnostic.laneWaitMs).toBe(1_200);
    } finally {
      c2.closePersistence();
    }
  });

  it('surfaces A2A pending handoffs and trace diagnostics in buildSystemSnapshot', () => {
    const audit = new A2AAuditLog(':memory:', () => Date.now());
    const ledger = new TaskLedger(':memory:', () => Date.now());
    audit.record({
      trace_id: 'trace-snap-a2a',
      task_id: 'task-snap-1',
      kind: 'handoff',
      actor: 'ux-ui-designer',
      target: 'software-engineer',
      reason: 'Design handoff',
    });
    useA2ARuntime({ audit, ledger } as unknown as A2ARuntime);

    const traceId = runTraceCollector.startTrace('init-snap-diag', 'software-engineering');
    runTraceCollector.recordSpan(traceId, {
      name: 'lane.wait',
      kind: 'queue',
      startMs: Date.now() - 2_000,
      endMs: Date.now() - 800,
      durationMs: 1_200,
      queueWaitMs: 1_200,
      status: 'completed',
    });
    runTraceCollector.finishTrace('init-snap-diag', 'COMPLETED');

    const snapshot = buildSystemSnapshot({
      text: 'Why was the last trace slow and did the agents communicate?',
      budgetChars: 12_000,
      toon: false,
    });

    expect(snapshot.topics).toContain('delegations');
    expect(snapshot.topics).toContain('traces');
    expect(snapshot.text).toContain('ux-ui-designer → software-engineer');
    expect(snapshot.text).toContain('no completion recorded');
    expect(snapshot.text).toContain('scheduler_stall');

    audit.close();
    ledger.close();
  });

  it('profiles_audit_history returns grounded note when no records match', async () => {
    const audit = new A2AAuditLog(':memory:', () => Date.now());
    const ledger = new TaskLedger(':memory:', () => Date.now());
    useA2ARuntime({ audit, ledger } as unknown as A2ARuntime);

    const res = await profilesAuditHistoryTool.runAsync({
      args: { actor: 'ux-ui-designer', target: 'software-engineer', limit: 10 },
      toolContext: {} as never,
    }) as Record<string, unknown>;

    expect(res.status).toBe('SUCCESS');
    expect(res.edge_count).toBe(0);
    expect(res.note).toMatch(/No matching A2A/);

    audit.close();
    ledger.close();
  });
});
