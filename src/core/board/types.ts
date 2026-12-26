/**
 * What a board task is, shared by the server (which keeps the board) and the UI (which shows it). Type-only: nothing
 * here may import code that needs Node, because the browser bundle imports this file too.
 */
import type { ExecutionResult } from '../app/schemas.js';

/**
 * Where a task stands. `backlog` is an idea nobody has assigned; `todo` is assigned and ready to be picked up;
 * `awaiting_approval` is parked at the human approval gate; `blocked_by_env` is parked waiting for a local dependency;
 * `needs_human_elevation` is parked because policy/Zero-Trust requires human sign-off or a protected-path change;
 * `archived` is a backlog idea put away (never deleted) that a person can restore.
 */
export type TaskStatus = 'backlog' | 'todo' | 'running' | 'waiting_io' | 'awaiting_approval' | 'blocked_by_env' | 'needs_human_elevation' | 'done' | 'failed' | 'archived';

export const TASK_STATUSES: readonly TaskStatus[] = ['backlog', 'todo', 'running', 'waiting_io', 'awaiting_approval', 'blocked_by_env', 'needs_human_elevation', 'done', 'failed', 'archived'];

/** Pre-flight environment health probe attached to a task. */
export type EnvProbe =
  | { kind: 'tcp'; host: string; port: number; label?: string; timeoutMs?: number }
  | { kind: 'http'; url: string; expectedStatus?: number; label?: string; timeoutMs?: number }
  | { kind: 'command'; command: string; args?: string[]; label?: string; timeoutMs?: number };

/** Who works on a task: the whole team's pipeline, or one agent on its own. */
export type Assignee = { kind: 'team' } | { kind: 'agent'; agentId: string };

/** How a task came to exist. Only a `human` task may carry the operator's own "autonomous delegation" waiver. */
export type TaskOrigin = 'human' | 'agent' | 'artifact-derivation' | 'schedule' | 'import' | 'goal' | 'delegation';

/** Origin chat/WebSocket binding stored on a queued board task so completions report back to the right session. */
export interface JobOriginBinding {
  conversationId: string;
  connectionId?: string;
  channel?: string;
  threadId?: string;
  userId?: string;
  principalSubject?: string;
  tenantId?: string;
  turnId?: string;
  handoffJobId?: string;
  fallbackWebhookUrl?: string;
}

/** What a run produced for a task, kept so a card can show a full write-up after the run. */
export interface TaskResult {
  startedAt: string;
  finishedAt: string;
  summary: string;
  brief?: ExecutionResult['executiveBrief'];
  prd?: ExecutionResult['prd'];
  architectureSpec?: ExecutionResult['architectureSpec'];
  design?: ExecutionResult['uiUxDeliverable'];
  qualityGate?: ExecutionResult['qualityGateResult'];
  audit?: ExecutionResult['auditRecord'];
  mutatedFiles: string[];
  /** The branch the run's changes were pushed to and its pull request, when the run worked in its own git worktree. */
  pullRequest?: { branch: string; url?: string; note?: string; tier?: 'autonomous' | 'notify' | 'review'; tierReasons?: string[] };
  claudeCodeOutput?: string;
  steps: Array<{ id: string; name: string; stage?: string; status: string; outputSummary?: string }>;
  activity: Array<{ id: string; timestamp: string; level: 'info' | 'warn' | 'error' | 'security'; component: string; message: string }>;
}

