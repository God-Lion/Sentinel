/**
 * The Task Board, kept on the server so every browser, the scheduler's neighbours and (later) the agents see one board.
 *
 * The file is opened on first use (importing this module creates nothing) and is git-ignored; it holds task descriptions
 * and run write-ups, so it is as sensitive as the tasks themselves. Two rules live in the store, not in its callers, so
 * no code path can break them: a task in `todo` always has an assignee, and at most one task is `running` at a time.
 */
import * as path from 'node:path';
import type Database from 'better-sqlite3';
import { acquireSqlLease, assertSqlLeaseEpoch, releaseSqlLease, sqlLease, type LeaseBackend } from '../utils/lease.js';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { normalizeScopePath, pathsOverlap } from './concurrency.js';
import { DEFAULT_BOARD_SETTINGS, type BoardSettings, type TaskStatus } from './types.js';
import type { BoardRunRecord, GoalCounts, GoalPatch, GoalRecord, NewGoalRecord, NewTaskRecord, TaskPatch, TaskRecord } from './store_types.js';
import { buildTaskPatchSql, cleanDetail, toGoal, toRun, toTask, type GoalRow, type RunRow, type TaskRow } from './store_rows.js';
import { createBoardSchema } from './store_schema.js';

// The records are defined in store_types.ts; they are named here too because this is where the rest of the code imports them from
export type { BoardRunRecord, GoalCounts, GoalPatch, GoalRecord, NewGoalRecord, NewTaskRecord, TaskPatch, TaskRecord } from './store_types.js';

/**
 * What the planner's own turns for a goal are filed under in the run ledger, so the day's spend and the goal's spend both see
 * them. It is not a task id (those start with `TASK-`), so it cannot clash with one.
 */
export const goalCostKey = (goalId: string): string => `goal:${goalId}`;

/** The statuses a task can be claimed from: it has not started, is waiting on environment, or a person is trying it again. */
export const CLAIMABLE: readonly TaskStatus[] = ['todo', 'backlog', 'failed', 'blocked_by_env'];

/**
 * The settings a person has not changed. The price of a token is the one thing that depends on where the server runs: it is
 * `PIPELINE_USD_PER_MTOK` when that is a number of 0 or more.
 */
export function boardDefaults(env: NodeJS.ProcessEnv = process.env): BoardSettings {
  const price = Number(env.PIPELINE_USD_PER_MTOK);
  return { ...DEFAULT_BOARD_SETTINGS, ...(env.PIPELINE_USD_PER_MTOK?.trim() && Number.isFinite(price) && price >= 0 && { usdPerMillionTokens: price }) };
}

