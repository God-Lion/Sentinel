/** Turning a finished run into where its task goes, how to say so, and the write-up a card keeps. */
import type { RunReport } from '../server/app.js';
import type { ServerEvent } from '../server/context.js';
import type { TaskRecord } from './store.js';
import type { BoardLaunchResult } from './contracts.js';
import { isProviderTrouble } from './failures.js';
import { isEnvironmentBlocked, isPolicyOrElevationBlocked } from './env_probe.js';
import { STOPPED_NOTE, MAX_ACTIVITY, MAX_STEP_SUMMARY } from './limits.js';
import { messageOf, isCancelled, clip, stringifyOutput } from './helpers.js';
import { requireChangesFor } from './defaults.js';
import type { TaskResult, TaskStatus } from './types.js';
import { SUSPENDED } from './limits.js';

type Outcome = {
  status: TaskStatus;
  note: string;
  label: string;
  result?: TaskResult;
  transient?: boolean;
  envBlocked?: boolean;
  policyBlocked?: boolean;
  emptyDiff?: boolean;
};

const REPORT_STATUS_ALIASES: Record<string, string> = {
  BLOCKED_ENV: 'BLOCKED_BY_ENVIRONMENT',
};

function normalizeReportStatus(status: string): string {
  return REPORT_STATUS_ALIASES[status] ?? status;
}

/** Where a task goes when a run ends, how to say so, and the write-up. */
export function outcomeOf(
  task: TaskRecord,
  result: BoardLaunchResult,
  startedAt: number,
  now: number,
  stopped: boolean
): Outcome {
  const waiting: TaskStatus = task.assignee ? 'todo' : 'backlog';
  if (result.error !== undefined) {
    if (stopped || isCancelled(result.error)) {
      return { status: waiting, note: STOPPED_NOTE, label: 'cancelled', result: buildResult(startedAt, now, undefined, result.events, STOPPED_NOTE) };
    }
    const envCheck = isEnvironmentBlocked(result.error);
    if (envCheck.blocked) {
      return { status: 'blocked_by_env', note: envCheck.reason, label: 'blocked_by_env', envBlocked: true, result: buildResult(startedAt, now, undefined, result.events, envCheck.reason) };
    }
    const policyCheck = isPolicyOrElevationBlocked(result.error);
    if (policyCheck.blocked) {
      return { status: 'needs_human_elevation', note: policyCheck.reason, label: 'needs_human_elevation', policyBlocked: true, result: buildResult(startedAt, now, undefined, result.events, policyCheck.reason) };
    }
    const message = messageOf(result.error);
    return { status: 'failed', note: message, label: 'failed', transient: isProviderTrouble(result.error), result: buildResult(startedAt, now, undefined, result.events, message) };
  }
  const report = result.report!;
  const built = buildResult(startedAt, now, report, result.events);
  if (stopped) return { status: waiting, note: STOPPED_NOTE, label: 'cancelled', result: built };
  switch (normalizeReportStatus(report.status)) {
    case SUSPENDED:
    case 'SUSPENDED_AWAITING_CO_CEO_DECISION':
    case 'AWAITING_APPROVAL': {
      const brief = (report as any).brief ?? (report as any).executiveBrief;
      const role = brief?.approverRole;
      const defaultWaiting = role ? `Waiting for ${role} sign-off.` : 'Waiting for approval.';
      return {
        status: 'awaiting_approval',
        note: String(brief?.actionRequired ?? brief?.summary ?? defaultWaiting),
        label: 'suspended',
        result: built,
      };
    }
    case 'REJECTED':
    case 'REJECTED_BY_APPROVER':
    case 'REJECTED_BY_REVIEWER':
    case 'GATE_REJECTED':
    case 'REJECTED_BY_CO_CEO': {
      const role = (report as any).brief?.approverRole ?? (report as any).executiveBrief?.approverRole;
      const note = role ? `Vetoed by ${role}.` : 'Vetoed by reviewer.';
      return { status: 'failed', note, label: 'rejected', result: built };
    }
    case 'BLOCKED_BY_ENVIRONMENT': {
      const note = String(report.summary ?? 'Blocked by missing or unhealthy local environment dependency.');
      return { status: 'blocked_by_env', note, label: 'blocked_by_env', envBlocked: true, result: built };
    }
    case 'NEEDS_HUMAN_ELEVATION': {
      const note = String(report.summary ?? 'Blocked by Zero-Trust policy; requires human elevation.');
      return { status: 'needs_human_elevation', note, label: 'needs_human_elevation', policyBlocked: true, result: built };
    }
    case 'FAILED_EXECUTION': {
      const envCheck = isEnvironmentBlocked(undefined, report);
      if (envCheck.blocked) {
        return { status: 'blocked_by_env', note: envCheck.reason, label: 'blocked_by_env', envBlocked: true, result: built };
      }
      const policyCheck = isPolicyOrElevationBlocked(undefined, report);
      if (policyCheck.blocked) {
        return { status: 'needs_human_elevation', note: policyCheck.reason, label: 'needs_human_elevation', policyBlocked: true, result: built };
      }
      return { status: 'failed', note: String(report.summary ?? 'The run failed.'), label: 'failed', result: built };
    }
    default:
      return finishedOutcome(task, report, built);
  }
}

