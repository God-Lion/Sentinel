import { runUsageDetailOf } from '../server/initiative_service.js';
import type { Alerts } from './alerts.js';
import type { BoardLaunchResult, SettledEvent } from './contracts.js';
import { isZeroDiffFailure } from './defaults.js';
import { deadlineNote } from './limits.js';
import { outcomeOf } from './outcome.js';
import { raiseApprovalWaitingAlert, raiseEnvBlockedAlert } from './service_ops.js';
import type { BoardStore } from './store.js';
import type { TaskRecord } from './store_types.js';
import { runCostUsd } from './views.js';

export function raiseBoardDeadlineAlert(alerts: Alerts | undefined, task: TaskRecord, minutes: number): void {
  alerts?.raise({
    key: `run-deadline:${task.id}`,
    kind: 'run_deadline',
    severity: 'warning',
    title: `'${task.title}' (${task.id}) was stopped: it ran past ${minutes} min`,
    detail: 'Its changes were rolled back. Look at what it was doing before running it again.',
  });
}

export interface BoardSettleDeps {
  store: BoardStore;
  stopping: Set<string>;
  timedOut: Set<string>;
  alerts?: Alerts;
  clock: () => number;
  artifactsOf: (id: string) => Promise<string[]>;
  retryAfterProviderTrouble: (id: string, reason: string) => string | undefined;
  raiseDeadlineAlert: (task: TaskRecord, minutes: number) => void;
  safeReleasePathLease: (id: string) => void;
  notifySettled: (event: SettledEvent) => void;
  flushProposals: (parentId: string, runId: number, keep: boolean) => void;
  deriveFollowUps: (
    id: string,
    runId: number,
    startedAt: number,
    outcome: 'completed' | 'failed',
    report: BoardLaunchResult['report']
  ) => Promise<void>;
  log: (level: 'info' | 'warn', message: string) => void;
}

export async function settleBoardRun(
  deps: BoardSettleDeps,
  id: string,
  runId: number,
  startedAt: number,
  result: BoardLaunchResult
): Promise<void> {
  const task = deps.store.get(id);
  const now = deps.clock();
  if (!task || task.status !== 'running' || deps.store.openRun(id)?.id !== runId) return;

  const usage = result.report?.usage ?? runUsageDetailOf(result.error);
  const tokens = usage?.totalTokens ?? 0;
  const costUsd = runCostUsd(usage, deps.store.settings().usdPerMillionTokens);
  const stopped = deps.stopping.delete(id);
  const pastDeadline = deps.timedOut.delete(id);
  let done = outcomeOf(task, result, startedAt, now, stopped);
  if (pastDeadline && done.label === 'cancelled') {
    const minutes = deps.store.settings().runDeadlineMinutes;
    done = { ...done, status: 'failed', label: 'failed', note: deadlineNote(minutes) };
    deps.raiseDeadlineAlert(task, minutes);
  }
  const trigger = deps.store.runsOf(id).find((r) => r.id === runId)?.trigger ?? 'human';
  const retry =
    done.transient && trigger === 'autopilot' && task.assignee !== null
      ? deps.retryAfterProviderTrouble(id, done.note)
      : undefined;
  if (retry) done = { ...done, status: 'todo', note: retry };

  deps.store.finishRun(runId, {
    status: done.transient ? 'transient' : done.envBlocked ? 'blocked_by_env' : done.label,
    tokens,
    costUsd,
    finishedAt: now,
    detail: done.note,
  });
  deps.store.addSpend(id, tokens, costUsd, now);

  let artifactIds = task.artifactIds;
  try {
    artifactIds = [...new Set([...task.artifactIds, ...(await deps.artifactsOf(id))])];
  } catch {
    // Best effort: the run's outcome never depends on linking its artifacts
  }
  deps.store.update(id, { status: done.status, note: done.note, result: done.result, artifactIds, finishedAt: now }, deps.clock());
  deps.safeReleasePathLease(id);

  if (done.envBlocked) raiseEnvBlockedAlert(deps.alerts, task, done.note);
  else deps.alerts?.resolve(`env-blocked:${id}`);

  if (done.status === 'awaiting_approval') {
    const reminderMin = deps.store.settings().approvalReminderMinutes;
    if (reminderMin > 0) raiseApprovalWaitingAlert(deps.alerts, task, done.note, reminderMin);
  } else {
    deps.alerts?.resolve(`approval:${id}`);
  }

  deps.log(done.label === 'failed' ? 'warn' : 'info', `'${task.title}' (${id}) ${done.label}`);
  deps.notifySettled({
    taskId: id,
    outcome: done.label,
    trigger,
    transient: done.transient === true,
    ...(done.envBlocked && { envBlocked: true }),
  });

  await handlePostSettleFollowUps(deps, id, runId, startedAt, task, done.label, result);
}

async function handlePostSettleFollowUps(
  deps: BoardSettleDeps,
  id: string,
  runId: number,
  startedAt: number,
  task: TaskRecord,
  label: string,
  result: BoardLaunchResult
): Promise<void> {
  const ranToAnEnd = result.error === undefined && (label === 'completed' || label === 'failed');
  const zeroDiffFailure =
    isZeroDiffFailure(result.report) ||
    (label === 'failed' && Array.isArray(result.report?.mutatedFiles) && result.report.mutatedFiles.length === 0);
  deps.flushProposals(id, runId, ranToAnEnd && !zeroDiffFailure);
  if (!ranToAnEnd) return;
  if (zeroDiffFailure) {
    deps.log('warn', `no follow-up work derived for '${task.title}' (${id}): the run changed no files, so its scope needs a person.`);
    return;
  }
  await deps.deriveFollowUps(id, runId, startedAt, label === 'completed' ? 'completed' : 'failed', result.report);
}
