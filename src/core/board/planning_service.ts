/**
 * Master Execution Engine public service (P1-P8): a thin, validated front over the planning store,
 * the dependency DAG, the 6-factor priority engine and the NOW/NEXT/LATER/BLOCKED scheduler.
 *
 * It advises the board; it never starts, approves or authorizes work itself. Every mutation that can
 * change scheduling records a recalculation so the reason for each queue change is kept in board.db.
 */
import { ServiceError } from '../server/initiative_service.js';
import type { BoardStore } from './store.js';
import { asRecord } from './helpers.js';
import { priorityOf, textOf } from './input.js';
import { planningStoreView } from './planning_views.js';
import type {
  BoardMilestone,
  BoardMilestoneEdit,
  BoardProject,
  BoardProjectEdit,
  BoardTaskDependency,
  DailyPlan,
  DurationCalibration,
  MilestoneStatus,
  NewBoardMilestone,
  NewBoardProject,
  PriorityWeights,
  ProgressReport,
  ProjectStatus,
  SchedulePlan,
  SchedulingDecisionRecord,
  TopologicalOrderResult,
} from './planning_types.js';
import { MILESTONE_STATUSES, PROJECT_STATUSES } from './planning_types.js';
import type { ProjectPatch, MilestonePatch } from './planning_store.js';
import { ScheduleEngine, type RecalculateOptions } from './scheduling.js';
import { parseDateInput } from './planning_fields.js';
import { buildDurationCalibration } from './progress.js';

const MAX_TEXT = 4000;
const QUIET_RECALC_REASONS = new Set(['autopilot_tick', 'queue_changed', 'task_settled', 'progress_report', 'read_only_view']);
const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface BoardExecutionServiceOptions {
  store: BoardStore;
  clock?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
  weights?: Partial<PriorityWeights>;
  dailyCapacityMinutes?: number;
}

export interface ScheduleRequest extends RecalculateOptions {
  reason?: string;
  now?: number;
}

function requiredText(raw: unknown, field: string, max = MAX_TEXT): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new ServiceError(400, `${field} is required`);
  const value = raw.trim();
  if (value.length > max) throw new ServiceError(400, `${field} is longer than ${max} characters`);
  return value;
}

function optionalText(raw: unknown, field: string, max = MAX_TEXT): string | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new ServiceError(400, `${field} must be a string`);
  if (raw.length > max) throw new ServiceError(400, `${field} is longer than ${max} characters`);
  return raw.trim();
}

function projectStatusOf(raw: unknown): ProjectStatus {
  if (typeof raw !== 'string' || !PROJECT_STATUSES.includes(raw as ProjectStatus)) {
    throw new ServiceError(400, `status must be one of ${PROJECT_STATUSES.join(', ')}`);
  }
  return raw as ProjectStatus;
}

function milestoneStatusOf(raw: unknown): MilestoneStatus {
  if (typeof raw !== 'string' || !MILESTONE_STATUSES.includes(raw as MilestoneStatus)) {
    throw new ServiceError(400, `status must be one of ${MILESTONE_STATUSES.join(', ')}`);
  }
  return raw as MilestoneStatus;
}

function priorityTier(raw: unknown): number {
  return raw === undefined ? 1 : priorityOf(raw);
}

function capacityOf(raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 1440) {
    throw new ServiceError(400, 'dailyCapacityMinutes must be a number above 0 and at most 1440');
  }
  return round2(raw);
}

function vramPressureOf(raw: unknown): 'normal' | 'elevated' | 'high' | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'normal' && raw !== 'elevated' && raw !== 'high') {
    throw new ServiceError(400, "vramPressure must be 'normal', 'elevated' or 'high'");
  }
  return raw;
}

