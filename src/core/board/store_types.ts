/** The records the board store keeps and hands out, and the shapes of the changes made to them. */
import type { Assignee, EnvProbe, GoalStatus, TaskOrigin, TaskResult, TaskStatus } from './types.js';

/** A task as stored: times are epoch milliseconds. The API turns them into the ISO strings of `BoardTask`. */
export interface TaskRecord {
  id: string;
  app: string;
  title: string;
  description: string;
  status: TaskStatus;
  assignee: Assignee | null;
  priority: number;
  highImpact: boolean;
  autonomous: boolean;
  targetDirectory: string;
  workspaceRoot: string | null;
  budgetUsd: number;
  verificationCommands: string[] | null;
  requireChanges: boolean;
  /** A person explicitly waived the change requirement for this task. */
  readOnly?: boolean;
  referenceArtifactIds: string[] | null;
  envProbes?: EnvProbe[] | null;
  origin: TaskOrigin;
  createdBy: string;
  parentTaskId: string | null;
  rootTaskId: string;
  depth: number;
  sourceArtifactIds: string[];
  fingerprint: string | null;
  createdByRunId: number | null;
  /** The goal the task works toward. */
  goalId: string | null;
  /** Master Execution Engine: project and milestone hierarchy. */
  projectId: string | null;
  milestoneId: string | null;
  /** Deadline as epoch ms; the effective deadline may inherit from milestone/project when this is null. */
  deadlineAt: number | null;
  /** Recorded estimate in minutes. An estimate, never a measurement. */
  estimatedMinutes: number | null;
  /** How completion is verified beyond runnable verification commands. */
  acceptanceCriteria: string | null;
  /** Recorded risk-reduction value (0-100) for the priority engine's 5% factor. */
  riskReduction: number;
  note: string | null;
  result: TaskResult | null;
  artifactIds: string[];
  tokensSpent: number;
  costUsd: number;
  claimedBy: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

export type NewTaskRecord = Omit<TaskRecord, 'note' | 'result' | 'claimedBy' | 'startedAt' | 'finishedAt' | 'createdAt' | 'updatedAt' | 'revision' | 'tokensSpent' | 'costUsd' | 'artifactIds' | 'goalId' | 'projectId' | 'milestoneId' | 'deadlineAt' | 'estimatedMinutes' | 'acceptanceCriteria' | 'riskReduction'> &
  Partial<
    Pick<
      TaskRecord,
      | 'note'
      | 'result'
      | 'startedAt'
      | 'finishedAt'
      | 'artifactIds'
      | 'tokensSpent'
      | 'costUsd'
      | 'goalId'
      | 'projectId'
      | 'milestoneId'
      | 'deadlineAt'
      | 'estimatedMinutes'
      | 'acceptanceCriteria'
      | 'riskReduction'
    >
  >;

/** A goal as stored: times are epoch milliseconds. The API turns it into `BoardGoal`. */
export interface GoalRecord {
  id: string;
  app: string;
  title: string;
  objective: string;
  successCriteria: string;
  status: GoalStatus;
  statusNote: string | null;
  budgetUsd: number;
  autoQueue: boolean;
  maxRounds: number;
  rounds: number;
  priority: number;
  highImpact: boolean;
  targetDirectory: string;
  workspaceRoot: string | null;
  progress: string | null;
  /** Planning turns in a row that failed (the planner or the provider), and when it may be tried again. */
  planFailures: number;
  nextPlanAt: number | null;
  lastPlannedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type NewGoalRecord = Omit<GoalRecord, 'status' | 'statusNote' | 'rounds' | 'progress' | 'planFailures' | 'nextPlanAt' | 'lastPlannedAt' | 'createdAt' | 'updatedAt'>;

/** The fields `updateGoal` may change. */
export type GoalPatch = Partial<Omit<GoalRecord, 'id' | 'app' | 'createdAt' | 'updatedAt'>>;

/** What a goal's tasks add up to, for the card. */
export interface GoalCounts {
  open: number;
  done: number;
  failed: number;
}

/** The fields `update` may change. */
export type TaskPatch = Partial<
  Pick<
    TaskRecord,
    | 'title'
    | 'description'
    | 'status'
    | 'assignee'
    | 'priority'
    | 'highImpact'
    | 'autonomous'
    | 'targetDirectory'
    | 'workspaceRoot'
    | 'budgetUsd'
    | 'requireChanges'
    | 'readOnly'
    | 'referenceArtifactIds'
    | 'envProbes'
    | 'projectId'
    | 'milestoneId'
    | 'deadlineAt'
    | 'estimatedMinutes'
    | 'acceptanceCriteria'
    | 'riskReduction'
    | 'note'
    | 'result'
    | 'artifactIds'
    | 'startedAt'
    | 'finishedAt'
  >
>;

/** One run of a task, kept so spend can be added up per day and per tree of tasks. */
export interface BoardRunRecord {
  id: number;
  taskId: string;
  rootTaskId: string;
  initiativeId: string | null;
  /** `team` and `agent` run the task; `planner` is the agent that derives follow-up tasks from a finished one. */
  mode: 'team' | 'agent' | 'planner';
  trigger: 'human' | 'autopilot';
  startedAt: number;
  finishedAt: number | null;
  status: string;
  tokens: number;
  costUsd: number;
  detail: string | null;
}