/**
 * A run that finished without an error: done unless the task requires code changes and the run changed nothing.
 * Even if an older run path let the gate pass, such a task cannot be marked done with no files to show for it.
 */
function finishedOutcome(task: TaskRecord, report: RunReport, built: TaskResult): Outcome {
  const mutated = Array.isArray(report.mutatedFiles) ? report.mutatedFiles : undefined;
  if (requireChangesFor(task) && mutated && mutated.length === 0) {
    return {
      status: 'failed',
      note: 'No files were changed, but this task requires code changes. Its scope needs a person.',
      label: 'empty_diff',
      emptyDiff: true,
      result: built,
    };
  }
  return { status: 'done', note: String(report.summary ?? ''), label: 'completed', result: built };
}

/** The write-up a card keeps: the report's deliverables, and the steps and activity the run's events show. */
export function buildResult(startedAt: number, finishedAt: number, report: RunReport | undefined, events: BoardLaunchResult['events'], fallbackSummary = ''): TaskResult {
  const r = (report ?? {}) as RunReport & Record<string, any>;

  const steps = new Map<string, TaskResult['steps'][number]>();
  for (const { event } of events) {
    if (event.type !== 'node') continue;
    const status = event.status === 'started' ? 'running' : event.status;
    const step = steps.get(event.name) ?? { id: event.name, name: event.name, status };
    step.status = status;
    if (event.summary) step.outputSummary = clip(event.summary, MAX_STEP_SUMMARY);
    steps.set(event.name, step);
  }

  const activity = events
    .filter((e): e is { at: number; event: Extract<ServerEvent, { type: 'log' }> } => e.event.type === 'log')
    .slice(-MAX_ACTIVITY)
    .map(({ at, event }, i) => ({
      id: `${at}-${i}`,
      timestamp: new Date(at).toLocaleTimeString(),
      level: event.level,
      component: event.component,
      message: clip(event.message, 600),
    }));

  return {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    summary: String(r.summary ?? fallbackSummary),
    brief: r.executiveBrief,
    prd: r.prd,
    architectureSpec: r.architectureSpec,
    design: r.uiUxDeliverable,
    qualityGate: r.qualityGateResult,
    audit: r.auditRecord,
    mutatedFiles: Array.isArray(r.mutatedFiles) ? r.mutatedFiles : [],
    pullRequest: r.pullRequest,
    claudeCodeOutput: stringifyOutput(r.claudeCodeOutput),
    steps: [...steps.values()],
    activity,
  };
}
