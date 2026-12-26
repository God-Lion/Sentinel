/**
 * Master Execution Engine (P5): resource context and demand estimates.
 *
 * Resource availability is computed from measurements already recorded by the board (running task count,
 * recorded daily spend/limit) plus optional caller-provided pressure hints. Demand numbers are rough estimates
 * from task fields; they are never measurements and never reservations.
 */
import type { BoardSettings } from './types.js';
import type { TaskRecord } from './store.js';
import { clampMaxConcurrent } from './concurrency.js';
import type { ResourceContext, ResourceDemandEstimate, VramPressureLevel } from './planning_types.js';

export const DEFAULT_DAILY_CAPACITY_MINUTES = 480;

export interface ExternalResourceHints {
  vramPressure?: VramPressureLevel;
  externalDeferReason?: string | null;
  emergency?: boolean;
  dailyCapacityMinutes?: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function vramScore(pressure: VramPressureLevel): number {
  if (pressure === 'elevated') return 60;
  if (pressure === 'high') return 20;
  return 100;
}

/** Builds the resource availability snapshot used by the priority engine and queue classification. */
export function buildResourceContext(
  settings: BoardSettings,
  now: number,
  running: readonly TaskRecord[],
  dailyLimitUsd: number,
  spentTodayUsd: number,
  hints: ExternalResourceHints = {}
): ResourceContext {
  const maxConcurrent = clampMaxConcurrent(settings.maxConcurrentTasks);
  const runningCount = running.length;
  const slotsAvailable = Math.max(0, maxConcurrent - runningCount);
  const limit = Number.isFinite(dailyLimitUsd) ? Math.max(0, dailyLimitUsd) : 0;
  const spent = Number.isFinite(spentTodayUsd) ? Math.max(0, spentTodayUsd) : 0;
  const remaining = Math.max(0, limit - spent);
  const budgetExhausted = spent >= limit;
  const vramPressure: VramPressureLevel = hints.vramPressure ?? 'normal';
  const externalDeferReason = hints.externalDeferReason?.trim() || null;
  const emergency = hints.emergency === true;

  const budgetScore = limit > 0 ? clamp((remaining / limit) * 100, 0, 100) : 0;
  const slotScore = slotsAvailable > 0 ? 100 : 0;
  const vramPart = vramScore(vramPressure);
  let resourceScore = round2(0.5 * budgetScore + 0.3 * slotScore + 0.2 * vramPart);
  if (externalDeferReason) resourceScore = 0;
  else if (vramPressure === 'high') resourceScore = Math.min(resourceScore, 20);
  if (budgetExhausted && !externalDeferReason) resourceScore = Math.min(resourceScore, 20);

  const defer = slotsAvailable === 0 || budgetExhausted || externalDeferReason !== null || vramPressure === 'high';
  const notes: string[] = [
    `concurrency: ${runningCount} running, ${slotsAvailable} slot(s) free (limit ${maxConcurrent})`,
    `daily budget: $${round2(spent)} recorded spent of $${round2(limit)} limit ($${round2(remaining)} remaining)`,
    hints.vramPressure
      ? `vram pressure: ${vramPressure} (reported by caller)`
      : 'vram pressure: not probed by caller (treated as normal)',
  ];
  if (externalDeferReason) notes.push(`external deferral: ${externalDeferReason}`);
  if (emergency) notes.push('emergency declared: scheduler recalculation requested');

  return {
    at: new Date(now).toISOString(),
    maxConcurrent,
    runningCount,
    slotsAvailable,
    dailyBudgetLimitUsd: round2(limit),
    spentTodayUsd: round2(spent),
    dailyBudgetRemainingUsd: round2(remaining),
    dailyBudgetExhausted: budgetExhausted,
    vramPressure,
    externalDeferReason,
    emergency,
    resourceScore,
    defer,
    notes,
  };
}

/** Human-readable reasons why ready work is deferred for resources right now. */
export function resourceDeferReasons(resources: ResourceContext): string[] {
  const reasons: string[] = [];
  if (resources.slotsAvailable === 0) reasons.push(`no free execution slots (${resources.runningCount}/${resources.maxConcurrent} running)`);
  if (resources.dailyBudgetExhausted) reasons.push(`daily budget exhausted ($${resources.spentTodayUsd} of $${resources.dailyBudgetLimitUsd})`);
  if (resources.externalDeferReason) reasons.push(resources.externalDeferReason);
  if (resources.vramPressure === 'high') reasons.push('VRAM pressure high');
  return reasons;
}

/**
 * Rough demand estimate for one task. Deterministic and clearly labelled as a heuristic estimate.
 * It is not a measurement and not a reservation.
 */
export function estimateResourceDemand(task: TaskRecord): ResourceDemandEstimate {
  const cpuUnits = task.assignee?.kind === 'team' ? 2 : task.assignee?.kind === 'agent' ? 1 : 0.5;
  const minutes = task.estimatedMinutes;
  const gpuUnits = minutes !== null && Number.isFinite(minutes) && minutes >= 30 ? round2(clamp(minutes / 240, 0.1, 0.5)) : 0;
  const ramMb = Math.round(512 * cpuUnits + (gpuUnits > 0 ? 1024 : 0));
  const modelClass: ResourceDemandEstimate['modelClass'] =
    minutes === null ? 'unknown' : task.highImpact ? 'frontier' : 'local_slm';
  return {
    taskId: task.id,
    basis: 'heuristic_estimate_from_task_fields',
    estimatedMinutes: minutes,
    cpuUnits,
    gpuUnits,
    ramMb,
    modelClass,
    caveat: 'Rough heuristic from task fields (assignee, recorded estimate, impact); not a measurement or reservation.',
  };
}
