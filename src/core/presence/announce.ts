/**
 * How the parts of the system that know nothing of presence tell the bus what happened. Each reads its input defensively (a
 * profile's report may carry more or less than `RunReport`) and never throws.
 */
import type { RoutineName, RoutineStore } from '../entity/routine_policy.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { getPresenceBus } from './bus.js';

const brief = (value: unknown, max = 200): string => {
  const text = String(sanitizeLogValue(String(value ?? ''))).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export interface RunEnd {
  initiative: { initiativeId: string; title?: unknown };
  profile: string;
  workspace: string;
  report?: { status?: unknown; mutatedFiles?: unknown[]; qualityGateResult?: { passed?: unknown } } | object;
  status?: string;
  error?: unknown;
}

/** A run ended (finished, failed, was cancelled or parked at the gate). */
export function announceRunFinished({ initiative, profile, workspace, report, status, error }: RunEnd): void {
  const r = report as { status?: unknown; mutatedFiles?: unknown[]; qualityGateResult?: { passed?: unknown } } | undefined;
  const gatePassed = r?.qualityGateResult?.passed;
  const title = typeof initiative.title === 'string' && initiative.title ? initiative.title : undefined;
  getPresenceBus().publish({
    kind: 'run.finished',
    initiativeId: initiative.initiativeId,
    profile,
    workspace,
    ...(title && { title }),
    status: status ?? String(r?.status ?? 'unknown'),
    filesChanged: Array.isArray(r?.mutatedFiles) ? r.mutatedFiles.length : 0,
    ...(typeof gatePassed === 'boolean' && { gatePassed }),
    ...(error !== undefined && { error: error instanceof Error ? error.message : String(error) }),
  });
}

/**
 * One event of a run, as the run journal records it. Only the steps worth following live are announced: an agent or node starting,
 * finishing or failing, a tool that failed, and a warning, error or security note. The model's thoughts, tool calls and the
 * ordinary log lines are too many to be of use.
 */
export function announceRunEvent(initiativeId: string, type: string, data: unknown): void {
  try {
    const e = data as Record<string, unknown> | null;
    if (!e || typeof e !== 'object') return;
    const bus = getPresenceBus();
    if (type === 'node') {
      bus.publish({ kind: 'run.event', initiativeId, type, name: brief(e.name, 80), status: brief(e.status, 20), summary: brief(e.summary) });
    } else if (type === 'tool_result' && e.ok === false) {
      bus.publish({ kind: 'run.event', initiativeId, type, name: `${brief(e.agent, 40)}: ${brief(e.tool, 40)}`, status: 'failed', summary: brief(e.detail) });
    } else if (type === 'log' && (e.level === 'warn' || e.level === 'error' || e.level === 'security')) {
      bus.publish({ kind: 'run.event', initiativeId, type, name: brief(e.component, 60), status: String(e.level), summary: brief(e.message) });
    }
  } catch {
    // Announcing never disturbs a run
  }
}

export interface A2ATaskChange {
  task_id: string;
  trace_id: string;
  recipient: string;
  state: string;
  background: boolean;
}

/** A task delegated to another profile was created or changed state. */
export function announceA2ATask(task: A2ATaskChange): void {
  try {
    getPresenceBus().publish({ kind: 'a2a.task', taskId: task.task_id, traceId: task.trace_id, recipient: task.recipient, state: task.state, background: task.background });
  } catch {
    // The ledger is a record of the work, not a condition of it
  }
}

/**
 * Wraps the store the entity keeps its routine records in, and announces each routine that ended since the last save. The entity
 * saves after every run, so what changed between two saves is exactly the routine that just finished; watching the store keeps
 * the announcement out of the entity itself.
 */
export function observeRoutines(inner: RoutineStore): RoutineStore {
  const seen = new Map<string, number | null>();
  return {
    load() {
      const loaded = inner.load();
      for (const [name, record] of Object.entries(loaded)) seen.set(name, record?.lastExecutedAt ?? null);
      return loaded;
    },
    save(routines) {
      inner.save(routines);
      try {
        for (const [name, record] of Object.entries(routines) as Array<[RoutineName, (typeof routines)[RoutineName]]>) {
          const at = record.lastExecutedAt ?? null;
          if (at === null || seen.get(name) === at) continue;
          seen.set(name, at);
          const ok = record.status !== 'failed';
          getPresenceBus().publish({
            kind: 'routine.settled',
            name,
            ok,
            ...(record.summary && ok && { summary: brief(record.summary) }),
            ...(record.error && !ok && { error: brief(record.error) }),
            failuresInRow: record.consecutiveFailures ?? 0,
          });
        }
      } catch {
        // Remembering is the store's job; telling is a convenience
      }
    },
  };
}