/** A task as the API sends it: times are ISO strings. */
export interface BoardTask {
  id: string;
  /** The application (profile) whose pipeline runs the task. */
  app: string;
  title: string;
  description: string;
  status: TaskStatus;
  assignee: Assignee | null;
  /** 0 low, 1 normal, 2 high. */
  priority: number;
  highImpact: boolean;
  /** The operator waived the human approval checkpoint. Never set with `highImpact`, and never on a task an agent made. */
  autonomous?: boolean;
  /** Governance mode override for this task: 'dual' (HITL gate) vs 'autonomous' (auto-approved). */
  governanceMode?: 'dual' | 'autonomous';
  /** Approver role name required for this task's gate. */
  approverRole?: string;
  /** Label for UI displays and badges. */
  approvalLabel?: string;
  targetDirectory: string;
  workspaceRoot?: string;
  budgetUsd: number;
  /** Allow-listed build/test commands the DevOps tier runs after the engineers finish. */
  verificationCommands?: string[];
  /** Fail the QualityGate when the run changes no files. Derived from the task when nobody said. */
  requireChanges?: boolean;
  /** A person explicitly marked this task read-only: no file changes are expected of it. */
  readOnly?: boolean;
  /** Artifacts the operator attached as reference material: the agents get their content with every turn of the run. */
  referenceArtifactIds?: string[];
  /** Optional pre-flight environment checks (DB port, local HTTP health, CLI binary). */
  envProbes?: EnvProbe[];
  origin: TaskOrigin;
  /** `operator`, `agent:<name>` or `planner`. */
  createdBy: string;
  parentTaskId: string | null;
  rootTaskId: string;
  depth: number;
  /** Artifacts a derived task was made from. */
  sourceArtifactIds: string[];
  /** The goal this task works toward, when the goal planner made it or it came from one that did. */
  goalId?: string;
  /** Master Execution Engine: project and milestone hierarchy. */
  projectId?: string | null;
  milestoneId?: string | null;
  /** Task-level deadline (overrides inherited milestone/project deadlines). */
  deadlineAt?: string | null;
  /** Recorded duration estimate in minutes. An estimate, never a measurement. */
  estimatedMinutes?: number | null;
  /** How completion is verified beyond runnable verification commands. */
  acceptanceCriteria?: string | null;
  /** Recorded risk-reduction value 0-100 used by the 5% priority factor. */
  riskReduction?: number;
  createdAt: string;
  updatedAt: string;
  /** When the current or last run began. */
  startedAt?: string;
  finishedAt?: string;
  /** Outcome text once the pipeline has finished, or the reason it stopped. */
  note?: string;
  result?: TaskResult;
  /** Ids of the artifacts the run saved (PRD, architecture, design...), recorded when it finished. */
  artifactIds: string[];
  /**
   * Model tokens every run of the task has used. Named like the run report's `totalTokens` on purpose: the API redacts
   * values under keys that look like credentials, and only a few "token" names are recognised as plain usage numbers.
   */
  totalTokens: number;
  costUsd: number;
  /** Origin chat/WS binding for async completion pushback ("side-queue + keep talking"). */
  jobOrigin?: JobOriginBinding;
  /**
   * Set on a card that is not a board task: work the personal assistant handed to this profile, shown from the A2A ledger so its
   * board holds everything. It is run by the delegation, never by the board (no Run, no claim); only cancelling it goes through here.
   */
  external?: { kind: 'delegation'; taskId: string; state: string; profile: string };
}

/** The fields a person may give a new task. */
export interface NewBoardTask {
  /** The profile the task is for. Absent: the one the request is for (on the personal assistant's board, the specialist its router picks). */
  app?: string;
  title?: string;
  description: string;
  status?: 'backlog' | 'todo';
  assignee?: Assignee | null;
  priority?: number;
  highImpact?: boolean;
  autonomous?: boolean;
  governanceMode?: 'dual' | 'autonomous';
  approverRole?: string;
  approvalLabel?: string;
  targetDirectory?: string;
  workspaceRoot?: string;
  budgetUsd?: number;
  verificationCommands?: string[];
  requireChanges?: boolean;
  readOnly?: boolean;
  referenceArtifactIds?: string[];
  envProbes?: EnvProbe[];
  /** Optional origin chat/WS binding so background completion reports back to the originating session. */
  jobOrigin?: JobOriginBinding;
  /** Master Execution Engine: planning hierarchy, deadline and estimate fields. */
  projectId?: string | null;
  milestoneId?: string | null;
  deadlineAt?: string | number | null;
  estimatedMinutes?: number | null;
  acceptanceCriteria?: string | null;
  riskReduction?: number;
}

/** The fields of a task that is not running that a person may change. */
export type BoardTaskEdit = Partial<
  Pick<
    NewBoardTask,
    | 'title'
    | 'description'
    | 'assignee'
    | 'priority'
    | 'highImpact'
    | 'autonomous'
    | 'governanceMode'
    | 'approverRole'
    | 'approvalLabel'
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
  >
> & { status?: 'backlog' | 'todo' };

/**
 * Where a goal stands. `active`: the planner may add work toward it. `paused`: a person stopped it. `blocked`: it stopped itself
 * and needs a person (the reason is in `statusNote`). `complete`: the planner judged the success criteria met.
 */
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete';

