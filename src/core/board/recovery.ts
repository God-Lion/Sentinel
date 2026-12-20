/**
 * Startup crash-recovery sweep for `BoardStore`: prunes expired path leases,
 * marks open `board_runs` of orphaned `running` tasks as `interrupted`, and moves
 * stuck `running` tasks back to `todo` (or `failed` if over retry/budget caps).
 *
 * Uses SQLite's own DB-consistent clock when `now` is omitted and never re-queues
 * tasks whose open run is already `suspended` / `awaiting_approval`.
 */
import type Database from 'better-sqlite3';
import type { TaskStatus } from './types.js';
import type { BoardRunRecord, TaskPatch, TaskRecord } from './store_types.js';
import { buildTaskPatchSql } from './store_rows.js';

export interface OrphanSweepDeps {
  db: Database.Database;
  running(): TaskRecord[];
  openRun(taskId: string): BoardRunRecord | undefined;
  countRunsEndedAs(taskId: string, status: 'transient' | 'interrupted' | 'blocked_by_env'): number;
  bump(): number;
}

export interface OrphanSweepResult {
  expiredLeases: number;
  recoveredTasks: string[];
  interruptedRuns: number;
  failedTasks: string[];
}

export function updateTaskIfRevision(
  deps: { db: Database.Database; get(id: string): TaskRecord | undefined; bump(): number },
  id: string,
  expectedRevision: number,
  patch: TaskPatch,
  now: number
): { ok: true; task: TaskRecord } | { ok: false; conflict: 'not_found' | 'stale_revision'; currentRevision?: number } {
  const tx = deps.db.transaction(() => {
    const current = deps.get(id);
    if (!current) return { ok: false as const, conflict: 'not_found' as const };
    if (current.revision !== expectedRevision) {
      return { ok: false as const, conflict: 'stale_revision' as const, currentRevision: current.revision };
    }
    const status = patch.status ?? current.status;
    const assignee = patch.assignee !== undefined ? patch.assignee : current.assignee;
    if (status === 'todo' && !assignee) throw new Error('A task in To Do needs an assignee');

    const { sets, values } = buildTaskPatchSql(patch, now, deps.bump());
    const changed = deps.db
      .prepare(`UPDATE board_tasks SET ${sets.join(', ')} WHERE id = @id AND revision = @expectedRevision`)
      .run({ ...values, id, expectedRevision }).changes;
    if (changed !== 1) {
      const latest = deps.get(id);
      return { ok: false as const, conflict: 'stale_revision' as const, currentRevision: latest?.revision };
    }
    return { ok: true as const, task: deps.get(id)! };
  });
  return tx.immediate();
}

export function sweepOrphanedBoardRuns(
  deps: OrphanSweepDeps,
  now?: number,
  options: { maxInterruptions?: number; activeTaskIds?: ReadonlySet<string> } = {}
): OrphanSweepResult {
  const maxInterruptions = Math.max(1, options.maxInterruptions ?? 3);
  const activeTaskIds = options.activeTaskIds ?? new Set<string>();
  const tx = deps.db.transaction(() => {
    const dbNow =
      now ??
      (deps.db
        .prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS nowMs")
        .get() as { nowMs: number }).nowMs;
    const expiredLeases = deps.db.prepare('DELETE FROM board_path_leases WHERE expires_at <= ?').run(dbNow).changes;
    const activeLeases = new Set(
      (deps.db.prepare('SELECT task_id FROM board_path_leases WHERE expires_at > ?').all(dbNow) as Array<{ task_id: string }>).map(
        (r) => r.task_id
      )
    );
    const runningTasks = deps.running();
    const recoveredTasks: string[] = [];
    const failedTasks: string[] = [];
    let interruptedRuns = 0;

    for (const task of runningTasks) {
      if (activeTaskIds.has(task.id) || activeLeases.has(task.id)) continue;

      const latestOpen = deps.openRun(task.id);
      if (latestOpen && (latestOpen.status === 'suspended' || latestOpen.status === 'awaiting_approval')) {
        continue;
      }

      const openRunRes = deps.db
        .prepare(
          "UPDATE board_runs SET status = 'interrupted', finished_at = ?, detail = COALESCE(detail, 'Recovered after crash/restart sweep') WHERE task_id = ? AND finished_at IS NULL AND status NOT IN ('suspended', 'awaiting_approval')"
        )
        .run(dbNow, task.id);
      interruptedRuns += openRunRes.changes;

      const interruptions = deps.countRunsEndedAs(task.id, 'interrupted');
      const overBudget = task.budgetUsd > 0 && task.costUsd >= task.budgetUsd;
      const nextStatus: TaskStatus = !task.assignee || interruptions >= maxInterruptions || overBudget ? 'failed' : 'todo';
      const note = overBudget
        ? `Failed during crash recovery sweep: task budget ($${task.budgetUsd.toFixed(2)}) exhausted.`
        : nextStatus === 'failed'
          ? `Failed after ${interruptions} interrupted runs (crash recovery sweep).`
          : 'Re-queued to To Do after crash recovery sweep.';
      const patch: TaskPatch =
        nextStatus === 'failed' ? { status: nextStatus, note, finishedAt: dbNow } : { status: nextStatus, note };
      const { sets, values } = buildTaskPatchSql(patch, dbNow, deps.bump());
      deps.db
        .prepare(`UPDATE board_tasks SET ${sets.join(', ')}, claimed_by = NULL WHERE id = @id AND status = 'running'`)
        .run({ ...values, id: task.id });
      recoveredTasks.push(task.id);
      if (nextStatus === 'failed') failedTasks.push(task.id);
    }
    return { expiredLeases, recoveredTasks, interruptedRuns, failedTasks };
  });
  return tx.immediate();
}