function requestOptions(body: Record<string, unknown>, fallbackCapacity: number): ScheduleRequest {
  const options: ScheduleRequest = {};
  if (body.reason !== undefined) options.reason = requiredText(body.reason, 'reason', 200);
  if (body.persist !== undefined) options.persist = body.persist === true;
  if (body.alwaysLog !== undefined) options.alwaysLog = body.alwaysLog === true;
  if (body.emergency !== undefined) options.emergency = body.emergency === true;
  if (body.externalDeferReason !== undefined) options.externalDeferReason = optionalText(body.externalDeferReason, 'externalDeferReason', 500) || null;
  if (body.vramPressure !== undefined) options.vramPressure = vramPressureOf(body.vramPressure);
  if (body.dailyCapacityMinutes !== undefined) options.dailyCapacityMinutes = capacityOf(body.dailyCapacityMinutes, fallbackCapacity);
  return options;
}

export class BoardExecutionService {
  private readonly store: BoardStore;
  private readonly engine: ScheduleEngine;
  private readonly dailyCapacityMinutes: number;
  private readonly log: (level: 'info' | 'warn', message: string) => void;

  constructor(options: BoardExecutionServiceOptions) {
    this.store = options.store;
    this.log = options.log ?? (() => undefined);
    this.dailyCapacityMinutes = options.dailyCapacityMinutes ?? 480;
    this.engine = new ScheduleEngine({
      store: options.store,
      clock: options.clock,
      weights: options.weights,
      dailyCapacityMinutes: this.dailyCapacityMinutes,
      log: this.log,
    });
  }

  private get clockNow(): number {
    return this.engine.now();
  }

  // ---- P1: projects ----

  projects(app?: string): BoardProject[] {
    return this.store.planning().listProjects(app).map((p) => planningStoreView.project(p));
  }

  getProject(id: string): BoardProject {
    const project = this.store.planning().getProject(id);
    if (!project) throw new ServiceError(404, `Unknown project '${id}'`);
    return planningStoreView.project(project);
  }

  createProject(app: string, raw: unknown): BoardProject {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const objective = requiredText(body.objective, 'objective');
    const title = optionalText(body.title, 'title', 240) || (objective.length > 120 ? `${objective.slice(0, 117)}...` : objective);
    const goalId = body.goalId === undefined || body.goalId === null || body.goalId === '' ? null : requiredText(body.goalId, 'goalId', 120);
    if (goalId !== null && !this.store.getGoal(goalId)) throw new ServiceError(400, `Unknown goal '${goalId}'`);
    const status = body.status === undefined ? 'active' : projectStatusOf(body.status);
    if (status !== 'active' && status !== 'paused') throw new ServiceError(400, "A new project may be 'active' or 'paused'");
    const created = this.store.planning().insertProject(
      {
        app,
        goalId,
        title,
        objective,
        status,
        priority: priorityTier(body.priority),
        dueAt: body.dueAt === undefined ? null : parseDateInput(body.dueAt, 'dueAt'),
      },
      this.clockNow
    );
    this.recalculateSafely('project_added');
    return planningStoreView.project(created);
  }

  updateProject(id: string, raw: unknown): BoardProject {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const patch: ProjectPatch = {};
    if (body.title !== undefined) patch.title = requiredText(body.title, 'title', 240);
    if (body.objective !== undefined) patch.objective = requiredText(body.objective, 'objective');
    if (body.status !== undefined) patch.status = projectStatusOf(body.status);
    if (body.priority !== undefined) patch.priority = priorityOf(body.priority);
    if (body.dueAt !== undefined) patch.dueAt = parseDateInput(body.dueAt, 'dueAt');
    if (body.goalId !== undefined) {
      const goalId = body.goalId === null || body.goalId === '' ? null : requiredText(body.goalId, 'goalId', 120);
      if (goalId !== null && !this.store.getGoal(goalId)) throw new ServiceError(400, `Unknown goal '${goalId}'`);
      patch.goalId = goalId;
    }
    const updated = this.store.planning().updateProject(id, patch, this.clockNow);
    if (!updated) throw new ServiceError(404, `Unknown project '${id}'`);
    this.recalculateSafely('project_updated');
    return planningStoreView.project(updated);
  }

