/**
 * Master Execution Engine (P1-P8): shared types for projects, milestones, dependency DAG edges,
 * the explainable 6-factor priority engine, the NOW/NEXT/LATER/BLOCKED scheduler view, daily/weekly
 * plans, progress reporting and duration-variance estimates.
 *
 * Type-only: nothing here imports runtime code, so the UI may import it with `import type`.
 * Estimates are always labelled as estimates and never represented as measurements.
 */

// ---- P1: projects and milestones -----------------------------------------------------------

export type ProjectStatus = 'active' | 'paused' | 'complete' | 'archived';
export const PROJECT_STATUSES: readonly ProjectStatus[] = ['active', 'paused', 'complete', 'archived'];

/** A body of work under a goal (or standalone). API shape: times are ISO strings. */
export interface BoardProject {
  id: string;
  app: string;
  goalId: string | null;
  title: string;
  objective: string;
  status: ProjectStatus;
  /** 0 low, 1 normal, 2 high. */
  priority: number;
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewBoardProject {
  app?: string;
  goalId?: string | null;
  title?: string;
  objective: string;
  status?: 'active' | 'paused';
  priority?: number;
  /** ISO date/time or epoch milliseconds. */
  dueAt?: string | number | null;
}

export interface BoardProjectEdit {
  goalId?: string | null;
  title?: string;
  objective?: string;
  status?: ProjectStatus;
  priority?: number;
  dueAt?: string | number | null;
}

export type MilestoneStatus = 'pending' | 'active' | 'complete' | 'cancelled';
export const MILESTONE_STATUSES: readonly MilestoneStatus[] = ['pending', 'active', 'complete', 'cancelled'];

/** A measurable stage inside a project. */
export interface BoardMilestone {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: MilestoneStatus;
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewBoardMilestone {
  projectId: string;
  title: string;
  description?: string;
  status?: 'pending' | 'active';
  dueAt?: string | number | null;
}

export interface BoardMilestoneEdit {
  title?: string;
  description?: string;
  status?: MilestoneStatus;
  dueAt?: string | number | null;
}

// ---- P2: dependency DAG -------------------------------------------------------------------

export type DependencyKind = 'finish_to_start';

/** taskId depends on dependsOnTaskId (prerequisite must be `done` before taskId is executable). */
export interface BoardTaskDependency {
  taskId: string;
  dependsOnTaskId: string;
  kind: DependencyKind;
  createdAt: string;
}

export interface TopologicalOrderResult {
  /** Prerequisites before dependents. */
  order: string[];
  /** Tasks that could not be ordered because of a cycle (should be empty when addDependency enforces a DAG). */
  cyclic: string[];
}

// ---- P3: priority engine ------------------------------------------------------------------

export type PriorityFactorKey =
  | 'strategicImportance'
  | 'urgency'
  | 'dependencies'
  | 'expectedImpact'
  | 'availableResources'
  | 'riskReduction';

export interface PriorityWeights {
  strategicImportance: number;
  urgency: number;
  dependencies: number;
  expectedImpact: number;
  availableResources: number;
  riskReduction: number;
}

/** Initial proposed weights from the spec; not permanent rules (override per engine/config). */
export const DEFAULT_PRIORITY_WEIGHTS: PriorityWeights = {
  strategicImportance: 30,
  urgency: 20,
  dependencies: 20,
  expectedImpact: 15,
  availableResources: 10,
  riskReduction: 5,
};

export interface PriorityFactor {
  key: PriorityFactorKey;
  label: string;
  /** Effective percentage after normalising weights to sum to 100. */
  weightPct: number;
  /** Normalised factor score 0-100. */
  score: number;
  /** score * weightPct / 100. */
  weightedPoints: number;
  rationale: string;
}

export interface PriorityAssessment {
  taskId: string;
  /** Final weighted score 0-100 (higher is more important). Not the same as execution order. */
  score: number;
  factors: PriorityFactor[];
  hardConstraints: string[];
  /** True only when no hard constraint and no resource deferral prevents execution now. */
  executable: boolean;
  /** Plain-language summary of the score and the constraints that override it. */
  rationale: string;
}

// ---- P5: resource-aware scheduling --------------------------------------------------------

export type VramPressureLevel = 'normal' | 'elevated' | 'high';

export interface ResourceContext {
  at: string;
  maxConcurrent: number;
  runningCount: number;
  slotsAvailable: number;
  dailyBudgetLimitUsd: number;
  spentTodayUsd: number;
  dailyBudgetRemainingUsd: number;
  dailyBudgetExhausted: boolean;
  vramPressure: VramPressureLevel;
  /** Set when another subsystem (voice session, VRAM guard, emergency) asks background work to wait. */
  externalDeferReason: string | null;
  emergency: boolean;
  /** 0-100 resource availability used by the 10% factor. Derived from board limits and optional hints. */
  resourceScore: number;
  /** True when ready work should not consume resources right now (goes to LATER, not blocked). */
  defer: boolean;
  /** Human-readable basis. Measurements are named as such; unknown pressure is 'unknown', not assumed. */
  notes: string[];
}

/** Heuristic demand estimate for a task. Always an estimate, never a measurement. */
export interface ResourceDemandEstimate {
  taskId: string;
  basis: 'heuristic_estimate_from_task_fields';
  estimatedMinutes: number | null;
  cpuUnits: number;
  gpuUnits: number;
  ramMb: number;
  modelClass: 'none' | 'local_slm' | 'frontier' | 'unknown';
  caveat: string;
}

// ---- P4/P8: queues, plans, calibration ----------------------------------------------------

export type ScheduleBucket = 'NOW' | 'NEXT' | 'LATER' | 'BLOCKED';

export type DeadlineSource = 'task' | 'milestone' | 'project';

export interface DurationCalibration {
  basis: 'measured_run_durations_vs_recorded_estimates';
  status: 'insufficient_data' | 'limited_data' | 'ready';
  sampleCount: number;
  /** Mean measured actual / recorded estimate ratio. Null when no samples. */
  ratio: number | null;
  estimateMeanMinutes: number | null;
  actualMeanMinutes: number | null;
  meanAbsolutePercentageError: number | null;
  byApp: Record<string, { sampleCount: number; ratio: number; estimateMeanMinutes: number; actualMeanMinutes: number }>;
  note: string;
}

export interface CalibratedEstimate {
  rawEstimateMinutes: number;
  calibratedEstimateMinutes: number;
  ratio: number;
  sampleCount: number;
  applied: boolean;
  basis: 'estimate_adjusted_by_measured_history';
  disclaimer: string;
}

export interface ScheduledTaskEntry {
  taskId: string;
  app: string;
  title: string;
  status: string;
  bucket: ScheduleBucket;
  bucketReason: string;
  score: number;
  priority: PriorityAssessment;
  effectiveDeadlineAt: string | null;
  effectiveDeadlineSource: DeadlineSource | null;
  deadlineAt: string | null;
  estimatedMinutes: number | null;
  calibratedEstimate: CalibratedEstimate | null;
  resourceDemand: ResourceDemandEstimate;
  dependsOn: string[];
  blocks: string[];
  incompleteDependencies: string[];
  blockedBy: string[];
}

export interface ScheduleQueues {
  NOW: ScheduledTaskEntry[];
  NEXT: ScheduledTaskEntry[];
  LATER: ScheduledTaskEntry[];
  BLOCKED: ScheduledTaskEntry[];
}

export interface DailyPlanItem {
  taskId: string;
  title: string;
  bucket: ScheduleBucket;
  order: number;
  score: number;
  bucketReason: string;
  estimatedMinutes: number | null;
  calibratedEstimate: CalibratedEstimate | null;
  effectiveDeadlineAt: string | null;
  effectiveDeadlineSource: DeadlineSource | null;
  rationale: string;
}

export interface DailyPlan {
  date: string;
  generatedAt: string;
  availableMinutes: number;
  /** Sum of recorded/calibrated estimates for planned items; null when no item has an estimate. */
  plannedEstimateMinutes: number | null;
  plannedItemCount: number;
  items: DailyPlanItem[];
  upcoming: DailyPlanItem[];
  deferred: Array<{ taskId: string; title: string; reason: string }>;
  notes: string[];
}

export interface WeeklyPlanDay {
  date: string;
  items: DailyPlanItem[];
  estimateMinutes: number | null;
}

export interface WeeklyPlan {
  weekStart: string;
  generatedAt: string;
  days: WeeklyPlanDay[];
  unscheduledTaskIds: string[];
  counts: Record<ScheduleBucket, number>;
  notes: string[];
}

export interface ProgressCompletedItem {
  taskId: string;
  title: string;
  finishedAt: string;
  estimatedMinutes: number | null;
  /** Measured from run timestamps (not an estimate). Null when no usable timestamps exist. */
  actualMinutes: number | null;
  varianceMinutes: number | null;
  comparison: 'estimate_and_measured' | 'measured_only' | 'estimate_only';
}

export interface ProgressOpenItem {
  taskId: string;
  title: string;
  status: string;
  bucket: ScheduleBucket | null;
  reason: string;
  estimatedMinutes: number | null;
  effectiveDeadlineAt: string | null;
  hoursOverdue: number | null;
}

export interface ProgressReport {
  generatedAt: string;
  since: string;
  until: string;
  completed: ProgressCompletedItem[];
  unfinished: ProgressOpenItem[];
  delayed: ProgressOpenItem[];
  blocked: ProgressOpenItem[];
  failed: Array<{ taskId: string; title: string; finishedAt: string; note: string | null }>;
  counts: { completed: number; unfinished: number; delayed: number; blocked: number; failed: number };
  nextBestAction: { taskId: string; title: string; bucket: ScheduleBucket; score: number; reason: string } | null;
  notes: string[];
}

export interface SchedulingDecisionRecord {
  id: number;
  at: string;
  taskId: string | null;
  kind: string;
  queue: ScheduleBucket | null;
  score: number | null;
  reason: string;
  detail: Record<string, unknown> | null;
}

export interface SchedulePlan {
  generatedAt: string;
  revision: number;
  reason: string;
  weights: PriorityWeights;
  resources: ResourceContext;
  queues: ScheduleQueues;
  daily: DailyPlan;
  weekly: WeeklyPlan;
  progress: ProgressReport;
  durationCalibration: DurationCalibration;
  /** Decisions newly recorded by this recalculation (empty when nothing changed). */
  decisions: SchedulingDecisionRecord[];
  /** Recent persisted scheduling decisions (bounded). */
  recentDecisions: SchedulingDecisionRecord[];
  notes: string[];
}