/**
 * A standing objective. When nothing on the board is ready to run, the goal planner reads where each active goal stands and adds
 * the next tasks toward it, within the goal's own budget and number of planning rounds. Only a person makes a goal.
 */
export interface BoardGoal {
  id: string;
  app: string;
  title: string;
  /** What is to be achieved, in a person's words. */
  objective: string;
  /** How anyone can tell it is achieved: what the planner measures progress against. */
  successCriteria: string;
  status: GoalStatus;
  /** Why it is blocked or complete. */
  statusNote?: string;
  /** The most the goal may cost, planner turns and every task made for it together. */
  budgetUsd: number;
  spentUsd: number;
  /** True: what the planner adds goes to To Do and Autopilot starts it. False: it goes to the Backlog, for a person to move on. */
  autoQueue: boolean;
  /** Planning rounds so far, and the most there may be. */
  rounds: number;
  maxRounds: number;
  priority: number;
  /** Work for the goal needs human sign-off where the profile has that gate. */
  highImpact: boolean;
  targetDirectory: string;
  workspaceRoot?: string;
  /** The planner's own account of where the goal stands, after its last round. */
  progress?: string;
  /** Tasks made for the goal and where they stand. */
  open: number;
  done: number;
  failed: number;
  lastPlannedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** The fields a person gives a new goal. */
export interface NewBoardGoal {
  title?: string;
  objective: string;
  successCriteria?: string;
  budgetUsd?: number;
  autoQueue?: boolean;
  maxRounds?: number;
  priority?: number;
  highImpact?: boolean;
  targetDirectory?: string;
  workspaceRoot?: string;
}

/** The fields of a goal a person may change. `status` is only `active` or `paused`: a goal blocked or complete is resumed with `active`. */
export type BoardGoalEdit = Partial<Omit<NewBoardGoal, 'workspaceRoot'>> & { status?: 'active' | 'paused' };

export interface BoardSnapshot {
  /** Changes whenever anything on the board does, so a client can ask cheaply whether it must refresh. */
  revision: number;
  tasks: BoardTask[];
  goals: BoardGoal[];
  /** Tasks currently running anywhere on the board. */
  running: string[];
  /** Set when the snapshot is for one profile: how many tasks each OTHER profile holds, so an empty board can say where the work is. */
  elsewhere?: Record<string, number>;
  /** `all`: the tasks of every profile (the personal assistant's board), each carrying its own `app`. Absent: one profile's. */
  scope?: 'all';
}

/** The limits and switches that keep unattended work bounded. */
export interface BoardSettings {
  autopilotEnabled: boolean;
  /** Spend the board may add up in a local day before Autopilot waits for tomorrow. */
  dailyBudgetUsd: number;
  /** Spend one task and everything derived from it may add up. */
  treeBudgetUsd: number;
  /** How many levels of follow-up tasks may come from one human-made task. */
  maxDepth: number;
  /** Tasks one run may create. */
  maxTasksPerRun: number;
  maxOpenAgentTasks: number;
  /** Autopilot waits while this many runs are parked at the approval gate. */
  maxPendingApprovals: number;
  autoDerive: boolean;
  /** Turns tokens into dollars for the budgets: the app counts tokens, not money. */
  usdPerMillionTokens: number;
  /** How many times Autopilot puts a task back in To Do after the model provider failed it (rate limit, outage), before giving up on it. */
  maxAutoRetries: number;
  /** How often a person is reminded of a run waiting at the approval gate, in minutes. 0: no reminders. */
  approvalReminderMinutes: number;
  /** How long a run may wait at the approval gate before it is discarded so the work behind it can go on, in hours. 0: never. */
  approvalExpiryHours: number;
  /** How long a run Autopilot started may take in all, in minutes, before it is stopped and fails (its changes are rolled back). 0: no limit. */
  runDeadlineMinutes: number;
  /** Workspace governance mode: 'dual' (HITL required) vs 'autonomous' (auto-approved). */
  governanceMode?: 'dual' | 'autonomous';
  /** Default approver role for tasks on this board (e.g. 'reviewer', 'lead-engineer'). */
  approverRole?: string;
  /** Default approval label for UI badges. */
  approvalLabel?: string;
  /** How often Autopilot re-checks tasks in `blocked_by_env`, in minutes. */
  envRetryMinutes: number;
  /** Maximum automatic retries for `blocked_by_env` tasks without explicit probes. */
  maxEnvRetries: number;
  /** Maximum number of tasks allowed to run concurrently (across isolated git worktrees). */
  maxConcurrentTasks: number;
}

export const DEFAULT_BOARD_SETTINGS: BoardSettings = {
  autopilotEnabled: false,
  dailyBudgetUsd: 5,
  treeBudgetUsd: 10,
  maxDepth: 2,
  maxTasksPerRun: 3,
  maxOpenAgentTasks: 25,
  maxPendingApprovals: 3,
  autoDerive: true,
  usdPerMillionTokens: 1,
  maxAutoRetries: 2,
  approvalReminderMinutes: 60,
  approvalExpiryHours: 24,
  runDeadlineMinutes: 120,
  governanceMode: 'dual',
  approverRole: 'reviewer',
  approvalLabel: 'Reviewer Sign-Off',
  envRetryMinutes: 5,
  maxEnvRetries: 3,
  maxConcurrentTasks: 1,
};

/** Per-partition status & I/O wait metrics reported by Autopilot. */
export interface AutopilotPartitionStatus {
  active: boolean;
  runningTaskIds: string[];
  waitingIoCount: number;
  completedCount: number;
  totalWaitIoMs: number;
}

/** What the UI shows about Autopilot. */
export interface AutopilotStatus {
  enabled: boolean;
  /** False on a server that stands by because another one sharing the board file holds the lease. */
  active: boolean;
  /** Why it is not starting anything now, or null when it is free to (or is working). */
  paused: string | null;
  /** Why it switched itself off, until it is switched on again. */
  stoppedBecause: string | null;
  /** The task it started that is still running, if any. */
  current: string | null;
  /** All task ids currently running under Autopilot when concurrent execution is enabled. */
  activeTasks?: string[];
  /** Task ids currently suspended in `WAITING_IO` with released worker slots. */
  waitingIo?: string[];
  /** Per-partition worker activity and I/O wait telemetry when partitioned mode is active. */
  partitions?: Record<string, AutopilotPartitionStatus>;
  /** Dollars spent by all runs today (local time), and the daily limit. */
  spentTodayUsd: number;
  /** Today's limit: the setting plus `budgetExtraUsd`. */
  dailyBudgetUsd: number;
  /** Dollars a person added to today's limit only. */
  budgetExtraUsd: number;
  /** Failed runs in a row. */
  failures: number;
  /** Runs in a row the model provider failed (rate limit, outage). They do not count as `failures`: the work is not at fault. */
  providerFailures: number;
  /** When Autopilot looks for work again after provider trouble (ISO time), or null. */
  retryAt: string | null;
  /** Things that need a person and have not been dealt with, newest last. */
  alerts: AutopilotAlert[];
}

/** A condition that needs a person (see `core/board/alerts.ts`), as the UI shows it. */
export interface AutopilotAlert {
  id: number;
  at: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  detail: string;
}

export type BriefRisk = 'low' | 'medium' | 'high';

/**
 * What the local models wrote about a backlog task while nobody was talking to the system (`core/runtime/idle_board.ts`),
 * kept beside the board and never in a task. A person has not checked it.
 */
export interface TaskBrief {
  taskId: string;
  title: string;
  /** Hash of the title and description the brief was written for: a changed task is written up again. */
  basis: string;
  risk: BriefRisk;
  riskReason: string;
  summary: string;
  steps: string[];
  likelyFiles: string[];
  openQuestions: string[];
  preparedAt: number;
  /** Always `automatic`: a person has not checked it. */
  origin: 'automatic';
}

/** A brief as `GET /api/idle-work/briefs` lists it: whether its task has changed since, and where the task stands now. */
export interface TaskBriefListing extends TaskBrief {
  stale: boolean;
  status: TaskStatus | 'gone';
}

/** Why the board suggests archiving a backlog task. Only a person acts on it: archiving is one click, and restoring is one more. */
export interface TriageFlag {
  taskId: string;
  title: string;
  app: string;
  kind: 'stale' | 'duplicate';
  /** One sentence a person can accept or reject at a glance. */
  reason: string;
  /** For a duplicate: the task it repeats (the older one, which is kept). */
  duplicateOf?: string;
  /** 0 to 1: how sure the rule is. Staleness grows with age, a duplicate is its text overlap. */
  score: number;
}