  removeProject(id: string): void {
    if (!this.store.planning().deleteProject(id, this.clockNow)) throw new ServiceError(404, `Unknown project '${id}'`);
    this.recalculateSafely('project_removed');
  }

  // ---- P1: milestones ----

  milestones(projectId?: string): BoardMilestone[] {
    return this.store.planning().listMilestones(projectId).map((m) => planningStoreView.milestone(m));
  }

  getMilestone(id: string): BoardMilestone {
    const milestone = this.store.planning().getMilestone(id);
    if (!milestone) throw new ServiceError(404, `Unknown milestone '${id}'`);
    return planningStoreView.milestone(milestone);
  }

  createMilestone(raw: unknown): BoardMilestone {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const projectId = requiredText(body.projectId, 'projectId', 120);
    const title = requiredText(body.title, 'title', 240);
    const status = body.status === undefined ? 'pending' : milestoneStatusOf(body.status);
    if (status !== 'pending' && status !== 'active') throw new ServiceError(400, "A new milestone may be 'pending' or 'active'");
    const created = this.store.planning().insertMilestone(
      {
        projectId,
        title,
        description: optionalText(body.description, 'description') ?? '',
        status,
        dueAt: body.dueAt === undefined ? null : parseDateInput(body.dueAt, 'dueAt'),
      },
      this.clockNow
    );
    this.recalculateSafely('milestone_added');
    return planningStoreView.milestone(created);
  }

  updateMilestone(id: string, raw: unknown): BoardMilestone {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const patch: MilestonePatch = {};
    if (body.title !== undefined) patch.title = requiredText(body.title, 'title', 240);
    if (body.description !== undefined) patch.description = optionalText(body.description, 'description') ?? '';
    if (body.status !== undefined) patch.status = milestoneStatusOf(body.status);
    if (body.dueAt !== undefined) patch.dueAt = parseDateInput(body.dueAt, 'dueAt');
    const updated = this.store.planning().updateMilestone(id, patch, this.clockNow);
    if (!updated) throw new ServiceError(404, `Unknown milestone '${id}'`);
    this.recalculateSafely('milestone_updated');
    return planningStoreView.milestone(updated);
  }

  removeMilestone(id: string): void {
    if (!this.store.planning().deleteMilestone(id, this.clockNow)) throw new ServiceError(404, `Unknown milestone '${id}'`);
    this.recalculateSafely('milestone_removed');
  }

  // ---- P2: dependency DAG ----

  dependencies(): BoardTaskDependency[] {
    return this.store.planning().listDependencies().map((d) => planningStoreView.dependency(d));
  }

  addDependency(taskId: string, raw: unknown): { dependency: BoardTaskDependency; created: boolean } {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const prerequisite = body.dependsOnTaskId ?? body.dependsOn;
    if (typeof prerequisite !== 'string' || !prerequisite.trim()) throw new ServiceError(400, 'dependsOnTaskId is required');
    const existing = this.store.planning().dependenciesOf(taskId).some((d) => d.dependsOnTaskId === prerequisite.trim());
    const edge = this.store.planning().addDependency(taskId, prerequisite.trim(), this.clockNow);
    if (!existing) this.recalculateSafely('dependency_added');
    return { dependency: planningStoreView.dependency(edge), created: !existing };
  }

  removeDependency(taskId: string, dependsOnTaskId: string): void {
    if (!this.store.planning().removeDependency(taskId, dependsOnTaskId)) {
      throw new ServiceError(404, `No dependency '${taskId}' -> '${dependsOnTaskId}'`);
    }
    this.recalculateSafely('dependency_removed');
  }

  topologicalOrder(taskIds?: readonly string[]): TopologicalOrderResult {
    return this.store.planning().topologicalOrder(taskIds);
  }

  // ---- P3-P8: schedule, plans, progress, calibration ----

