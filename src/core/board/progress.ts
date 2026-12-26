/**
 * Master Execution Engine (P7/P8): autonomous progress reporting and adaptive estimate calibration.
 *
 * Honesty rules:
 *  - Recorded durations (`estimatedMinutes`) are estimates.
 *  - Actual durations are measured from run/task timestamps and labelled as measured.
 *  - Calibrated durations remain estimates; they are explicitly marked as adjusted history, never measurements.
 */
import type { BoardStore, TaskRecord } from './store.js';
import type { DurationSample } from './planning_store.js';
import type {
  CalibratedEstimate,
  DeadlineSource,
  DurationCalibration,
  ProgressCompletedItem,
  ProgressOpenItem,
  ProgressReport,
  ScheduleQueues,
  ScheduledTaskEntry,
} from './planning_types.js';

const MIN_READY_SAMPLES = 3;
const round2 = (n: number): number => Math.round(n * 100) / 100;

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, n) => sum + n, 0) / values.length;
}

interface RatioStats {
  sampleCount: number;
  ratio: number;
  estimateMeanMinutes: number;
  actualMeanMinutes: number;
}

function ratioStats(samples: readonly DurationSample[]): RatioStats | null {
  if (samples.length === 0) return null;
  const estimateMean = mean(samples.map((s) => s.estimateMinutes));
  const actualMean = mean(samples.map((s) => s.actualMinutes));
  const ratio = estimateMean > 0 ? actualMean / estimateMean : 1;
  return {
    sampleCount: samples.length,
    ratio: round2(ratio),
    estimateMeanMinutes: round2(estimateMean),
    actualMeanMinutes: round2(actualMean),
  };
}

/** Build duration calibration solely from measured run durations compared with recorded estimates. */
export function buildDurationCalibration(samples: readonly DurationSample[]): DurationCalibration {
  const global = ratioStats(samples);
  const byApp: DurationCalibration['byApp'] = {};
  const apps = [...new Set(samples.map((s) => s.app))];
  for (const app of apps) {
    const stats = ratioStats(samples.filter((s) => s.app === app));
    if (stats) byApp[app] = stats;
  }
  if (!global) {
    return {
      basis: 'measured_run_durations_vs_recorded_estimates',
      status: 'insufficient_data',
      sampleCount: 0,
      ratio: null,
      estimateMeanMinutes: null,
      actualMeanMinutes: null,
      meanAbsolutePercentageError: null,
      byApp: {},
      note: 'No finished runs with both a recorded estimate and measured timestamps; no calibration is applied.',
    };
  }
  const mape = mean(samples.filter((s) => s.estimateMinutes > 0).map((s) => Math.abs(s.actualMinutes - s.estimateMinutes) / s.estimateMinutes)) * 100;
  const status: DurationCalibration['status'] = samples.length >= MIN_READY_SAMPLES ? 'ready' : 'limited_data';
  return {
    basis: 'measured_run_durations_vs_recorded_estimates',
    status,
    sampleCount: samples.length,
    ratio: global.ratio,
    estimateMeanMinutes: global.estimateMeanMinutes,
    actualMeanMinutes: global.actualMeanMinutes,
    meanAbsolutePercentageError: round2(mape),
    byApp,
    note:
      status === 'ready'
        ? `Calibration ready from ${samples.length} measured run(s); ratio = measured actual / recorded estimate. Calibrated values remain estimates.`
        : `Only ${samples.length} measured run(s); calibration is limited and is not applied until at least ${MIN_READY_SAMPLES} samples exist.`,
  };
}

/** Adjust a recorded estimate using measured historical run durations. The result is still an estimate. */
export function calibrateEstimate(rawMinutes: number | null, app: string, calibration: DurationCalibration): CalibratedEstimate | null {
  if (rawMinutes === null || !Number.isFinite(rawMinutes) || rawMinutes <= 0) return null;
  const appStats = calibration.byApp[app];
  const useApp = appStats !== undefined && appStats.sampleCount >= MIN_READY_SAMPLES;
  const useGlobal = calibration.status === 'ready' && calibration.sampleCount >= MIN_READY_SAMPLES && calibration.ratio !== null;
  const ratio = useApp ? appStats.ratio : useGlobal ? calibration.ratio! : 1;
  const applied = useApp || useGlobal;
  const sampleCount = useApp ? appStats.sampleCount : useGlobal ? calibration.sampleCount : 0;
  return {
    rawEstimateMinutes: round2(rawMinutes),
    calibratedEstimateMinutes: round2(rawMinutes * ratio),
    ratio,
    sampleCount,
    applied,
    basis: 'estimate_adjusted_by_measured_history',
    disclaimer: applied
      ? 'Calibrated duration is an estimate adjusted by measured historical run durations; it is not a measurement.'
      : 'No sufficient measured history; the recorded estimate is shown unchanged and remains an estimate.',
  };
}

