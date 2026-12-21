/**
 * Read-only evidence query layer uniting existing telemetry and A2A stores:
 *   - `RunTraceCollector` (`run_traces` in `audit.db`) + `diagnoseTraceSignature()`
 *   - `A2AAuditLog` (`db/a2a_audit.db`) — projected into explicit sender → recipient edges
 *   - `TaskLedger` (`db/a2a_tasks.db`) — delegation instructions, states, and reply summaries
 *   - `DecisionReceiptStore` — recorded routing/gate receipts
 *
 * Introduces zero new databases and never mutates runtime state.
 */
import type { A2AAuditLog, AuditEventKind, AuditRecord, AuditSink } from '../a2a/audit.js';
import type { A2ARuntime } from '../a2a/runtime.js';
import { getA2ARuntime } from '../a2a/state.js';
import type { TaskLedger, TaskRecord } from '../a2a/task_ledger.js';
import { getDecisionReceiptStore, type DecisionReceipt } from './decision_receipts.js';
import {
  diagnoseTraceSignature,
  runTraceCollector,
  type RunTrace,
  type RunTraceCollector,
  type TraceDiagnostic,
} from './trace_store.js';

export type A2AEdgeOutcome =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'waiting'
  | 'cancelled'
  | 'blocked'
  | 'routed'
  | 'arbitrated';

export interface A2ACommunicationEdge {
  traceId: string;
  taskId?: string;
  sender: string;
  recipient: string;
  kind: 'handoff' | 'routing_decision' | 'guard_block' | 'arbitration';
  outcome: A2AEdgeOutcome;
  /** True only when a matching completion event (`handoff_result`) or terminal task reply was recorded. */
  hasCompletion: boolean;
  reason?: string;
  at: number;
  completedAt?: number;
  durationMs?: number;
  replySummary?: string;
  errorMessage?: string;
}

export interface A2AEvidenceQuery {
  traceId?: string;
  actor?: string;
  target?: string;
  kind?: AuditEventKind;
  since?: number;
  limit?: number;
  runtime?: Pick<A2ARuntime, 'audit' | 'ledger'>;
}

export interface A2AEvidenceResult {
  available: boolean;
  auditReadable: boolean;
  events: AuditRecord[];
  tasks: TaskRecord[];
  edges: A2ACommunicationEdge[];
}

export interface TraceEvidenceItem {
  traceId: string;
  initiativeId: string;
  profile: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  diagnostic: TraceDiagnostic;
  spansCount: number;
  failedSpans: Array<{ name: string; kind: string; durationMs?: number }>;
  receipts: DecisionReceipt[];
}

type ReadableAuditLog = Pick<A2AAuditLog, 'trace' | 'recent'>;

export function isReadableAuditLog(audit: AuditSink | undefined): audit is ReadableAuditLog & AuditSink {
  return (
    Boolean(audit) &&
    typeof (audit as Partial<ReadableAuditLog>).trace === 'function' &&
    typeof (audit as Partial<ReadableAuditLog>).recent === 'function'
  );
}

