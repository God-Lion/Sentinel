/** How a database row becomes a record: the shape of each table as SQLite returns it, and the mapping to the records of `store_types.ts`. */
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { Assignee, EnvProbe, TaskOrigin, TaskResult, TaskStatus, GoalStatus } from './types.js';
import type { BoardRunRecord, GoalRecord, TaskPatch, TaskRecord } from './store_types.js';

export interface TaskRow {
  id: string;
  app: string;
  title: string;
  description: string;
  status: TaskStatus;
  assignee: string | null;
  priority: number;
  high_impact: number;
  autonomous: number;
  target_directory: string;
  workspace_root: string | null;
  budget_usd: number;
  verification_commands: string | null;
  require_changes: number;
  read_only?: number;
  reference_artifact_ids: string | null;
  env_probes: string | null;
  origin: TaskOrigin;
  created_by: string;
  parent_task_id: string | null;
  root_task_id: string;
  depth: number;
  source_artifact_ids: string;
  fingerprint: string | null;
  created_by_run_id: number | null;
  goal_id: string | null;
  project_id: string | null;
  milestone_id: string | null;
  deadline_at: number | null;
  estimated_minutes: number | null;
  acceptance_criteria: string | null;
  risk_reduction: number;
  note: string | null;
  result: string | null;
  artifact_ids: string;
  tokens_spent: number;
  cost_usd: number;
  claimed_by: string | null;
  started_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
  revision: number;
}

export interface GoalRow {
  id: string;
  app: string;
  title: string;
  objective: string;
  success_criteria: string;
  status: GoalStatus;
  status_note: string | null;
  budget_usd: number;
  auto_queue: number;
  max_rounds: number;
  rounds: number;
  priority: number;
  high_impact: number;
  target_directory: string;
  workspace_root: string | null;
  progress: string | null;
  plan_failures: number;
  next_plan_at: number | null;
  last_planned_at: number | null;
  created_at: number;
  updated_at: number;
}

export const toGoal = (r: GoalRow): GoalRecord => ({
  id: r.id,
  app: r.app,
  title: r.title,
  objective: r.objective,
  successCriteria: r.success_criteria,
  status: r.status,
  statusNote: r.status_note,
  budgetUsd: r.budget_usd,
  autoQueue: r.auto_queue === 1,
  maxRounds: r.max_rounds,
  rounds: r.rounds,
  priority: r.priority,
  highImpact: r.high_impact === 1,
  targetDirectory: r.target_directory,
  workspaceRoot: r.workspace_root,
  progress: r.progress,
  planFailures: r.plan_failures,
  nextPlanAt: r.next_plan_at,
  lastPlannedAt: r.last_planned_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface RunRow {
  id: number;
  task_id: string;
  root_task_id: string;
  initiative_id: string | null;
  mode: BoardRunRecord['mode'];
  trigger: BoardRunRecord['trigger'];
  started_at: number;
  finished_at: number | null;
  status: string;
  tokens: number;
  cost_usd: number;
  detail: string | null;
}

export const json = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));

export const toTask = (r: TaskRow): TaskRecord => ({
  id: r.id,
  app: r.app,
  title: r.title,
  description: r.description,
  status: r.status,
  assignee: json<Assignee>(r.assignee),
  priority: r.priority,
  highImpact: r.high_impact === 1,
  autonomous: r.autonomous === 1,
  targetDirectory: r.target_directory,
  workspaceRoot: r.workspace_root,
  budgetUsd: r.budget_usd,
  verificationCommands: json<string[]>(r.verification_commands),
  requireChanges: r.require_changes === 1,
  readOnly: r.read_only === 1,
  referenceArtifactIds: json<string[]>(r.reference_artifact_ids),
  envProbes: json<EnvProbe[]>(r.env_probes ?? null),
  origin: r.origin,
  createdBy: r.created_by,
  parentTaskId: r.parent_task_id,
  rootTaskId: r.root_task_id,
  depth: r.depth,
  sourceArtifactIds: JSON.parse(r.source_artifact_ids) as string[],
  fingerprint: r.fingerprint,
  createdByRunId: r.created_by_run_id,
  goalId: r.goal_id,
  projectId: r.project_id ?? null,
  milestoneId: r.milestone_id ?? null,
  deadlineAt: r.deadline_at ?? null,
  estimatedMinutes: r.estimated_minutes ?? null,
  acceptanceCriteria: r.acceptance_criteria ?? null,
  riskReduction: r.risk_reduction ?? 0,
  note: r.note,
  result: json<TaskResult>(r.result),
  artifactIds: JSON.parse(r.artifact_ids) as string[],
  tokensSpent: r.tokens_spent,
  costUsd: r.cost_usd,
  claimedBy: r.claimed_by,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  revision: r.revision,
});