export interface EffectiveDeadline {
  at: number | null;
  source: DeadlineSource | null;
}

export interface ProgressReportInput {
  store: BoardStore;
  now: number;
  queues: ScheduleQueues;
  entries: ReadonlyMap<string, ScheduledTaskEntry>;
  calibration: DurationCalibration;
  effectiveDeadline: (task: TaskRecord) => EffectiveDeadline;
}

function measuredMinutes(task: TaskRecord): number | null {
  if (task.startedAt === null || task.finishedAt === null) return null;
  if (task.finishedAt < task.startedAt) return null;
  return round2((task.finishedAt - task.startedAt) / 60_000);
}

function completedItem(task: TaskRecord): ProgressCompletedItem {
  const actual = measuredMinutes(task);
  const estimate = task.estimatedMinutes;
  const comparison: ProgressCompletedItem['comparison'] =
    estimate !== null && actual !== null ? 'estimate_and_measured' : actual !== null ? 'measured_only' : 'estimate_only';
  return {
    taskId: task.id,
    title: task.title,
    finishedAt: new Date(task.finishedAt ?? task.updatedAt).toISOString(),
    estimatedMinutes: estimate,
    actualMinutes: actual,
    varianceMinutes: estimate !== null && actual !== null ? round2(actual - estimate) : null,
    comparison,
  };
}

function openItem(task: TaskRecord, entry: ScheduledTaskEntry | undefined, deadline: EffectiveDeadline, now: number): ProgressOpenItem {
  const overdueMs = deadline.at !== null && deadline.at < now ? now - deadline.at : null;
  return {
    taskId: task.id,
    title: task.title,
    status: task.status,
    bucket: entry?.bucket ?? null,
    reason: entry?.bucketReason ?? `status ${task.status}`,
    estimatedMinutes: task.estimatedMinutes,
    effectiveDeadlineAt: deadline.at !== null ? new Date(deadline.at).toISOString() : null,
    hoursOverdue: overdueMs !== null ? round2(overdueMs / 3_600_000) : null,
  };
}

/** Daily progress report: completed, unfinished, delayed, blocked, failed and the next best action. */
export function buildProgressReport(input: ProgressReportInput): ProgressReport {
  const { store, now, queues, entries, calibration, effectiveDeadline } = input;
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const since = dayStart.getTime();
  const all = store.list();
  const unfinishedTasks = all.filter((t) => !['done', 'failed', 'archived'].includes(t.status));
  const completed = all
    .filter((t) => t.status === 'done' && t.finishedAt !== null && t.finishedAt >= since && t.finishedAt <= now)
    .map(completedItem);
  const unfinished = unfinishedTasks.map((t) => openItem(t, entries.get(t.id), effectiveDeadline(t), now));
  const delayed = unfinished.filter((item) => item.hoursOverdue !== null);
  const blocked = queues.BLOCKED.map((entry) => {
    const task = store.get(entry.taskId);
    return task ? openItem(task, entry, effectiveDeadline(task), now) : null;
  }).filter((item): item is ProgressOpenItem => item !== null);
  const failed = all
    .filter((t) => t.status === 'failed' && t.finishedAt !== null && t.finishedAt >= since && t.finishedAt <= now)
    .map((t) => ({ taskId: t.id, title: t.title, finishedAt: new Date(t.finishedAt!).toISOString(), note: t.note }));
  const top = queues.NOW[0] ?? queues.NEXT[0] ?? queues.LATER[0] ?? queues.BLOCKED[0];
  return {
    generatedAt: new Date(now).toISOString(),
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    completed,
    unfinished,
    delayed,
    blocked,
    failed,
    counts: { completed: completed.length, unfinished: unfinished.length, delayed: delayed.length, blocked: blocked.length, failed: failed.length },
    nextBestAction: top ? { taskId: top.taskId, title: top.title, bucket: top.bucket, score: top.score, reason: top.bucketReason } : null,
    notes: [
      'Recorded durations are estimates. Actual minutes are measured from task started/finished timestamps.',
      calibration.status === 'ready'
        ? `Estimate calibration uses ${calibration.sampleCount} measured run(s); calibrated values remain estimates.`
        : 'Estimate calibration has insufficient measured samples; raw estimates are shown unchanged.',
      'Unfinished work is never discarded when priorities change.',
    ],
  };
}
