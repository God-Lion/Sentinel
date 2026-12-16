/** What the board asks of the server, and what it tells whoever is listening: the contracts `BoardService` is built to. */
import type { ApprovalDecisionInput } from '../server/initiative_service.js';
import type { ApprovalDiffSnapshot } from '../execution/approval_diff.js';
import type { RunReport } from '../server/app.js';
import type { ServerEvent } from '../server/context.js';
import { BoardStore } from './store.js';
import type { Alerts } from './alerts.js';
import type { GoalPlan, FollowUpPlan } from '../app/handoffs.js';
import type { PlannerArtifact } from './planner.js';
import type { TaskOrigin, TaskStatus } from './types.js';

/** One run of an initiative, as the board needs to see it. It never rejects: a failure is in `error`. */
export interface BoardLaunchResult {
  report?: RunReport;
  error?: unknown;
  /** What the run said while it ran, each stamped with when. */
  events: Array<{ at: number; event: ServerEvent }>;
}

/** What the board needs from the server: to vet a task, to run it, and to ask whether a run is still alive. */
export interface BoardLauncher {
  defaultApp(): string;
  /** Throws a `ServiceError` (404 unknown application, 400 or 403 invalid initiative) when the initiative could not run. */
  validate(app: string, initiative: Record<string, unknown>): void;
  /** The agents of the application a task can be assigned to. Throws a 404 `ServiceError` for an unknown application. */
  assignableAgents(app: string): string[];
  /** Whether a high-impact request to the application stops at a human checkpoint. False: the team works without one. */
  hasGate(app: string): boolean;
  /** How many runs (from the board or anywhere else) are executing right now. */
  activeRuns(): number;
  /**
   * Asks the application's planner what follow-up work a finished run calls for, given an account of it. A proposal only.
   * Absent, or answering undefined, means follow-up work is not derived. Rejects when the planner fails.
   */
  planFollowUps?(app: string, prompt: string, workspaceRoot?: string): Promise<{ plan: FollowUpPlan; totalTokens: number } | undefined>;
  /**
   * Asks the application's goal planner what the next step toward a standing goal is, given an account of where it stands. A
   * proposal only. Absent, or answering undefined, means the application cannot plan goals. Rejects when the planner fails.
   */
  planGoal?(app: string, prompt: string, workspaceRoot?: string): Promise<{ plan: GoalPlan; totalTokens: number } | undefined>;
  /**
   * Starts the initiative (or, with a decision, resumes the one waiting at the gate) and resolves when it ends or parks.
   * The run is recorded in the journal before this returns a promise, so a client may attach at once.
   */
  launch(app: string, initiative: Record<string, unknown>, decision?: ApprovalDecisionInput, options?: { unattended?: boolean }): Promise<BoardLaunchResult>;
  /** True while the initiative is running or waiting for a decision. */
  isActive(initiativeId: string): boolean;
  /** Stops a running initiative (`CANCELLING`) or discards one waiting at the gate (`CANCELLED`). Throws a 404 `ServiceError` when none is held. */
  cancel(initiativeId: string): { status: 'CANCELLING' | 'CANCELLED' };
  /** Returns the captured staged workspace diff for a run parked at the approval gate, if available. */
  getApprovalDiff?(app: string, initiativeId: string): ApprovalDiffSnapshot | null;
}

export interface BoardServiceOptions {
  store: BoardStore;
  launcher: BoardLauncher;
  /** Injected in tests. */
  now?: () => number;
  /** The artifacts a task's run saved. Default: those in the Mnemory store stamped with the task's id. */
  artifactsOf?: (taskId: string) => Promise<string[]>;
  /** The artifacts a task's run saved, in full and with when they were written, for the planner. Default: the Mnemory store. */
  artifactDocs?: (taskId: string) => Promise<Array<PlannerArtifact & { savedAt: number }>>;
  /**
   * What the system remembers about the work a finished task did (lessons, the owner's preferences, memories), formatted for the
   * planner's prompt. Best effort: a failure or an empty answer means the planner has the run's account alone. Absent: none.
   */
  recallMemory?: (query: string, workspaceRoot?: string) => Promise<string>;
  /** Where a person is told a run waits for them too long. Absent: they are not (the board still shows it). */
  alerts?: Alerts;
  /** A time of day (`07:00`, server-local) at which the digest is posted to the alerts' webhook. Absent: it is not posted. */
  digestAt?: string;
  log?: (level: 'info' | 'warn', message: string) => void;
}

/** How a run of a task ended: `completed`, `failed`, `suspended` (parked at the gate), `rejected` or `cancelled`. */
export interface SettledEvent {
  taskId: string;
  outcome: string;
  trigger: 'human' | 'autopilot';
  /** The run failed because the model provider did (rate limit, outage), not because of the work. */
  transient: boolean;
  /** The run failed because a local environment dependency was unavailable. */
  envBlocked?: boolean;
}

/** A task as an agent sees it: enough to avoid asking for what is there, and nothing a run's agent has no need of. */
export interface AgentTaskView {
  id: string;
  title: string;
  status: TaskStatus;
  /** `team`, an agent's definition name, or null. */
  assignee: string | null;
  depth: number;
  parent: string | null;
  origin: TaskOrigin;
}