export interface PathLeaseRecord {
  taskId: string;
  workspaceRoot: string;
  scopePath: string;
  owner: string;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export class BoardStore {
  private conn: Database.Database | null = null;

  /** `:memory:` keeps the board in the process. */
  constructor(private readonly dbPath: string = ':memory:') {}

  /** Which server runs Autopilot, when several share this file (see `utils/lease.ts`). */
  leases(): LeaseBackend {
    return sqlLease(() => this.db);
  }

  /** Takes or renews Autopilot's lease for `owner` until `now + ttlMs`; false while another owner holds an unexpired one. */
  acquireLease(owner: string, now: number, ttlMs: number): boolean {
    return acquireSqlLease(this.db, 'autopilot', owner, ttlMs, now);
  }

  releaseLease(owner: string): void {
    releaseSqlLease(this.db, 'autopilot', owner);
  }

  /**
   * Atomically acquires a path-scoped lease in WAL mode (`BEGIN IMMEDIATE`).
   * Prunes expired leases, rejects ancestor/descendant overlaps (with `.` as full-repo barrier), and upserts the lease.
   */
  acquirePathLease(
    taskId: string,
    workspaceRoot: string,
    scopePath: string | undefined,
    owner: string,
    now: number,
    ttlMs: number
  ): { ok: true; lease: PathLeaseRecord } | { ok: false; conflict: PathLeaseRecord } {
    const resolvedRoot = path.resolve(workspaceRoot);
    const normalizedScope = normalizeScopePath(scopePath);
    const expiresAt = now + Math.max(1, ttlMs);
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM board_path_leases WHERE expires_at <= ?').run(now);
      const rows = this.db
        .prepare(
          `SELECT task_id, workspace_root, scope_path, owner, acquired_at, heartbeat_at, expires_at
           FROM board_path_leases
           WHERE workspace_root = ? AND task_id != ?`
        )
        .all(resolvedRoot, taskId) as Array<{
        task_id: string;
        workspace_root: string;
        scope_path: string;
        owner: string;
        acquired_at: number;
        heartbeat_at: number;
        expires_at: number;
      }>;
      for (const row of rows) {
        if (pathsOverlap(row.scope_path, normalizedScope)) {
          return {
            ok: false as const,
            conflict: {
              taskId: row.task_id,
              workspaceRoot: row.workspace_root,
              scopePath: row.scope_path,
              owner: row.owner,
              acquiredAt: row.acquired_at,
              heartbeatAt: row.heartbeat_at,
              expiresAt: row.expires_at,
            },
          };
        }
      }
      this.db
        .prepare(
          `INSERT INTO board_path_leases (task_id, workspace_root, scope_path, owner, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (task_id) DO UPDATE SET
             workspace_root = excluded.workspace_root,
             scope_path = excluded.scope_path,
             owner = excluded.owner,
             heartbeat_at = excluded.heartbeat_at,
             expires_at = excluded.expires_at`
        )
        .run(taskId, resolvedRoot, normalizedScope, owner, now, now, expiresAt);
      return {
        ok: true as const,
        lease: {
          taskId,
          workspaceRoot: resolvedRoot,
          scopePath: normalizedScope,
          owner,
          acquiredAt: now,
          heartbeatAt: now,
          expiresAt,
        },
      };
    });
    return tx.immediate();
  }

  /** Renews an active path lease's heartbeat and expiry. Returns false if the lease is gone or owned by another server. */
  heartbeatPathLease(taskId: string, owner: string, now: number, ttlMs: number): boolean {
    const res = this.db
      .prepare('UPDATE board_path_leases SET heartbeat_at = ?, expires_at = ? WHERE task_id = ? AND owner = ?')
      .run(now, now + Math.max(1, ttlMs), taskId, owner);
    return res.changes > 0;
  }

  /** Releases a task's path lease (optionally scoped to `owner`). */
  releasePathLease(taskId: string, owner?: string): void {
    if (owner) {
      this.db.prepare('DELETE FROM board_path_leases WHERE task_id = ? AND owner = ?').run(taskId, owner);
    } else {
      this.db.prepare('DELETE FROM board_path_leases WHERE task_id = ?').run(taskId);
    }
  }

  /** Lists currently active path leases (pruning expired ones when `now` is provided). */
  listPathLeases(now?: number): PathLeaseRecord[] {
    const rows = (
      now !== undefined
        ? this.db
            .prepare(
              'SELECT task_id, workspace_root, scope_path, owner, acquired_at, heartbeat_at, expires_at FROM board_path_leases WHERE expires_at > ?'
            )
            .all(now)
        : this.db
            .prepare('SELECT task_id, workspace_root, scope_path, owner, acquired_at, heartbeat_at, expires_at FROM board_path_leases')
            .all()
    ) as Array<{
      task_id: string;
      workspace_root: string;
      scope_path: string;
      owner: string;
      acquired_at: number;
      heartbeat_at: number;
      expires_at: number;
    }>;
    return rows.map((row) => ({
      taskId: row.task_id,
      workspaceRoot: row.workspace_root,
      scopePath: row.scope_path,
      owner: row.owner,
      acquiredAt: row.acquired_at,
      heartbeatAt: row.heartbeat_at,
      expiresAt: row.expires_at,
    }));
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      createBoardSchema(this.conn);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  // ---- revision ----

  /** Changes whenever anything on the board does. */
  get revision(): number {
    return (this.db.prepare("SELECT value FROM board_meta WHERE key = 'revision'").get() as { value: number }).value;
  }

  /** A number kept beside the revision (when the last digest went out). Does not change the revision: nothing on the board changed. */
  getMeta(key: string): number | undefined {
    return (this.db.prepare('SELECT value FROM board_meta WHERE key = ?').get(key) as { value: number } | undefined)?.value;
  }

  setMeta(key: string, value: number): void {
    this.db.prepare('INSERT INTO board_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, Math.round(value));
  }

  private bump(): number {
    this.db.prepare("UPDATE board_meta SET value = value + 1 WHERE key = 'revision'").run();
    return this.revision;
  }

  // ---- tasks ----

  /** `createdAt` keeps the original time of a task that is being imported. */
  insert(task: NewTaskRecord, now: number, createdAt: number = now): TaskRecord {
    if (task.status === 'todo' && !task.assignee) throw new Error('A task in To Do needs an assignee');
    const revision = this.bump();
    this.db
      .prepare(
        `INSERT INTO board_tasks (
           id, app, title, description, status, assignee, priority, high_impact, autonomous, target_directory, workspace_root,
           budget_usd, verification_commands, require_changes, read_only, reference_artifact_ids, env_probes, origin, created_by, parent_task_id,
           root_task_id, depth, source_artifact_ids, fingerprint, created_by_run_id, goal_id, note, result, artifact_ids, tokens_spent,
           cost_usd, started_at, finished_at, created_at, updated_at, revision
         ) VALUES (
           @id, @app, @title, @description, @status, @assignee, @priority, @highImpact, @autonomous, @targetDirectory, @workspaceRoot,
           @budgetUsd, @verificationCommands, @requireChanges, @readOnly, @referenceArtifactIds, @envProbes, @origin, @createdBy, @parentTaskId,
           @rootTaskId, @depth, @sourceArtifactIds, @fingerprint, @createdByRunId, @goalId, @note, @result, @artifactIds, @tokensSpent,
           @costUsd, @startedAt, @finishedAt, @createdAt, @now, @revision
         )`
      )
      .run({
        id: task.id,
        app: task.app,
        title: task.title,
        description: task.description,
        status: task.status,
        assignee: task.assignee ? JSON.stringify(task.assignee) : null,
        priority: task.priority,
        highImpact: task.highImpact ? 1 : 0,
        autonomous: task.autonomous ? 1 : 0,
        targetDirectory: task.targetDirectory,
        workspaceRoot: task.workspaceRoot,
        budgetUsd: task.budgetUsd,
        verificationCommands: task.verificationCommands ? JSON.stringify(task.verificationCommands) : null,
        requireChanges: task.requireChanges ? 1 : 0,
        readOnly: task.readOnly ? 1 : 0,
        referenceArtifactIds: task.referenceArtifactIds ? JSON.stringify(task.referenceArtifactIds) : null,
        envProbes: task.envProbes ? JSON.stringify(task.envProbes) : null,
        origin: task.origin,
        createdBy: task.createdBy,
        parentTaskId: task.parentTaskId,
        rootTaskId: task.rootTaskId,
        depth: task.depth,
        sourceArtifactIds: JSON.stringify(task.sourceArtifactIds),
        fingerprint: task.fingerprint,
        createdByRunId: task.createdByRunId,
        goalId: task.goalId ?? null,
        note: task.note ?? null,
        result: task.result ? JSON.stringify(task.result) : null,
        artifactIds: JSON.stringify(task.artifactIds ?? []),
        tokensSpent: task.tokensSpent ?? 0,
        costUsd: task.costUsd ?? 0,
        startedAt: task.startedAt ?? null,
        finishedAt: task.finishedAt ?? null,
        createdAt,
        now,
        revision,
      });
    return this.get(task.id)!;
  }

  get(id: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row && toTask(row);
  }

  /** Newest first. */
  list(filter: { app?: string; status?: TaskStatus } = {}): TaskRecord[] {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.app !== undefined) (where.push('app = ?'), values.push(filter.app));
    if (filter.status !== undefined) (where.push('status = ?'), values.push(filter.status));
    const rows = this.db.prepare(`SELECT * FROM board_tasks${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`).all(...values) as TaskRow[];
    return rows.map(toTask);
  }

  /** Every task of one tree: the task a person made and everything derived from it. */
  tree(rootTaskId: string): TaskRecord[] {
    return (this.db.prepare('SELECT * FROM board_tasks WHERE root_task_id = ? ORDER BY depth, created_at, id').all(rootTaskId) as TaskRow[]).map(toTask);
  }

  /** Tasks that are ready to be picked up, best first: highest priority, then shallowest, then oldest. */
  nextTodo(app?: string): TaskRecord[] {
    const rows = (app === undefined
      ? this.db.prepare("SELECT * FROM board_tasks WHERE status = 'todo' ORDER BY priority DESC, depth ASC, created_at ASC, id ASC").all()
      : this.db.prepare("SELECT * FROM board_tasks WHERE status = 'todo' AND app = ? ORDER BY priority DESC, depth ASC, created_at ASC, id ASC").all(app)) as TaskRow[];
    return rows.map(toTask);
  }

  /** A task of the same app with this fingerprint that is not finished, or any task in the same tree. */
  findDuplicate(app: string, fingerprint: string, rootTaskId: string): TaskRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM board_tasks
         WHERE fingerprint = @fingerprint
           AND ((app = @app AND status NOT IN ('done', 'failed')) OR root_task_id = @root)
         ORDER BY created_at LIMIT 1`
      )
      .get({ fingerprint, app, root: rootTaskId }) as TaskRow | undefined;
    return row && toTask(row);
  }

  /** Changes a task. Returns it, or undefined when it does not exist. */
  update(id: string, patch: TaskPatch, now: number): TaskRecord | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const status = patch.status ?? current.status;
    const assignee = patch.assignee !== undefined ? patch.assignee : current.assignee;
    if (status === 'todo' && !assignee) throw new Error('A task in To Do needs an assignee');

    const { sets, values } = buildTaskPatchSql(patch, now, this.bump());
    this.db.prepare(`UPDATE board_tasks SET ${sets.join(', ')} WHERE id = @id`).run({ ...values, id });
    return this.get(id);
  }

  /**
   * Optimistic CAS mutation: applies `patch` only if the task's current `revision` equals `expectedRevision`.
   * Rejects stale background commits or concurrent updates without overwriting newer state.
   */
  updateIfRevision(
    id: string,
    expectedRevision: number,
    patch: TaskPatch,
    now: number
  ): { ok: true; task: TaskRecord } | { ok: false; conflict: 'not_found' | 'stale_revision'; currentRevision?: number } {
    const tx = this.db.transaction(() => {
      const current = this.get(id);
      if (!current) return { ok: false as const, conflict: 'not_found' as const };
      if (current.revision !== expectedRevision) {
        return { ok: false as const, conflict: 'stale_revision' as const, currentRevision: current.revision };
      }
      const status = patch.status ?? current.status;
      const assignee = patch.assignee !== undefined ? patch.assignee : current.assignee;
      if (status === 'todo' && !assignee) throw new Error('A task in To Do needs an assignee');

      const { sets, values } = buildTaskPatchSql(patch, now, this.bump());
      const changed = this.db
        .prepare(`UPDATE board_tasks SET ${sets.join(', ')} WHERE id = @id AND revision = @expectedRevision`)
        .run({ ...values, id, expectedRevision }).changes;
      if (changed !== 1) {
        const latest = this.get(id);
        return { ok: false as const, conflict: 'stale_revision' as const, currentRevision: latest?.revision };
      }
      return { ok: true as const, task: this.get(id)! };
    });
    return tx.immediate();
  }

  /**
   * Startup crash-recovery sweep: removes expired path leases, marks open `board_runs` of orphaned
   * `running` tasks as `interrupted`, and moves stuck `running` tasks back to `todo` (or `failed`
   * if they exceeded `maxInterruptions`, exceeded `budgetUsd`, or have no assignee).
   *
   * Never re-queues tasks that are `awaiting_approval` or have a suspended approval run, and defaults
   * to SQLite's own DB-consistent clock when `now` is omitted so multi-process clock skew cannot
   * prematurely expire live leases.
   */
  sweepOrphanedRuns(
    now?: number,
    options: { maxInterruptions?: number; activeTaskIds?: ReadonlySet<string> } = {}
  ): { expiredLeases: number; recoveredTasks: string[]; interruptedRuns: number; failedTasks: string[] } {
    const maxInterruptions = Math.max(1, options.maxInterruptions ?? 3);
    const activeTaskIds = options.activeTaskIds ?? new Set<string>();
    const tx = this.db.transaction(() => {
      const dbNow =
        now ??
        (this.db.prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS nowMs").get() as {
          nowMs: number;
        }).nowMs;
      const expiredLeases = this.db.prepare('DELETE FROM board_path_leases WHERE expires_at <= ?').run(dbNow).changes;
      const activeLeases = new Set(
        (this.db.prepare('SELECT task_id FROM board_path_leases WHERE expires_at > ?').all(dbNow) as Array<{ task_id: string }>).map(
          (r) => r.task_id
        )
      );
      const runningTasks = this.running();
      const recoveredTasks: string[] = [];
      const failedTasks: string[] = [];
      let interruptedRuns = 0;

      for (const task of runningTasks) {
        if (activeTaskIds.has(task.id) || activeLeases.has(task.id)) continue;

        // Guard: if the latest open run is already suspended for manual approval, preserve it instead of re-queueing.
        const latestOpen = this.openRun(task.id);
        if (latestOpen && (latestOpen.status === 'suspended' || latestOpen.status === 'awaiting_approval')) {
          continue;
        }

        const openRunRes = this.db
          .prepare(
            "UPDATE board_runs SET status = 'interrupted', finished_at = ?, detail = COALESCE(detail, 'Recovered after crash/restart sweep') WHERE task_id = ? AND finished_at IS NULL AND status NOT IN ('suspended', 'awaiting_approval')"
          )
          .run(dbNow, task.id);
        interruptedRuns += openRunRes.changes;

        const interruptions = this.countRunsEndedAs(task.id, 'interrupted');
        const overBudget = task.budgetUsd > 0 && task.costUsd >= task.budgetUsd;
        const nextStatus: TaskStatus = !task.assignee || interruptions >= maxInterruptions || overBudget ? 'failed' : 'todo';
        const note = overBudget
          ? `Failed during crash recovery sweep: task budget ($${task.budgetUsd.toFixed(2)}) exhausted.`
          : nextStatus === 'failed'
            ? `Failed after ${interruptions} interrupted runs (crash recovery sweep).`
            : 'Re-queued to To Do after crash recovery sweep.';
        const patch: TaskPatch =
          nextStatus === 'failed' ? { status: nextStatus, note, finishedAt: dbNow } : { status: nextStatus, note };
        const { sets, values } = buildTaskPatchSql(patch, dbNow, this.bump());
        this.db.prepare(`UPDATE board_tasks SET ${sets.join(', ')}, claimed_by = NULL WHERE id = @id AND status = 'running'`).run({ ...values, id: task.id });
        recoveredTasks.push(task.id);
        if (nextStatus === 'failed') failedTasks.push(task.id);
      }
      return { expiredLeases, recoveredTasks, interruptedRuns, failedTasks };
    });
    return tx.immediate();
  }

  /** Remembers that a person turned down a grooming suggestion for a task as it reads now. */
  dismissTriage(taskId: string, basis: string, now: number): void {
    this.db.prepare('INSERT OR REPLACE INTO board_triage_dismissed (task_id, basis, at) VALUES (?, ?, ?)').run(taskId, basis, now);
  }

  /** `taskId:basis` of every suggestion turned down. */
  dismissedTriage(): Set<string> {
    return new Set((this.db.prepare('SELECT task_id, basis FROM board_triage_dismissed').all() as Array<{ task_id: string; basis: string }>).map((r) => `${r.task_id}:${r.basis}`));
  }

  /** Adds to what a task and its tree have spent. */
  addSpend(id: string, tokens: number, costUsd: number, now: number): void {
    this.db
      .prepare('UPDATE board_tasks SET tokens_spent = tokens_spent + ?, cost_usd = cost_usd + ?, updated_at = ?, revision = ? WHERE id = ?')
      .run(Math.round(tokens), costUsd, now, this.bump(), id);
  }

  remove(id: string): boolean {
    const removed = this.db.prepare('DELETE FROM board_tasks WHERE id = ?').run(id).changes > 0;
    if (removed) {
      this.db.prepare('DELETE FROM board_runs WHERE task_id = ?').run(id);
      this.bump();
    }
    return removed;
  }

  /**
   * Takes a task to run it. One statement checks that active running tasks stay below `maxConcurrent` and moves the task,
   * so concurrent callers cannot overshoot the limit. Returns false when the task is not in `from` or the limit is reached.
   */
  claim(id: string, owner: string, now: number, from: readonly TaskStatus[] = CLAIMABLE, maxConcurrent = 1): boolean {
    const limit = Math.max(1, Math.floor(maxConcurrent || 1));
    const marks = from.map(() => '?').join(', ');
    const changes = this.db
      .prepare(
        `UPDATE board_tasks SET status = 'running', claimed_by = ?, started_at = ?, finished_at = NULL, updated_at = ?, revision = ?
         WHERE id = ? AND status IN (${marks})
           AND (SELECT COUNT(*) FROM board_tasks WHERE status = 'running') < ?`
      )
      // The revision is taken before the outcome is known: a number spent on a lost claim is harmless, a missed one is not
      .run(owner, now, now, this.bump(), id, ...from, limit).changes;
    return changes === 1;
  }

  running(): TaskRecord[] {
    return (this.db.prepare("SELECT * FROM board_tasks WHERE status = 'running' ORDER BY started_at").all() as TaskRow[]).map(toTask);
  }

  awaitingApproval(): TaskRecord[] {
    return (this.db.prepare("SELECT * FROM board_tasks WHERE status = 'awaiting_approval' ORDER BY updated_at").all() as TaskRow[]).map(toTask);
  }

  /** Tasks that agents or the planner made during one run, for the cap on how many a run may add. */
  countCreatedByRun(runId: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM board_tasks WHERE created_by_run_id = ?').get(runId) as { n: number }).n;
  }

  /** Open tasks agents made, for the cap on how many may pile up. */
  openAgentTasks(app: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM board_tasks WHERE app = ? AND origin IN ('agent', 'artifact-derivation', 'goal') AND status IN ('backlog', 'todo', 'running', 'awaiting_approval')")
        .get(app) as { n: number }
    ).n;
  }

  // ---- runs and spend ----

  addRun(run: Omit<BoardRunRecord, 'id' | 'detail' | 'finishedAt' | 'tokens' | 'costUsd' | 'status'> & Partial<Pick<BoardRunRecord, 'status' | 'detail'>>): number {
    const result = this.db
      .prepare('INSERT INTO board_runs (task_id, root_task_id, initiative_id, mode, trigger, started_at, status, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(run.taskId, run.rootTaskId, run.initiativeId, run.mode, run.trigger, run.startedAt, run.status ?? 'running', cleanDetail(run.detail));
    return Number(result.lastInsertRowid);
  }

  /** Asserts that `expectedEpoch` has not been superseded for `leaseName` (e.g. `autopilot`), throwing `StaleEpochError` if fenced. */
  assertLeaseEpoch(leaseName: string, expectedEpoch: number): void {
    assertSqlLeaseEpoch(this.db, leaseName, expectedEpoch);
  }

  finishRun(
    runId: number,
    outcome: { status: string; tokens: number; costUsd: number; finishedAt: number; detail?: string | null; leaseName?: string; expectedEpoch?: number }
  ): void {
    if (outcome.leaseName && outcome.expectedEpoch !== undefined) {
      assertSqlLeaseEpoch(this.db, outcome.leaseName, outcome.expectedEpoch);
    }
    this.db
      .prepare('UPDATE board_runs SET status = ?, tokens = ?, cost_usd = ?, finished_at = ?, detail = ? WHERE id = ?')
      .run(outcome.status, Math.round(outcome.tokens), outcome.costUsd, outcome.finishedAt, cleanDetail(outcome.detail), runId);
  }

  /** The latest run of a task that is still marked running. */
  openRun(taskId: string): BoardRunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM board_runs WHERE task_id = ? AND finished_at IS NULL ORDER BY id DESC LIMIT 1").get(taskId) as RunRow | undefined;
    return row && toRun(row);
  }

  runsOf(taskId: string): BoardRunRecord[] {
    return (this.db.prepare('SELECT * FROM board_runs WHERE task_id = ? ORDER BY id DESC').all(taskId) as RunRow[]).map(toRun);
  }

  /**
   * How many runs of a task ended in `status`: `transient` (the model provider failed it) or `interrupted` (a restart killed it).
   * Autopilot puts such a task back in To Do only while this is under a limit, so a task that keeps dying cannot loop.
   */
  countRunsEndedAs(taskId: string, status: 'transient' | 'interrupted' | 'blocked_by_env'): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM board_runs WHERE task_id = ? AND mode != 'planner' AND status = ?").get(taskId, status) as { n: number }).n;
  }

  /** Dollars spent by runs that started at or after `since`. */
  spentSince(since: number, trigger?: BoardRunRecord['trigger']): number {
    const row = (trigger
      ? this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM board_runs WHERE started_at >= ? AND trigger = ?').get(since, trigger)
      : this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM board_runs WHERE started_at >= ?').get(since)) as { s: number };
    // Without a trigger this is the whole day's spend, so it includes the runs nobody launched from the board
    return trigger ? row.s : row.s + this.externalSpentSince(since);
  }

  /** What runs the board did not launch spent since `since`. */
  externalSpentSince(since: number): number {
    return (this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM board_external_spend WHERE started_at >= ?').get(since) as { s: number }).s;
  }

  /** Records a run the board did not launch, so its cost counts toward today's budget. */
  addExternalSpend(run: { initiativeId: string; profile: string; source: 'ui' | 'unattended'; status: string; startedAt: number; finishedAt: number; tokens: number; costUsd: number }): void {
    this.db
      .prepare('INSERT INTO board_external_spend (initiative_id, profile, source, status, started_at, finished_at, tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(run.initiativeId.slice(0, 200), run.profile.slice(0, 100), run.source, run.status.slice(0, 100), run.startedAt, run.finishedAt, Math.round(run.tokens), run.costUsd);
    // Old rows go: only today's spend is ever read, and a month is more than enough for anyone looking back
    this.db.prepare('DELETE FROM board_external_spend WHERE started_at < ?').run(run.finishedAt - 31 * 24 * 60 * 60 * 1000);
  }

  /** Every run that started at or after `since`, oldest first (the planner's turns included: they cost money too). */
  runsSince(since: number): BoardRunRecord[] {
    return (this.db.prepare('SELECT * FROM board_runs WHERE started_at >= ? ORDER BY id').all(since) as RunRow[]).map(toRun);
  }

  /** Tasks whose last run ended at or after `since`, newest first. */
  tasksFinishedSince(since: number): TaskRecord[] {
    return (this.db.prepare('SELECT * FROM board_tasks WHERE finished_at >= ? ORDER BY finished_at DESC, id DESC').all(since) as TaskRow[]).map(toTask);
  }

  /** Runs the board did not launch (a person at the UI, a schedule, the entity's routines) that started at or after `since`. */
  externalRunsSince(since: number): Array<{ initiativeId: string; profile: string; source: string; status: string; startedAt: number; tokens: number; costUsd: number }> {
    return (
      this.db.prepare('SELECT initiative_id, profile, source, status, started_at, tokens, cost_usd FROM board_external_spend WHERE started_at >= ? ORDER BY id').all(since) as Array<{
        initiative_id: string;
        profile: string;
        source: string;
        status: string;
        started_at: number;
        tokens: number;
        cost_usd: number;
      }>
    ).map((r) => ({ initiativeId: r.initiative_id, profile: r.profile, source: r.source, status: r.status, startedAt: r.started_at, tokens: r.tokens, costUsd: r.cost_usd }));
  }

  /** Dollars the whole tree of a task has cost. */
  spentByTree(rootTaskId: string): number {
    return (this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM board_runs WHERE root_task_id = ?').get(rootTaskId) as { s: number }).s;
  }

  /** Runs that were open when the process stopped can never finish: close them so they are not shown as running. */
  abandonRuns(now: number, except: readonly number[] = []): number {
    const marks = except.map(() => '?').join(', ');
    return this.db
      .prepare(
        `UPDATE board_runs SET status = 'failed', finished_at = ?, detail = 'interrupted by a server restart'
         WHERE finished_at IS NULL${except.length ? ` AND id NOT IN (${marks})` : ''}`
      )
      .run(now, ...except).changes;
  }

  /** Closes the runs of tasks that are no longer running: whatever was running them is gone. */
  abandonRunsOfIdleTasks(now: number): number {
    return this.db
      .prepare(
        `UPDATE board_runs SET status = 'failed', finished_at = ?, detail = 'interrupted by a server restart'
         WHERE finished_at IS NULL AND task_id NOT IN (SELECT id FROM board_tasks WHERE status = 'running')`
      )
      .run(now).changes;
  }

  // ---- goals ----

  insertGoal(goal: NewGoalRecord, now: number): GoalRecord {
    this.db
      .prepare(
        `INSERT INTO board_goals (id, app, title, objective, success_criteria, status, budget_usd, auto_queue, max_rounds, priority, high_impact, target_directory, workspace_root, created_at, updated_at)
         VALUES (@id, @app, @title, @objective, @successCriteria, 'active', @budgetUsd, @autoQueue, @maxRounds, @priority, @highImpact, @targetDirectory, @workspaceRoot, @now, @now)`
      )
      .run({ ...goal, autoQueue: goal.autoQueue ? 1 : 0, highImpact: goal.highImpact ? 1 : 0, now });
    this.bump();
    return this.getGoal(goal.id)!;
  }

  getGoal(id: string): GoalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_goals WHERE id = ?').get(id) as GoalRow | undefined;
    return row && toGoal(row);
  }

  /** Newest first. */
  listGoals(app?: string): GoalRecord[] {
    const rows = (app === undefined
      ? this.db.prepare('SELECT * FROM board_goals ORDER BY created_at DESC, id DESC').all()
      : this.db.prepare('SELECT * FROM board_goals WHERE app = ? ORDER BY created_at DESC, id DESC').all(app)) as GoalRow[];
    return rows.map(toGoal);
  }

  updateGoal(id: string, patch: GoalPatch, now: number): GoalRecord | undefined {
    if (!this.getGoal(id)) return undefined;
    const columns: Record<keyof GoalPatch, string> = {
      title: 'title',
      objective: 'objective',
      successCriteria: 'success_criteria',
      status: 'status',
      statusNote: 'status_note',
      budgetUsd: 'budget_usd',
      autoQueue: 'auto_queue',
      maxRounds: 'max_rounds',
      rounds: 'rounds',
      priority: 'priority',
      highImpact: 'high_impact',
      targetDirectory: 'target_directory',
      workspaceRoot: 'workspace_root',
      progress: 'progress',
      planFailures: 'plan_failures',
      nextPlanAt: 'next_plan_at',
      lastPlannedAt: 'last_planned_at',
    };
    const sets: string[] = [];
    const values: Record<string, unknown> = { id, now };
    for (const [key, column] of Object.entries(columns) as Array<[keyof GoalPatch, string]>) {
      if (patch[key] === undefined) continue;
      sets.push(`${column} = @${key}`);
      const value = patch[key];
      values[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    this.db.prepare(`UPDATE board_goals SET ${[...sets, 'updated_at = @now'].join(', ')} WHERE id = @id`).run(values);
    this.bump();
    return this.getGoal(id);
  }

  /** Deletes a goal. What it still had waiting in To Do goes back to the Backlog (nobody is steering it any more), and its tasks no longer belong to it. */
  removeGoal(id: string, now: number): boolean {
    const removed = this.db.prepare('DELETE FROM board_goals WHERE id = ?').run(id).changes > 0;
    if (removed) {
      this.db.prepare("UPDATE board_tasks SET status = 'backlog', updated_at = ?, revision = ? WHERE goal_id = ? AND status = 'todo'").run(now, this.bump(), id);
      this.db.prepare('UPDATE board_tasks SET goal_id = NULL WHERE goal_id = ?').run(id);
      this.db.prepare('DELETE FROM board_runs WHERE root_task_id = ?').run(goalCostKey(id));
      this.bump();
    }
    return removed;
  }

  /** Every task made for a goal, oldest first. */
  goalTasks(goalId: string): TaskRecord[] {
    return (this.db.prepare('SELECT * FROM board_tasks WHERE goal_id = ? ORDER BY created_at, id').all(goalId) as TaskRow[]).map(toTask);
  }

  goalCounts(goalId: string): GoalCounts {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM board_tasks WHERE goal_id = ? GROUP BY status').all(goalId) as Array<{ status: TaskStatus; n: number }>;
    const counts: GoalCounts = { open: 0, done: 0, failed: 0 };
    for (const { status, n } of rows) {
      if (status === 'done') counts.done += n;
      else if (status === 'failed') counts.failed += n;
      else counts.open += n;
    }
    return counts;
  }

  /** How many tasks each profile has, over the whole board. */
  taskCountsByApp(): Record<string, number> {
    const rows = this.db.prepare('SELECT app, COUNT(*) AS n FROM board_tasks GROUP BY app').all() as Array<{ app: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.app, r.n]));
  }

  /** Ids of the tasks that are running, oldest start first (`running()` without building every task). */
  runningIds(): string[] {
    return (this.db.prepare("SELECT id FROM board_tasks WHERE status = 'running' ORDER BY started_at").all() as Array<{ id: string }>).map((r) => r.id);
  }

  /** A task of the goal with this fingerprint, in any state: the same work is not asked for twice. */
  findGoalDuplicate(goalId: string, fingerprint: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_tasks WHERE goal_id = ? AND fingerprint = ? ORDER BY created_at LIMIT 1').get(goalId, fingerprint) as TaskRow | undefined;
    return row && toTask(row);
  }

  /** Dollars a goal has cost: its planner's turns and every run of every task made for it. */
  goalSpentUsd(goalId: string): number {
    return (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS s FROM board_runs
           WHERE root_task_id = @key OR task_id IN (SELECT id FROM board_tasks WHERE goal_id = @goal)`
        )
        .get({ key: goalCostKey(goalId), goal: goalId }) as { s: number }
    ).s;
  }

  /** Active goals that may be planned now, the one that has waited longest first. */
  activeGoals(now: number): GoalRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM board_goals WHERE status = 'active' AND (next_plan_at IS NULL OR next_plan_at <= ?) ORDER BY COALESCE(last_planned_at, 0), created_at, id")
      .all(now) as GoalRow[];
    return rows.map(toGoal);
  }

  // ---- settings ----

  settings(): BoardSettings {
    const defaults = boardDefaults();
    const rows = this.db.prepare('SELECT key, value FROM board_settings').all() as Array<{ key: string; value: string }>;
    const stored: Record<string, unknown> = {};
    for (const { key, value } of rows) {
      try {
        stored[key] = JSON.parse(value);
      } catch {
        // an unreadable value falls back to its default
      }
    }
    const settings = { ...defaults } as Record<string, unknown>;
    for (const key of Object.keys(defaults)) {
      if (typeof stored[key] === typeof settings[key]) settings[key] = stored[key];
    }
    return settings as unknown as BoardSettings;
  }

  saveSettings(patch: Partial<BoardSettings>): BoardSettings {
    const put = this.db.prepare('INSERT INTO board_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
    for (const [key, value] of Object.entries(patch)) {
      if (key in DEFAULT_BOARD_SETTINGS && value !== undefined) put.run(key, JSON.stringify(value));
    }
    this.bump();
    return this.settings();
  }

  /** Puts every limit back to its default. The Autopilot switch and the budget adjustments are left as they are. */
  resetSettings(): BoardSettings {
    const drop = this.db.prepare('DELETE FROM board_settings WHERE key = ?');
    for (const key of Object.keys(DEFAULT_BOARD_SETTINGS)) {
      if (key !== 'autopilotEnabled') drop.run(key);
    }
    this.bump();
    return this.settings();
  }

  // ---- today's budget ----
  // What a person can do about a budget that is used up, without changing the limit itself: add to it for the rest of the day, or
  // start counting today's spending again. Neither touches the runs, which keep their cost for the history. Kept in the settings
  // table under their own keys, which `settings()` does not read, so they are not limits a client can write through `saveSettings`.

  private adjustment(key: 'budgetExtraUsd' | 'budgetExtraDay' | 'spendResetAt'): number {
    const row = this.db.prepare('SELECT value FROM board_settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return 0;
    try {
      const value = JSON.parse(row.value);
      return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  private putAdjustment(key: 'budgetExtraUsd' | 'budgetExtraDay' | 'spendResetAt', value: number): void {
    this.db.prepare('INSERT INTO board_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  /** Dollars a person added to the daily budget for today only. */
  budgetExtraToday(now: number): number {
    return this.adjustment('budgetExtraDay') === startOfLocalDay(now) ? this.adjustment('budgetExtraUsd') : 0;
  }

  /** The daily limit as it stands today: the setting, plus anything added for today. */
  dailyLimit(now: number): number {
    return this.settings().dailyBudgetUsd + this.budgetExtraToday(now);
  }

  /** What the board has spent today, counted from the start of the day or from the last reset, whichever is later. */
  spentToday(now: number): number {
    return this.spentSince(Math.max(startOfLocalDay(now), this.adjustment('spendResetAt')));
  }

  /** Adds to today's budget (it is back to the setting tomorrow). Returns the extra dollars added so far today. */
  extendBudget(amountUsd: number, now: number): number {
    const extra = this.budgetExtraToday(now) + amountUsd;
    this.putAdjustment('budgetExtraDay', startOfLocalDay(now));
    this.putAdjustment('budgetExtraUsd', extra);
    this.bump();
    return extra;
  }

  /** Starts counting today's spending from nothing, and drops what was added to today's budget. */
  resetSpending(now: number): void {
    this.putAdjustment('spendResetAt', now);
    this.putAdjustment('budgetExtraUsd', 0);
    this.bump();
  }
}

/** Midnight at the start of the local day `ms` falls in. */
export const startOfLocalDay = (ms: number): number => {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
};

/**
 * The store the server uses, from `PIPELINE_BOARD_DB` (a file path; default `db/board.db`). `off`, `0`, `false` or `no`
 * turns the server-side board off.
 */
export function boardStoreFromEnv(env: NodeJS.ProcessEnv = process.env): BoardStore | undefined {
  const setting = env.PIPELINE_BOARD_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  return new BoardStore(setting || `${DB_DIR}/board.db`);
}
