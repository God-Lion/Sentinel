/**
 * Master Execution Engine persistence over the existing board database (`board.db`):
 * projects/milestones (P1), dependency DAG edges with cycle prevention (P2), scheduling decision log and
 * saved plan state (P3/P4/P6), and measured run-duration samples for estimate calibration (P8).
 *
 * No new database is introduced; every table lives beside the board's tasks, goals and runs.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ServiceError } from '../server/initiative_service.js';
import { cycleFromNewEdge, topologicalOrder, type DependencyEdge } from './dependency_graph.js';
import type {
  DependencyKind,
  MilestoneStatus,
  ProjectStatus,
  SchedulingDecisionRecord,
  ScheduleBucket,
  TopologicalOrderResult,
} from './planning_types.js';

export interface ProjectRecord {
  id: string;
  app: string;
  goalId: string | null;
  title: string;
  objective: string;
  status: ProjectStatus;
  priority: number;
  dueAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewProjectRecord {
  id?: string;
  app: string;
  goalId?: string | null;
  title: string;
  objective: string;
  status?: 'active' | 'paused';
  priority: number;
  dueAt?: number | null;
}

export type ProjectPatch = Partial<Omit<ProjectRecord, 'id' | 'app' | 'createdAt' | 'updatedAt'>>;

export interface MilestoneRecord {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: MilestoneStatus;
  dueAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewMilestoneRecord {
  id?: string;
  projectId: string;
  title: string;
  description?: string;
  status?: 'pending' | 'active';
  dueAt?: number | null;
}

export type MilestonePatch = Partial<Omit<MilestoneRecord, 'id' | 'projectId' | 'createdAt' | 'updatedAt'>>;

export interface DependencyRecord {
  taskId: string;
  dependsOnTaskId: string;
  kind: DependencyKind;
  createdAt: number;
}

export interface UnmetDependency {
  dependsOnTaskId: string;
  status: string | null;
  title: string | null;
}

export interface DecisionInput {
  at: number;
  taskId: string | null;
  kind: string;
  queue?: ScheduleBucket | string | null;
  score?: number | null;
  reason: string;
  detail?: Record<string, unknown> | null;
}

export interface SavedSchedulePlan {
  savedAt: number;
  reason: string;
  revision: number;
  resourceScore: number;
  entries: Record<string, { bucket: ScheduleBucket; score: number; bucketReason: string }>;
}

export interface DurationSample {
  app: string;
  estimateMinutes: number;
  actualMinutes: number;
}

interface ProjectRow {
  id: string;
  app: string;
  goal_id: string | null;
  title: string;
  objective: string;
  status: ProjectStatus;
  priority: number;
  due_at: number | null;
  created_at: number;
  updated_at: number;
}

interface MilestoneRow {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: MilestoneStatus;
  due_at: number | null;
  created_at: number;
  updated_at: number;
}

interface DependencyRow {
  task_id: string;
  depends_on_task_id: string;
  kind: DependencyKind;
  created_at: number;
}

interface DecisionRow {
  id: number;
  at: number;
  task_id: string | null;
  kind: string;
  queue: string | null;
  score: number | null;
  reason: string;
  detail: string | null;
}

const newId = (prefix: string): string => `${prefix}-${Date.now().toString(36).toUpperCase()}${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`;

const toProject = (r: ProjectRow): ProjectRecord => ({
  id: r.id,
  app: r.app,
  goalId: r.goal_id,
  title: r.title,
  objective: r.objective,
  status: r.status,
  priority: r.priority,
  dueAt: r.due_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toMilestone = (r: MilestoneRow): MilestoneRecord => ({
  id: r.id,
  projectId: r.project_id,
  title: r.title,
  description: r.description,
  status: r.status,
  dueAt: r.due_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toDependency = (r: DependencyRow): DependencyRecord => ({
  taskId: r.task_id,
  dependsOnTaskId: r.depends_on_task_id,
  kind: r.kind,
  createdAt: r.created_at,
});

const parseDetail = (text: string | null): Record<string, unknown> | null => {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const toDecision = (r: DecisionRow): SchedulingDecisionRecord => ({
  id: r.id,
  at: new Date(r.at).toISOString(),
  taskId: r.task_id,
  kind: r.kind,
  queue: (r.queue as ScheduleBucket | null) ?? null,
  score: r.score,
  reason: r.reason,
  detail: parseDetail(r.detail),
});

const PROJECT_COLUMNS: ReadonlyArray<[keyof ProjectPatch, string]> = [
  ['goalId', 'goal_id'],
  ['title', 'title'],
  ['objective', 'objective'],
  ['status', 'status'],
  ['priority', 'priority'],
  ['dueAt', 'due_at'],
];

const MILESTONE_COLUMNS: ReadonlyArray<[keyof MilestonePatch, string]> = [
  ['title', 'title'],
  ['description', 'description'],
  ['status', 'status'],
  ['dueAt', 'due_at'],
];

export class BoardPlanningStore {
  constructor(
    private readonly db: Database.Database,
    private readonly bump: () => number
  ) {}

  // ---- P1: projects ----

  insertProject(input: NewProjectRecord, now: number): ProjectRecord {
    const id = input.id ?? newId('PROJ');
    this.db
      .prepare(
        `INSERT INTO board_projects (id, app, goal_id, title, objective, status, priority, due_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.app, input.goalId ?? null, input.title, input.objective, input.status ?? 'active', input.priority, input.dueAt ?? null, now, now);
    this.bump();
    return this.getProject(id)!;
  }

  getProject(id: string): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row && toProject(row);
  }

  listProjects(app?: string): ProjectRecord[] {
    const rows = (app === undefined
      ? this.db.prepare('SELECT * FROM board_projects ORDER BY created_at DESC, id DESC').all()
      : this.db.prepare('SELECT * FROM board_projects WHERE app = ? ORDER BY created_at DESC, id DESC').all(app)) as ProjectRow[];
    return rows.map(toProject);
  }

  updateProject(id: string, patch: ProjectPatch, now: number): ProjectRecord | undefined {
    if (!this.getProject(id)) return undefined;
    const sets: string[] = [];
    const values: Record<string, unknown> = { id, now };
    for (const [key, column] of PROJECT_COLUMNS) {
      if (patch[key] === undefined) continue;
      sets.push(`${column} = @${key}`);
      values[key] = patch[key];
    }
    this.db.prepare(`UPDATE board_projects SET ${[...sets, 'updated_at = @now'].join(', ')} WHERE id = @id`).run(values);
    this.bump();
    return this.getProject(id);
  }

  deleteProject(id: string, now: number): boolean {
    const removed = this.db.transaction(() => {
      const existing = this.getProject(id);
      if (!existing) return false;
      this.db.prepare('UPDATE board_tasks SET project_id = NULL, milestone_id = NULL, updated_at = ?, revision = revision + 1 WHERE project_id = ?').run(now, id);
      this.db.prepare('DELETE FROM board_milestones WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM board_projects WHERE id = ?').run(id);
      return true;
    })();
    if (removed) this.bump();
    return removed;
  }

  // ---- P1: milestones ----

  insertMilestone(input: NewMilestoneRecord, now: number): MilestoneRecord {
    if (!this.getProject(input.projectId)) throw new ServiceError(404, `Unknown project '${input.projectId}'`);
    const id = input.id ?? newId('MS');
    this.db
      .prepare(
        `INSERT INTO board_milestones (id, project_id, title, description, status, due_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.projectId, input.title, input.description ?? '', input.status ?? 'pending', input.dueAt ?? null, now, now);
    this.bump();
    return this.getMilestone(id)!;
  }

  getMilestone(id: string): MilestoneRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_milestones WHERE id = ?').get(id) as MilestoneRow | undefined;
    return row && toMilestone(row);
  }

  listMilestones(projectId?: string): MilestoneRecord[] {
    const rows = (projectId === undefined
      ? this.db.prepare('SELECT * FROM board_milestones ORDER BY due_at IS NULL, due_at ASC, created_at ASC, id ASC').all()
      : this.db.prepare('SELECT * FROM board_milestones WHERE project_id = ? ORDER BY due_at IS NULL, due_at ASC, created_at ASC, id ASC').all(projectId)) as MilestoneRow[];
    return rows.map(toMilestone);
  }

  updateMilestone(id: string, patch: MilestonePatch, now: number): MilestoneRecord | undefined {
    if (!this.getMilestone(id)) return undefined;
    const sets: string[] = [];
    const values: Record<string, unknown> = { id, now };
    for (const [key, column] of MILESTONE_COLUMNS) {
      if (patch[key] === undefined) continue;
      sets.push(`${column} = @${key}`);
      values[key] = patch[key];
    }
    this.db.prepare(`UPDATE board_milestones SET ${[...sets, 'updated_at = @now'].join(', ')} WHERE id = @id`).run(values);
    this.bump();
    return this.getMilestone(id);
  }

  deleteMilestone(id: string, now: number): boolean {
    const removed = this.db.transaction(() => {
      if (!this.getMilestone(id)) return false;
      this.db.prepare('UPDATE board_tasks SET milestone_id = NULL, updated_at = ?, revision = revision + 1 WHERE milestone_id = ?').run(now, id);
      this.db.prepare('DELETE FROM board_milestones WHERE id = ?').run(id);
      return true;
    })();
    if (removed) this.bump();
    return removed;
  }

  // ---- P2: dependency DAG ----

  listDependencies(): DependencyRecord[] {
    return (this.db.prepare('SELECT task_id, depends_on_task_id, kind, created_at FROM board_task_dependencies ORDER BY task_id, depends_on_task_id').all() as DependencyRow[]).map(toDependency);
  }

  dependenciesOf(taskId: string): DependencyRecord[] {
    return (this.db.prepare('SELECT task_id, depends_on_task_id, kind, created_at FROM board_task_dependencies WHERE task_id = ? ORDER BY depends_on_task_id').all(taskId) as DependencyRow[]).map(toDependency);
  }

  dependentsOf(taskId: string): DependencyRecord[] {
    return (this.db.prepare('SELECT task_id, depends_on_task_id, kind, created_at FROM board_task_dependencies WHERE depends_on_task_id = ? ORDER BY task_id').all(taskId) as DependencyRow[]).map(toDependency);
  }

  /** Prerequisites of `taskId` that are not `done` (missing tasks count as unmet). */
  unmetDependencies(taskId: string): UnmetDependency[] {
    const rows = this.db
      .prepare(
        `SELECT d.depends_on_task_id AS depends_on_task_id, t.status AS status, t.title AS title
         FROM board_task_dependencies d
         LEFT JOIN board_tasks t ON t.id = d.depends_on_task_id
         WHERE d.task_id = ? AND (t.id IS NULL OR t.status != 'done')
         ORDER BY d.depends_on_task_id`
      )
      .all(taskId) as Array<{ depends_on_task_id: string; status: string | null; title: string | null }>;
    return rows.map((r) => ({ dependsOnTaskId: r.depends_on_task_id, status: r.status, title: r.title }));
  }

  /**
   * Adds `taskId` depends on `dependsOnTaskId` atomically. Rejects unknown tasks, self-dependencies and any edge
   * that would close a cycle (details.cycle lists the cycle). Adding an existing edge is idempotent.
   */
  addDependency(taskId: string, dependsOnTaskId: string, now: number, kind: DependencyKind = 'finish_to_start'): DependencyRecord {
    const result = this.db.transaction(() => {
      const existsTask = this.db.prepare('SELECT id FROM board_tasks WHERE id = ?').get(taskId);
      const existsPrereq = this.db.prepare('SELECT id FROM board_tasks WHERE id = ?').get(dependsOnTaskId);
      if (!existsTask) throw new ServiceError(404, `Unknown task '${taskId}'`);
      if (!existsPrereq) throw new ServiceError(404, `Unknown prerequisite task '${dependsOnTaskId}'`);
      if (taskId === dependsOnTaskId) {
        throw new ServiceError(400, 'A task cannot depend on itself', { details: { cycle: [taskId, taskId] } });
      }
      const edges = this.listDependencies();
      if (edges.some((e) => e.taskId === taskId && e.dependsOnTaskId === dependsOnTaskId)) {
        return { created: false, record: edges.find((e) => e.taskId === taskId && e.dependsOnTaskId === dependsOnTaskId)! };
      }
      const cycle = cycleFromNewEdge(edges, taskId, dependsOnTaskId);
      if (cycle) {
        throw new ServiceError(409, `Dependency would create a cycle: ${cycle.join(' -> ')}`, { details: { cycle } });
      }
      this.db
        .prepare('INSERT INTO board_task_dependencies (task_id, depends_on_task_id, kind, created_at) VALUES (?, ?, ?, ?)')
        .run(taskId, dependsOnTaskId, kind, now);
      return { created: true, record: { taskId, dependsOnTaskId, kind, createdAt: now } };
    }).immediate();
    if (result.created) this.bump();
    return result.record;
  }

  removeDependency(taskId: string, dependsOnTaskId: string): boolean {
    const removed = this.db.prepare('DELETE FROM board_task_dependencies WHERE task_id = ? AND depends_on_task_id = ?').run(taskId, dependsOnTaskId).changes > 0;
    if (removed) this.bump();
    return removed;
  }

  /** Removes every dependency edge touching `taskId` (used when a task is deleted). */
  removeDependenciesForTask(taskId: string): number {
    const removed = this.db.prepare('DELETE FROM board_task_dependencies WHERE task_id = ? OR depends_on_task_id = ?').run(taskId, taskId).changes;
    return removed;
  }

  topologicalOrder(taskIds?: readonly string[]): TopologicalOrderResult {
    const ids = taskIds ?? (this.db.prepare('SELECT id FROM board_tasks ORDER BY created_at ASC, id ASC').all() as Array<{ id: string }>).map((r) => r.id);
    const edges: DependencyEdge[] = this.listDependencies();
    return topologicalOrder(ids, edges);
  }

  // ---- P3/P4/P6: scheduling decisions and saved plan state ----

  recordDecisions(decisions: readonly DecisionInput[]): SchedulingDecisionRecord[] {
    if (decisions.length === 0) return [];
    const insert = this.db.prepare('INSERT INTO board_scheduling_decisions (at, task_id, kind, queue, score, reason, detail) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const recorded: SchedulingDecisionRecord[] = [];
    this.db.transaction(() => {
      for (const decision of decisions) {
        const result = insert.run(
          decision.at,
          decision.taskId,
          decision.kind,
          decision.queue ?? null,
          decision.score ?? null,
          decision.reason.slice(0, 1000),
          decision.detail ? JSON.stringify(decision.detail).slice(0, 8000) : null
        );
        recorded.push({
          id: Number(result.lastInsertRowid),
          at: new Date(decision.at).toISOString(),
          taskId: decision.taskId,
          kind: decision.kind,
          queue: (decision.queue as ScheduleBucket | null) ?? null,
          score: decision.score ?? null,
          reason: decision.reason,
          detail: decision.detail ?? null,
        });
      }
      const count = (this.db.prepare('SELECT COUNT(*) AS n FROM board_scheduling_decisions').get() as { n: number }).n;
      if (count > 5000) {
        this.db.prepare('DELETE FROM board_scheduling_decisions WHERE id NOT IN (SELECT id FROM board_scheduling_decisions ORDER BY id DESC LIMIT 5000)').run();
      }
    })();
    return recorded;
  }

  recentDecisions(limit = 100, taskId?: string): SchedulingDecisionRecord[] {
    const capped = Math.min(Math.max(Math.floor(limit) || 100, 1), 1000);
    const rows = (taskId === undefined
      ? this.db.prepare('SELECT * FROM board_scheduling_decisions ORDER BY id DESC LIMIT ?').all(capped)
      : this.db.prepare('SELECT * FROM board_scheduling_decisions WHERE task_id = ? ORDER BY id DESC LIMIT ?').all(taskId, capped)) as DecisionRow[];
    return rows.map(toDecision).reverse();
  }

  getState(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM board_schedule_state WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setState(key: string, value: string, now: number): void {
    this.db
      .prepare('INSERT INTO board_schedule_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, value.slice(0, 500_000), now);
  }

  // ---- P8: measured duration samples (actual run durations vs recorded estimates) ----

  durationSamples(): DurationSample[] {
    const rows = this.db
      .prepare(
        `SELECT t.app AS app, t.estimated_minutes AS estimate_minutes, r.started_at AS started_at, r.finished_at AS finished_at
         FROM board_runs r
         JOIN board_tasks t ON t.id = r.task_id
         WHERE r.finished_at IS NOT NULL
           AND r.started_at IS NOT NULL
           AND r.finished_at >= r.started_at
           AND r.mode != 'planner'
           AND t.estimated_minutes IS NOT NULL
           AND t.estimated_minutes > 0`
      )
      .all() as Array<{ app: string; estimate_minutes: number; started_at: number; finished_at: number }>;
    return rows.map((r) => ({
      app: r.app,
      estimateMinutes: r.estimate_minutes,
      actualMinutes: (r.finished_at - r.started_at) / 60_000,
    }));
  }
}