function outcomeFromTask(task: TaskRecord): A2AEdgeOutcome {
  switch (task.state) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
    case 'interrupted':
      return 'failed';
    case 'waiting':
      return 'waiting';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

function outcomeFromResultEvent(event: AuditRecord): A2AEdgeOutcome {
  const status = String(event.detail?.status ?? event.detail?.kind ?? event.reason ?? '').toLowerCase();
  if (/success|succeeded|result|ok|completed/.test(status)) return 'succeeded';
  if (/clarif|wait|pending_input|needs_input/.test(status)) return 'waiting';
  if (/cancel/.test(status)) return 'cancelled';
  if (/fail|error|denied|reject/.test(status)) return 'failed';
  return 'succeeded';
}

function replySummaryOf(task: TaskRecord | undefined): { replySummary?: string; errorMessage?: string } {
  const reply = task?.reply;
  if (!reply) return {};
  if (reply.kind === 'result') return { replySummary: (reply.payload.summary ?? '').slice(0, 240) || undefined };
  if (reply.kind === 'error') return { errorMessage: (reply.payload.message ?? '').slice(0, 240) || undefined };
  if (reply.kind === 'clarification') {
    const q = reply.payload.questions?.[0];
    return { replySummary: q ? `Needs input: ${q}`.slice(0, 240) : 'Needs input' };
  }
  return {};
}

/**
 * Projects append-only A2A audit events and task ledger rows into explicit sender → recipient
 * communication edges. A handoff with no recorded `handoff_result` or terminal task state
 * remains `outcome: 'pending'` and `hasCompletion: false` so callers never invent completion.
 */
export function buildA2ACommunicationEdges(
  events: AuditRecord[],
  tasks: TaskRecord[] = []
): A2ACommunicationEdge[] {
  const taskById = new Map<string, TaskRecord>();
  for (const task of tasks) taskById.set(task.task_id, task);

  const resultByKey = new Map<string, AuditRecord>();
  for (const ev of events) {
    if (ev.kind === 'handoff_result') {
      const key = ev.task_id ? `task:${ev.task_id}` : `trace:${ev.trace_id}:${ev.target ?? ''}:${ev.actor}`;
      resultByKey.set(key, ev);
    }
  }

  const edges: A2ACommunicationEdge[] = [];
  const seenTaskEdges = new Set<string>();

  for (const ev of events) {
    if (ev.kind === 'handoff') {
      const task = ev.task_id ? taskById.get(ev.task_id) : undefined;
      const resultEv =
        (ev.task_id ? resultByKey.get(`task:${ev.task_id}`) : undefined) ??
        resultByKey.get(`trace:${ev.trace_id}:${ev.actor}:${ev.target ?? ''}`);

      let outcome: A2AEdgeOutcome = 'pending';
      let hasCompletion = false;
      let completedAt: number | undefined;
      if (resultEv) {
        outcome = outcomeFromResultEvent(resultEv);
        hasCompletion = outcome !== 'waiting';
        completedAt = resultEv.at;
      } else if (task && task.state !== 'queued' && task.state !== 'running') {
        outcome = outcomeFromTask(task);
        hasCompletion = outcome !== 'waiting' && outcome !== 'pending';
        completedAt = task.updated_at;
      }

      if (ev.task_id) seenTaskEdges.add(ev.task_id);
      edges.push({
        traceId: ev.trace_id,
        ...(ev.task_id && { taskId: ev.task_id }),
        sender: ev.actor,
        recipient: ev.target ?? task?.recipient ?? 'unknown',
        kind: 'handoff',
        outcome,
        hasCompletion,
        ...(ev.reason && { reason: ev.reason }),
        at: ev.at,
        ...(completedAt !== undefined && { completedAt, durationMs: Math.max(0, completedAt - ev.at) }),
        ...replySummaryOf(task),
      });
      continue;
    }

    if (ev.kind === 'routing_decision' || ev.kind === 'guard_block' || ev.kind === 'arbitration') {
      edges.push({
        traceId: ev.trace_id,
        ...(ev.task_id && { taskId: ev.task_id }),
        sender: ev.actor,
        recipient: ev.target ?? 'owner',
        kind: ev.kind,
        outcome: ev.kind === 'guard_block' ? 'blocked' : ev.kind === 'arbitration' ? 'arbitrated' : 'routed',
        hasCompletion: true,
        ...(ev.reason && { reason: ev.reason }),
        at: ev.at,
      });
    }
  }

  // Include ledger tasks whose `handoff` audit event fell outside the queried window (or was skipped).
  for (const task of tasks) {
    if (seenTaskEdges.has(task.task_id)) continue;
    const outcome = outcomeFromTask(task);
    const hasCompletion = outcome === 'succeeded' || outcome === 'failed' || outcome === 'cancelled';
    edges.push({
      traceId: task.trace_id,
      taskId: task.task_id,
      sender: task.task.sender || 'assistant',
      recipient: task.recipient,
      kind: 'handoff',
      outcome,
      hasCompletion,
      reason: task.task.payload.instruction.slice(0, 180),
      at: task.created_at,
      ...(hasCompletion && { completedAt: task.updated_at, durationMs: Math.max(0, task.updated_at - task.created_at) }),
      ...replySummaryOf(task),
    });
  }

  return edges.sort((a, b) => b.at - a.at);
}

/**
 * Retrieves recorded A2A audit events, task ledger rows, and projected sender → recipient edges.
 */
export function queryA2AEvidence(query: A2AEvidenceQuery = {}): A2AEvidenceResult {
  const runtime = query.runtime ?? getA2ARuntime();
  if (!runtime) {
    return { available: false, auditReadable: false, events: [], tasks: [], edges: [] };
  }
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const auditReadable = isReadableAuditLog(runtime.audit);

  let events: AuditRecord[] = [];
  if (auditReadable) {
    try {
      events = query.traceId
        ? runtime.audit.trace(query.traceId)
        : runtime.audit.recent({
            kind: query.kind,
            actor: query.actor,
            target: query.target,
            since: query.since,
            limit,
          });
      if (query.traceId) {
        events = events.filter((ev) => {
          if (query.kind && ev.kind !== query.kind) return false;
          if (query.actor && ev.actor !== query.actor) return false;
          if (query.target && ev.target !== query.target) return false;
          if (query.since !== undefined && ev.at < query.since) return false;
          return true;
        });
      }
    } catch {
      events = [];
    }
  }

  let tasks: TaskRecord[] = [];
  const ledger: Pick<TaskLedger, 'byTrace' | 'recent'> | undefined = runtime.ledger;
  if (ledger) {
    try {
      tasks = query.traceId ? ledger.byTrace(query.traceId) : ledger.recent(limit);
      if (query.actor || query.target || query.since !== undefined) {
        tasks = tasks.filter((t) => {
          if (query.actor && t.task.sender !== query.actor) return false;
          if (query.target && t.recipient !== query.target) return false;
          if (query.since !== undefined && t.updated_at < query.since) return false;
          return true;
        });
      }
    } catch {
      tasks = [];
    }
  }

  return {
    available: true,
    auditReadable,
    events,
    tasks,
    edges: buildA2ACommunicationEdges(events, tasks),
  };
}

function toEvidenceItem(trace: RunTrace, receipts: DecisionReceipt[]): TraceEvidenceItem {
  return {
    traceId: trace.traceId,
    initiativeId: trace.initiativeId,
    profile: trace.profile,
    status: trace.status,
    startedAt: trace.startedAt,
    ...(trace.finishedAt !== undefined && { finishedAt: trace.finishedAt }),
    ...(trace.durationMs !== undefined && { durationMs: trace.durationMs }),
    diagnostic: diagnoseTraceSignature(trace),
    spansCount: trace.spans.length,
    failedSpans: trace.spans
      .filter((s) => s.status === 'failed' && s.kind !== 'run')
      .map((s) => ({ name: s.name, kind: s.kind, ...(s.durationMs !== undefined && { durationMs: s.durationMs }) })),
    receipts,
  };
}

/**
 * Retrieves persisted execution traces paired with deterministic latency diagnostics
 * (`scheduler_stall`, `prefix_cache_miss`, `model_reload_or_vram_thrash`) and decision receipts.
 */
export function queryTraceEvidence(opts: {
  id?: string;
  limit?: number;
  collector?: Pick<RunTraceCollector, 'getTrace' | 'listTraces'>;
} = {}): TraceEvidenceItem[] {
  const collector = opts.collector ?? runTraceCollector;
  const receiptStore = getDecisionReceiptStore();

  const receiptsFor = (initiativeId: string): DecisionReceipt[] => {
    if (!receiptStore) return [];
    try {
      return receiptStore.recent({ runId: initiativeId, limit: 10 });
    } catch {
      return [];
    }
  };

  if (opts.id) {
    const trace = collector.getTrace(opts.id);
    return trace ? [toEvidenceItem(trace, receiptsFor(trace.initiativeId))] : [];
  }

  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  return collector.listTraces(limit).map((t) => toEvidenceItem(t, receiptsFor(t.initiativeId)));
}