export const toRun = (r: RunRow): BoardRunRecord => ({
  id: r.id,
  taskId: r.task_id,
  rootTaskId: r.root_task_id,
  initiativeId: r.initiative_id,
  mode: r.mode,
  trigger: r.trigger,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  status: r.status,
  tokens: r.tokens,
  costUsd: r.cost_usd,
  detail: r.detail,
});

const PATCH_COLUMNS: ReadonlyArray<[keyof TaskPatch, string, (v: unknown) => unknown]> = [
  ['title', 'title', (v) => v],
  ['description', 'description', (v) => v],
  ['status', 'status', (v) => v],
  ['assignee', 'assignee', (v) => (v ? JSON.stringify(v) : null)],
  ['priority', 'priority', (v) => v],
  ['highImpact', 'high_impact', (v) => (v ? 1 : 0)],
  ['autonomous', 'autonomous', (v) => (v ? 1 : 0)],
  ['targetDirectory', 'target_directory', (v) => v],
  ['workspaceRoot', 'workspace_root', (v) => v],
  ['budgetUsd', 'budget_usd', (v) => v],
  ['requireChanges', 'require_changes', (v) => (v ? 1 : 0)],
  ['readOnly', 'read_only', (v) => (v ? 1 : 0)],
  ['referenceArtifactIds', 'reference_artifact_ids', (v) => (v ? JSON.stringify(v) : null)],
  ['envProbes', 'env_probes', (v) => (v ? JSON.stringify(v) : null)],
  ['projectId', 'project_id', (v) => (v ?? null)],
  ['milestoneId', 'milestone_id', (v) => (v ?? null)],
  ['deadlineAt', 'deadline_at', (v) => (v ?? null)],
  ['estimatedMinutes', 'estimated_minutes', (v) => (v ?? null)],
  ['acceptanceCriteria', 'acceptance_criteria', (v) => (v ?? null)],
  ['riskReduction', 'risk_reduction', (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0)],
  ['note', 'note', (v) => v],
  ['result', 'result', (v) => (v ? JSON.stringify(v) : null)],
  ['artifactIds', 'artifact_ids', (v) => JSON.stringify(v)],
  ['startedAt', 'started_at', (v) => v],
  ['finishedAt', 'finished_at', (v) => v],
];

/** Builds SQL SET clauses and bound values for a `TaskPatch` so `BoardStore.update` stays flat. */
export function buildTaskPatchSql(patch: TaskPatch, now: number, revision: number): { sets: string[]; values: Record<string, unknown> } {
  const sets: string[] = [];
  const values: Record<string, unknown> = { now, revision };
  for (const [field, column, encode] of PATCH_COLUMNS) {
    if (patch[field] !== undefined) {
      const key = String(field);
      sets.push(`${column} = @${key}`);
      values[key] = encode(patch[field]);
    }
  }
  if (patch.status !== undefined && patch.status !== 'running') sets.push('claimed_by = NULL');
  sets.push('updated_at = @now', 'revision = @revision');
  return { sets, values };
}

const DETAIL_CHARS = 500;
/** Error text goes into history and the API, so it is cleaned like any log line. */
export const cleanDetail = (text: string | null | undefined): string | null =>
  text ? String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim().slice(0, DETAIL_CHARS) : null;