  private engineOptionsFor(request: ScheduleRequest): { now: number; reason: string; options: RecalculateOptions } {
    const now = typeof request.now === 'number' && Number.isFinite(request.now) ? Math.round(request.now) : this.clockNow;
    const options: RecalculateOptions = {
      vramPressure: request.vramPressure,
      externalDeferReason: request.externalDeferReason,
      emergency: request.emergency,
      dailyCapacityMinutes: request.dailyCapacityMinutes === undefined ? this.dailyCapacityMinutes : capacityOf(request.dailyCapacityMinutes, this.dailyCapacityMinutes),
      persist: request.persist,
      alwaysLog: request.alwaysLog,
    };
    return { now, reason: request.reason ?? 'manual_request', options };
  }

  /** Recalculates the schedule now and returns the full plan (fresh tap of the advisory board). */
  recalculate(reason: string, request: RecalculateOptions = {}): SchedulePlan {
    const { now, options } = this.engineOptionsFor({ ...request, reason });
    if (options.alwaysLog === undefined && !QUIET_RECALC_REASONS.has(reason)) options.alwaysLog = true;
    const plan = this.engine.recalculate(now, reason, options);
    if (options.persist !== false) {
      for (const decision of plan.decisions) {
        if (decision.queue === 'BLOCKED' || decision.kind === 'bucket_changed') {
          this.log('info', `[schedule] ${decision.reason}`);
        }
      }
    }
    return plan;
  }

  /** Automatic recalculation after a board mutation: a failure is logged and never breaks the mutation. */
  recalculateSafely(reason: string, request: RecalculateOptions = {}): SchedulePlan | null {
    try {
      return this.recalculate(reason, request);
    } catch (err) {
      this.log('warn', `schedule recalculation after ${reason} failed: ${(err as { message?: string })?.message ?? String(err)}`);
      return null;
    }
  }

  schedule(raw?: unknown): SchedulePlan {
    const body = raw === undefined || raw === null ? {} : asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const request = requestOptions(body, this.dailyCapacityMinutes);
    const plan = this.recalculate(request.reason ?? 'manual_request', {
      ...request,
      alwaysLog: request.alwaysLog ?? true,
      persist: request.persist ?? true,
    });
    return plan;
  }

  /** Read-only view of the current schedule; does not write plan state or decision log entries. */
  viewSchedule(raw?: unknown): SchedulePlan {
    const body = raw === undefined || raw === null ? {} : asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const request = requestOptions(body, this.dailyCapacityMinutes);
    return this.recalculate(request.reason ?? 'read_only_view', {
      ...request,
      alwaysLog: false,
      persist: false,
    });
  }

  dailyPlan(raw?: unknown): DailyPlan {
    return this.schedule(raw).daily;
  }

  weeklyPlan(raw?: unknown): SchedulePlan['weekly'] {
    return this.schedule(raw).weekly;
  }

  progress(): ProgressReport {
    const plan = this.engine.recalculate(this.clockNow, 'progress_report', { persist: false, alwaysLog: false });
    return plan.progress;
  }

  durationCalibration(): DurationCalibration {
    return buildDurationCalibration(this.store.planning().durationSamples());
  }

  recentDecisions(limit = 100, taskId?: string): SchedulingDecisionRecord[] {
    return this.engine.recentDecisions(limit, taskId);
  }

  /** Record an external scheduling event (e.g. emergency declared) in the decision log. */
  recordEmergency(reason: string, detail?: Record<string, unknown>): SchedulePlan {
    const now = this.clockNow;
    this.store.planning().recordDecisions([
      {
        at: now,
        taskId: null,
        kind: 'emergency_declared',
        queue: null,
        score: null,
        reason: reason.slice(0, 1000),
        detail: detail ?? null,
      },
    ]);
    return this.recalculate(`emergency:${reason}`, { emergency: true, alwaysLog: true });
  }
}

export { textOf as planningFieldText };
