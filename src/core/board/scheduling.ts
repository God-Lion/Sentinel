/**
 * Master Execution Engine (P1-P8) scheduler.
 *
 * Computes the explainable 6-factor priority of every open task, classifies work into NOW / NEXT / LATER / BLOCKED
 * under hard constraints (prerequisites complete, approvals granted, resources available), produces daily and weekly
 * plans, a progress report, duration-variance estimates, and records why scheduling decisions changed.
 *
 * This module never executes or authorizes work: it advises the board and Autopilot, which keep their own guards.
 */
import type { GoalRecord, TaskRecord } from './store.js';
import type { BoardSettings } from './types.js';
import { BoardStore } from './store.js';
import { resolvePriorityWeights, assessTaskPriority, type PriorityFactorInput } from './priority.js';
import { dependsOnMap, dependentsMap } from './dependency_graph.js';
import type { BoardPlanningStore, MilestoneRecord, ProjectRecord, SavedSchedulePlan } from './planning_store.js';
import { buildDurationCalibration, buildProgressReport, calibrateEstimate, type EffectiveDeadline } from './progress.js';
import {
  buildResourceContext,
  estimateResourceDemand,
  resourceDeferReasons,
  DEFAULT_DAILY_CAPACITY_MINUTES,
  type ExternalResourceHints,
} from './resources.js';
import type {
  CalibratedEstimate,
  DailyPlan,
  DailyPlanItem,
  DeadlineSource,
  DurationCalibration,
  PriorityAssessment,
  PriorityWeights,
  ProgressReport,
  ResourceContext,
  ScheduleBucket,
  SchedulePlan,
  ScheduleQueues,
  ScheduledTaskEntry,
  SchedulingDecisionRecord,
  WeeklyPlan,
} from './planning_types.js';

const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface ScheduleEngineOptions {
  store: BoardStore;
  clock?: () => number;
  weights?: Partial<PriorityWeights>;
  dailyCapacityMinutes?: number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

export interface RecalculateOptions extends ExternalResourceHints {
  persist?: boolean;
  /** Record a plan summary decision even when nothing changed (explicit recalculation requests). */
  alwaysLog?: boolean;
  reasonDetail?: string;
}

interface ScheduleSnapshot {
  now: number;
  revision: number;
  settings: BoardSettings;
  tasks: TaskRecord[];
  taskById: Map<string, TaskRecord>;
  goals: Map<string, GoalRecord>;
  projects: Map<string, ProjectRecord>;
  milestones: Map<string, MilestoneRecord>;
  dependsOn: Map<string, string[]>;
  dependents: Map<string, string[]>;
  running: TaskRecord[];
  resources: ResourceContext;
}

interface DependencyState {
  dependsOn: string[];
  incomplete: string[];
  blockedDeps: string[];
  nearlyComplete: boolean;
}

interface Classification {
  bucket: ScheduleBucket;
  bucketReason: string;
  hardConstraints: string[];
  blockedBy: string[];
}

interface EntryCaches {
  treeSpent: Map<string, number>;
  goalSpent: Map<string, number>;
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function projectOf(task: TaskRecord, snapshot: Pick<ScheduleSnapshot, 'projects' | 'milestones'>): ProjectRecord | undefined {
  const milestone = task.milestoneId ? snapshot.milestones.get(task.milestoneId) : undefined;
  const projectId = task.projectId ?? milestone?.projectId;
  return projectId ? snapshot.projects.get(projectId) : undefined;
}

function effectiveDeadlineOf(task: TaskRecord, snapshot: Pick<ScheduleSnapshot, 'projects' | 'milestones'>): EffectiveDeadline {
  if (task.deadlineAt !== null) return { at: task.deadlineAt, source: 'task' };
  const milestone = task.milestoneId ? snapshot.milestones.get(task.milestoneId) : undefined;
  if (milestone && milestone.dueAt !== null) return { at: milestone.dueAt, source: 'milestone' };
  const project = projectOf(task, snapshot);
  if (project && project.dueAt !== null) return { at: project.dueAt, source: 'project' };
  return { at: null, source: null };
}

function dependencyState(task: TaskRecord, snapshot: Pick<ScheduleSnapshot, 'dependsOn' | 'taskById'>): DependencyState {
  const dependsOn = snapshot.dependsOn.get(task.id) ?? [];
  const incomplete: string[] = [];
  const blockedDeps: string[] = [];
  let doneCount = 0;
  for (const depId of dependsOn) {
    const dep = snapshot.taskById.get(depId);
    if (!dep || dep.status === 'archived' || dep.status === 'failed') blockedDeps.push(depId);
    else if (dep.status === 'done') doneCount++;
    else incomplete.push(depId);
  }
  const allIncompleteActive = incomplete.length > 0 && incomplete.every((id) => {
    const status = snapshot.taskById.get(id)?.status;
    return status === 'todo' || status === 'running';
  });
  const anyRunning = incomplete.some((id) => snapshot.taskById.get(id)?.status === 'running');
  const nearlyComplete = incomplete.length > 0 && blockedDeps.length === 0 && allIncompleteActive && (doneCount > 0 || anyRunning);
  return { dependsOn, incomplete, blockedDeps, nearlyComplete };
}

function blocked(bucketReason: string, hardConstraints: string[], blockedBy: string[] = []): Classification {
  return { bucket: 'BLOCKED', bucketReason, hardConstraints, blockedBy };
}

function classifyStatusBlock(task: TaskRecord): Classification | null {
  if (task.status === 'failed') return blocked('task failed; needs retry or human review', ['failed_needs_review']);
  if (task.status === 'waiting_io') return blocked('waiting on external I/O callback', ['waiting_io']);
  if (task.status === 'awaiting_approval' || task.status === 'needs_human_elevation') {
    return blocked(`waiting for human approval (status ${task.status})`, [`approval_gate:${task.status}`]);
  }
  if (task.status === 'blocked_by_env') return blocked('blocked by a local environment dependency', ['env_blocked']);
  if (task.highImpact && !task.autonomous) {
    return blocked('approval required before execution (high-impact task has no autonomous waiver)', ['approval_required']);
  }
  return null;
}

function classifyDependencies(task: TaskRecord, deps: DependencyState, snapshot: Pick<ScheduleSnapshot, 'taskById'>): Classification | null {
  const blockedBy = [...deps.incomplete, ...deps.blockedDeps];
  const hard = [...deps.incomplete.map((id) => `dependency_incomplete:${id}`), ...deps.blockedDeps.map((id) => `dependency_blocked:${id}`)];
  if (deps.blockedDeps.length > 0) {
    const detail = deps.blockedDeps.map((id) => `${id} (${snapshot.taskById.get(id)?.status ?? 'missing'})`).join(', ');
    return { ...blocked(`prerequisite unavailable: ${detail}`, hard, blockedBy), blockedBy };
  }
  if (deps.incomplete.length === 0) return null;
  const detail = deps.incomplete.map((id) => `${id} (${snapshot.taskById.get(id)?.status ?? 'missing'})`).join(', ');
  if (deps.nearlyComplete) {
    return { bucket: 'NEXT', bucketReason: `prerequisites nearly complete: ${detail}`, hardConstraints: hard, blockedBy };
  }
  return { ...blocked(`waiting on prerequisites: ${detail}`, hard, blockedBy), blockedBy };
}

function classifyBudgets(
  task: TaskRecord,
  snapshot: Pick<ScheduleSnapshot, 'settings'>,
  goal: GoalRecord | undefined,
  treeSpent: number,
  goalSpent: number
): Classification | null {
  if (treeSpent >= snapshot.settings.treeBudgetUsd) {
    return blocked(`line of work has used its $${snapshot.settings.treeBudgetUsd} budget`, ['tree_budget_exhausted']);
  }
  if (goal && goal.status === 'paused') {
    return { bucket: 'LATER', bucketReason: `goal '${goal.title}' is paused`, hardConstraints: [], blockedBy: [] };
  }
  if (goal && goalSpent >= goal.budgetUsd) {
    return blocked(`goal '${goal.title}' has used its $${goal.budgetUsd} budget`, ['goal_budget_exhausted']);
  }
  return null;
}

function classifyTask(
  task: TaskRecord,
  snapshot: ScheduleSnapshot,
  goal: GoalRecord | undefined,
  deps: DependencyState,
  treeSpent: number,
  goalSpent: number
): Classification {
  if (task.status === 'running') return { bucket: 'NOW', bucketReason: 'currently running', hardConstraints: [], blockedBy: [] };
  const statusBlock = classifyStatusBlock(task);
  if (statusBlock) return statusBlock;
  const depsBlock = classifyDependencies(task, deps, snapshot);
  if (depsBlock) return depsBlock;
  const budgetBlock = classifyBudgets(task, snapshot, goal, treeSpent, goalSpent);
  if (budgetBlock) return budgetBlock;
  if (task.status === 'backlog') return { bucket: 'LATER', bucketReason: 'in backlog: not queued for execution', hardConstraints: [], blockedBy: [] };
  if (task.status === 'todo') {
    if (snapshot.resources.defer) {
      return { bucket: 'LATER', bucketReason: `deferred: insufficient resources (${resourceDeferReasons(snapshot.resources).join('; ')})`, hardConstraints: [], blockedBy: [] };
    }
    return { bucket: 'NOW', bucketReason: 'ready: prerequisites complete, unblocked and resources available', hardConstraints: [], blockedBy: [] };
  }
  return { bucket: 'LATER', bucketReason: `status ${task.status} is not scheduled`, hardConstraints: [], blockedBy: [] };
}

function factorSummary(assessment: PriorityAssessment): Array<{ key: string; score: number; weightPct: number; weightedPoints: number }> {
  return assessment.factors.map((f) => ({ key: f.key, score: f.score, weightPct: f.weightPct, weightedPoints: f.weightedPoints }));
}

function compareEntries(snapshot: Pick<ScheduleSnapshot, 'taskById'>, a: ScheduledTaskEntry, b: ScheduledTaskEntry): number {
  if (b.score !== a.score) return b.score - a.score;
  const deadlineA = a.effectiveDeadlineAt ? Date.parse(a.effectiveDeadlineAt) : Number.POSITIVE_INFINITY;
  const deadlineB = b.effectiveDeadlineAt ? Date.parse(b.effectiveDeadlineAt) : Number.POSITIVE_INFINITY;
  if (deadlineA !== deadlineB) return deadlineA - deadlineB;
  const createdA = snapshot.taskById.get(a.taskId)?.createdAt ?? 0;
  const createdB = snapshot.taskById.get(b.taskId)?.createdAt ?? 0;
  if (createdA !== createdB) return createdA - createdB;
  return a.taskId.localeCompare(b.taskId);
}

function planItem(entry: ScheduledTaskEntry, order: number): DailyPlanItem {
  return {
    taskId: entry.taskId,
    title: entry.title,
    bucket: entry.bucket,
    order,
    score: entry.score,
    bucketReason: entry.bucketReason,
    estimatedMinutes: entry.estimatedMinutes,
    calibratedEstimate: entry.calibratedEstimate,
    effectiveDeadlineAt: entry.effectiveDeadlineAt,
    effectiveDeadlineSource: entry.effectiveDeadlineSource,
    rationale: entry.priority.rationale,
  };
}

function plannedMinutes(entry: ScheduledTaskEntry): number | null {
  return entry.calibratedEstimate?.calibratedEstimateMinutes ?? entry.estimatedMinutes ?? null;
}

export function buildDailyPlan(queues: ScheduleQueues, now: number, availableMinutes: number): DailyPlan {
  const capacity = Math.max(1, availableMinutes || DEFAULT_DAILY_CAPACITY_MINUTES);
  const items: DailyPlanItem[] = [];
  const deferred: DailyPlan['deferred'] = [];
  let used = 0;
  let estimatedTotal = 0;
  let hasEstimate = false;
  for (const entry of queues.NOW) {
    const est = plannedMinutes(entry);
    if (items.length > 0 && est !== null && used + est > capacity) {
      deferred.push({ taskId: entry.taskId, title: entry.title, reason: `beyond daily capacity (${capacity} min planned)` });
      continue;
    }
    items.push(planItem(entry, items.length + 1));
    if (est !== null) {
      used += est;
      estimatedTotal += est;
      hasEstimate = true;
    }
  }
  const upcoming = queues.NEXT.slice(0, 10).map((entry, index) => planItem(entry, index + 1));
  return {
    date: localDateKey(now),
    generatedAt: new Date(now).toISOString(),
    availableMinutes: capacity,
    plannedEstimateMinutes: hasEstimate ? round2(estimatedTotal) : null,
    plannedItemCount: items.length,
    items,
    upcoming,
    deferred,
    notes: [
      `Daily capacity is a planning bound of ${capacity} minutes, not a measurement.`,
      'All durations are estimates; calibrated durations remain estimates adjusted by measured history, not measurements.',
    ],
  };
}

export function buildWeeklyPlan(queues: ScheduleQueues, now: number, availableMinutes: number): WeeklyPlan {
  const capacity = Math.max(1, availableMinutes || DEFAULT_DAILY_CAPACITY_MINUTES);
  const start = startOfDay(now);
  const days: Array<{ date: string; items: DailyPlanItem[]; estimated: number; hasEstimate: boolean }> = [];
  for (let i = 0; i < 7; i++) days.push({ date: localDateKey(start + i * 86_400_000), items: [], estimated: 0, hasEstimate: false });
  const unscheduledTaskIds: string[] = [];
  let dayIndex = 0;
  let dayUsed = 0;
  for (const entry of [...queues.NOW, ...queues.NEXT]) {
    const est = plannedMinutes(entry);
    while (dayIndex < days.length && days[dayIndex].items.length > 0 && est !== null && dayUsed + est > capacity) {
      dayIndex++;
      dayUsed = 0;
    }
    if (dayIndex >= days.length) {
      unscheduledTaskIds.push(entry.taskId);
      continue;
    }
    const day = days[dayIndex];
    day.items.push(planItem(entry, day.items.length + 1));
    if (est !== null) {
      day.estimated += est;
      dayUsed += est;
      day.hasEstimate = true;
    }
  }
  return {
    weekStart: localDateKey(start),
    generatedAt: new Date(now).toISOString(),
    days: days.map((d) => ({ date: d.date, items: d.items, estimateMinutes: d.hasEstimate ? round2(d.estimated) : null })),
    unscheduledTaskIds,
    counts: { NOW: queues.NOW.length, NEXT: queues.NEXT.length, LATER: queues.LATER.length, BLOCKED: queues.BLOCKED.length },
    notes: [
      `Weekly plan spreads ready and next work across 7 days from ${localDateKey(start)} using ${capacity} planning minutes/day.`,
      'Durations are estimates; tasks without a recorded estimate are listed but not counted against capacity.',
    ],
  };
}

function parseSavedPlan(raw: string | undefined): SavedSchedulePlan | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as SavedSchedulePlan;
    return parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export class ScheduleEngine {
  private readonly store: BoardStore;
  private readonly clock: () => number;
  private readonly weights: Partial<PriorityWeights> | undefined;
  private readonly dailyCapacityMinutes: number;
  private readonly log: (level: 'info' | 'warn', message: string) => void;

  constructor(options: ScheduleEngineOptions) {
    this.store = options.store;
    this.clock = options.clock ?? Date.now;
    this.weights = options.weights;
    this.dailyCapacityMinutes = options.dailyCapacityMinutes ?? DEFAULT_DAILY_CAPACITY_MINUTES;
    this.log = options.log ?? (() => undefined);
  }

  /** Recent persisted scheduling decisions (oldest first). */
  recentDecisions(limit = 100, taskId?: string): SchedulingDecisionRecord[] {
    return this.store.planning().recentDecisions(limit, taskId);
  }

  /** Persistence helpers for projects, milestones, dependencies and decisions in the same board database. */
  planning(): BoardPlanningStore {
    return this.store.planning();
  }

  /** The engine's clock (injectable in tests). */
  now(): number {
    return this.clock();
  }

  /** Recompute the schedule, persist state and record why any decision changed. Safe to call on every tick. */
  recalculate(now: number = this.clock(), reason = 'manual', options: RecalculateOptions = {}): SchedulePlan {
    const at = Math.round(now);
    const snapshot = this.loadSnapshot(at, options);
    const weights = resolvePriorityWeights(this.weights);
    const planning = this.store.planning();
    const calibration = buildDurationCalibration(planning.durationSamples());
    const entries = this.buildEntries(snapshot, weights, calibration);
    const queues = this.buildQueues(snapshot, entries);
    const capacity = options.dailyCapacityMinutes ?? this.dailyCapacityMinutes;
    const daily = buildDailyPlan(queues, at, capacity);
    const weekly = buildWeeklyPlan(queues, at, capacity);
    const progress = buildProgressReport({
      store: this.store,
      now: at,
      queues,
      entries,
      calibration,
      effectiveDeadline: (task) => effectiveDeadlineOf(task, snapshot),
    });
    const decisions = options.persist === false ? [] : this.recordPlanChanges(planning, snapshot, entries, queues, at, reason, options);
    const notes = [
      'Priority is not execution order: hard constraints and resource availability can move work to NEXT/LATER/BLOCKED.',
      'Duration figures are estimates; measured values are labelled as measurements.',
      `Recalculation reason: ${reason}${options.reasonDetail ? ` (${options.reasonDetail})` : ''}.`,
    ];
    return {
      generatedAt: new Date(at).toISOString(),
      revision: snapshot.revision,
      reason,
      weights,
      resources: snapshot.resources,
      queues,
      daily,
      weekly,
      progress,
      durationCalibration: calibration,
      decisions,
      recentDecisions: planning.recentDecisions(50),
      notes,
    };
  }

  private loadSnapshot(now: number, hints: ExternalResourceHints): ScheduleSnapshot {
    const store = this.store;
    const planning = store.planning();
    const settings = store.settings();
    const tasks = store.list();
    const running = store.running();
    const resources = buildResourceContext(settings, now, running, store.dailyLimit(now), store.spentToday(now), {
      vramPressure: hints.vramPressure,
      externalDeferReason: hints.externalDeferReason,
      emergency: hints.emergency,
    });
    const goals = new Map(store.listGoals().map((g) => [g.id, g] as const));
    const projects = new Map(planning.listProjects().map((p) => [p.id, p] as const));
    const milestones = new Map(planning.listMilestones().map((m) => [m.id, m] as const));
    const edges = planning.listDependencies();
    return {
      now,
      revision: store.revision,
      settings,
      tasks,
      taskById: new Map(tasks.map((t) => [t.id, t] as const)),
      goals,
      projects,
      milestones,
      dependsOn: dependsOnMap(edges),
      dependents: dependentsMap(edges),
      running,
      resources,
    };
  }

  private buildEntries(snapshot: ScheduleSnapshot, weights: PriorityWeights, calibration: DurationCalibration): Map<string, ScheduledTaskEntry> {
    const entries = new Map<string, ScheduledTaskEntry>();
    const caches: EntryCaches = { treeSpent: new Map(), goalSpent: new Map() };
    for (const task of snapshot.tasks) {
      if (task.status === 'done' || task.status === 'archived') continue;
      entries.set(task.id, this.buildEntry(task, snapshot, weights, calibration, caches));
    }
    return entries;
  }

  private buildEntry(
    task: TaskRecord,
    snapshot: ScheduleSnapshot,
    weights: PriorityWeights,
    calibration: DurationCalibration,
    caches: EntryCaches
  ): ScheduledTaskEntry {
    const milestone = task.milestoneId ? snapshot.milestones.get(task.milestoneId) : undefined;
    const project = projectOf(task, snapshot);
    const goal = task.goalId ? snapshot.goals.get(task.goalId) : undefined;
    const deadline = effectiveDeadlineOf(task, snapshot);
    const deps = dependencyState(task, snapshot);
    const treeSpent = this.cachedSpend(caches.treeSpent, task.rootTaskId, () => this.store.spentByTree(task.rootTaskId));
    const goalSpent = goal ? this.cachedSpend(caches.goalSpent, goal.id, () => this.store.goalSpentUsd(goal.id)) : 0;
    const classification = classifyTask(task, snapshot, goal, deps, treeSpent, goalSpent);
    const dependentIds = (snapshot.dependents.get(task.id) ?? []).filter((id) => {
      const dep = snapshot.taskById.get(id);
      return dep !== undefined && dep.status !== 'done' && dep.status !== 'archived';
    });
    const dependents = dependentIds.map((id) => {
      const dep = snapshot.taskById.get(id)!;
      return { id, priority: dep.priority, highImpact: dep.highImpact, deadlineAt: effectiveDeadlineOf(dep, snapshot).at };
    });
    const priorityInput: PriorityFactorInput = {
      task: {
        id: task.id,
        priority: task.priority,
        highImpact: task.highImpact,
        riskReduction: task.riskReduction,
        deadlineAt: task.deadlineAt,
        effectiveDeadlineAt: deadline.at,
        deadlineSource: deadline.source,
        estimatedMinutes: task.estimatedMinutes,
        status: task.status,
        acceptanceCriteria: task.acceptanceCriteria,
      },
      now: snapshot.now,
      goal: goal ? { priority: goal.priority, highImpact: goal.highImpact, autoQueue: goal.autoQueue, status: goal.status } : null,
      project: project ? { priority: project.priority, dueAt: project.dueAt, status: project.status } : null,
      milestone: milestone ? { dueAt: milestone.dueAt, status: milestone.status } : null,
      dependents,
      resourceScore: snapshot.resources.resourceScore,
      resourceNotes: snapshot.resources.notes,
      resourceDeferred: snapshot.resources.defer,
      hardConstraints: classification.hardConstraints,
      emergency: snapshot.resources.emergency,
    };
    const assessment = assessTaskPriority(priorityInput, weights);
    assessment.executable = classification.bucket === 'NOW' && task.status === 'todo' && classification.hardConstraints.length === 0;
    const calibratedEstimate: CalibratedEstimate | null = calibrateEstimate(task.estimatedMinutes, task.app, calibration);
    return {
      taskId: task.id,
      app: task.app,
      title: task.title,
      status: task.status,
      bucket: classification.bucket,
      bucketReason: classification.bucketReason,
      score: assessment.score,
      priority: assessment,
      effectiveDeadlineAt: deadline.at !== null ? new Date(deadline.at).toISOString() : null,
      effectiveDeadlineSource: deadline.source as DeadlineSource | null,
      deadlineAt: task.deadlineAt !== null ? new Date(task.deadlineAt).toISOString() : null,
      estimatedMinutes: task.estimatedMinutes,
      calibratedEstimate,
      resourceDemand: estimateResourceDemand(task),
      dependsOn: deps.dependsOn,
      blocks: snapshot.dependents.get(task.id) ?? [],
      incompleteDependencies: [...deps.incomplete, ...deps.blockedDeps],
      blockedBy: classification.blockedBy,
    };
  }

  private cachedSpend(cache: Map<string, number>, key: string, load: () => number): number {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const value = load();
    cache.set(key, value);
    return value;
  }

  private buildQueues(snapshot: ScheduleSnapshot, entries: Map<string, ScheduledTaskEntry>): ScheduleQueues {
    const queues: ScheduleQueues = { NOW: [], NEXT: [], LATER: [], BLOCKED: [] };
    for (const entry of entries.values()) queues[entry.bucket].push(entry);
    const comparator = (a: ScheduledTaskEntry, b: ScheduledTaskEntry) => compareEntries(snapshot, a, b);
    queues.NOW.sort(comparator);
    queues.NEXT.sort(comparator);
    queues.LATER.sort(comparator);
    queues.BLOCKED.sort(comparator);
    return queues;
  }

  private recordPlanChanges(
    planning: BoardPlanningStore,
    snapshot: ScheduleSnapshot,
    entries: Map<string, ScheduledTaskEntry>,
    queues: ScheduleQueues,
    now: number,
    reason: string,
    options: RecalculateOptions
  ): SchedulingDecisionRecord[] {
    const prior = parseSavedPlan(planning.getState('latest_plan'));
    const decisions: Array<{
      at: number;
      taskId: string | null;
      kind: string;
      queue?: ScheduleBucket | string | null;
      score?: number | null;
      reason: string;
      detail?: Record<string, unknown> | null;
    }> = [];
    this.collectEntryDecisions(prior, snapshot, entries, now, decisions);
    this.collectRemovedDecisions(prior, snapshot, entries, now, decisions);
    const counts = { NOW: queues.NOW.length, NEXT: queues.NEXT.length, LATER: queues.LATER.length, BLOCKED: queues.BLOCKED.length };
    if (options.alwaysLog || decisions.length > 0) {
      const resourceSummary = snapshot.resources.notes.join('; ');
      decisions.unshift({
        at: now,
        taskId: null,
        kind: options.alwaysLog ? 'plan_recalculated' : 'plan_updated',
        queue: null,
        score: null,
        reason: `Recalculated (${reason}): NOW ${counts.NOW}, NEXT ${counts.NEXT}, LATER ${counts.LATER}, BLOCKED ${counts.BLOCKED}. Resources: ${resourceSummary}.`,
        detail: { counts, reason, resourceScore: snapshot.resources.resourceScore, resourceDefer: snapshot.resources.defer },
      });
    }
    const summary: SavedSchedulePlan = {
      savedAt: now,
      reason,
      revision: snapshot.revision,
      resourceScore: snapshot.resources.resourceScore,
      entries: Object.fromEntries(
        [...entries.values()].map((e) => [e.taskId, { bucket: e.bucket, score: e.score, bucketReason: e.bucketReason }] as const)
      ),
    };
    if (options.alwaysLog || decisions.length > 0 || !prior) {
      planning.setState('latest_plan', JSON.stringify(summary), now);
      planning.setState(
        'last_recalculation',
        JSON.stringify({ at: now, reason, revision: snapshot.revision, counts, resourceScore: snapshot.resources.resourceScore, defer: snapshot.resources.defer }),
        now
      );
    }
    return planning.recordDecisions(decisions);
  }

  private collectEntryDecisions(
    prior: SavedSchedulePlan | null,
    snapshot: ScheduleSnapshot,
    entries: Map<string, ScheduledTaskEntry>,
    now: number,
    out: Array<{ at: number; taskId: string | null; kind: string; queue?: ScheduleBucket | string | null; score?: number | null; reason: string; detail?: Record<string, unknown> | null }>
  ): void {
    for (const entry of entries.values()) {
      const prev = prior?.entries[entry.taskId];
      const detail = {
        queue: entry.bucket,
        bucketReason: entry.bucketReason,
        score: entry.score,
        hardConstraints: entry.priority.hardConstraints,
        factors: factorSummary(entry.priority),
        previous: prev ?? null,
      };
      if (!prev) {
        out.push({
          at: now,
          taskId: entry.taskId,
          kind: prior ? 'task_entered_plan' : 'task_scheduled',
          queue: entry.bucket,
          score: entry.score,
          reason: `${prior ? 'Entered schedule' : 'Scheduled'} in ${entry.bucket}: ${entry.bucketReason}`,
          detail,
        });
      } else if (prev.bucket !== entry.bucket) {
        out.push({
          at: now,
          taskId: entry.taskId,
          kind: 'bucket_changed',
          queue: entry.bucket,
          score: entry.score,
          reason: `${prev.bucket} -> ${entry.bucket}: ${entry.bucketReason}`,
          detail,
        });
      } else if (Math.abs(prev.score - entry.score) >= 0.01) {
        out.push({
          at: now,
          taskId: entry.taskId,
          kind: 'rescored',
          queue: entry.bucket,
          score: entry.score,
          reason: `Score ${prev.score} -> ${entry.score} in ${entry.bucket}: ${entry.bucketReason}`,
          detail,
        });
      } else if (prev.bucketReason !== entry.bucketReason) {
        out.push({
          at: now,
          taskId: entry.taskId,
          kind: 'reason_changed',
          queue: entry.bucket,
          score: entry.score,
          reason: `${entry.bucketReason} (score ${entry.score})`,
          detail,
        });
      }
    }
    void snapshot;
  }

  private collectRemovedDecisions(
    prior: SavedSchedulePlan | null,
    snapshot: ScheduleSnapshot,
    entries: Map<string, ScheduledTaskEntry>,
    now: number,
    out: Array<{ at: number; taskId: string | null; kind: string; queue?: ScheduleBucket | string | null; score?: number | null; reason: string; detail?: Record<string, unknown> | null }>
  ): void {
    if (!prior) return;
    for (const [taskId, prev] of Object.entries(prior.entries)) {
      if (entries.has(taskId)) continue;
      const task = snapshot.taskById.get(taskId);
      out.push({
        at: now,
        taskId,
        kind: 'task_left_schedule',
        queue: null,
        score: null,
        reason: task ? `No longer scheduled: task status is ${task.status}` : 'No longer scheduled: task no longer exists',
        detail: { previous: prev, status: task?.status ?? null },
      });
    }
  }
}
