import { ServiceError } from '../server/initiative_service.js';
import type { Alerts } from './alerts.js';
import type { BoardLauncher } from './contracts.js';
import { claimantAlive, messageOf } from './helpers.js';
import {
  MAX_RESTART_RETRIES,
  MS_PER_HOUR,
  MS_PER_MINUTE,
  NO_DECISION_NOTE,
  RESTART_AGAIN_NOTE,
  RESTART_NOTE,
} from './limits.js';
import type { BoardStore } from './store.js';
import type { TaskRecord } from './store_types.js';

export interface BoardHousekeepingDeps {
  store: BoardStore;
  launcher: BoardLauncher;
  live: ReadonlySet<string>;
  owner: string;
  alerts?: Alerts;
  clock: () => number;
  log: (level: 'info' | 'warn', message: string) => void;
  closeRun: (taskId: string, status: string, detail: string, now: number) => void;
  notifyQueueChanged: () => void;
}

function reconcileRunningTasks(deps: BoardHousekeepingDeps, now: number): { closed: number; requeued: number } {
  let closed = 0;
  let requeued = 0;
  for (const task of deps.store.running()) {
    if (deps.live.has(task.id)) continue;
    if (task.claimedBy !== deps.owner && claimantAlive(task.claimedBy)) continue;
    const wasAutopilot = deps.store.openRun(task.id)?.trigger === 'autopilot';
    const again =
      wasAutopilot &&
      task.assignee !== null &&
      deps.store.countRunsEndedAs(task.id, 'interrupted') < MAX_RESTART_RETRIES;
    deps.closeRun(task.id, again ? 'interrupted' : 'failed', RESTART_NOTE, now);
    deps.store.releasePathLease(task.id);
    if (again) {
      requeued++;
      deps.store.update(task.id, { status: 'todo', note: RESTART_AGAIN_NOTE, finishedAt: now }, now);
    } else {
      deps.store.update(task.id, { status: 'failed', note: RESTART_NOTE, finishedAt: now }, now);
    }
    closed++;
  }
  return { closed, requeued };
}

export function reconcileBoardTasks(deps: BoardHousekeepingDeps, scope: 'all' | 'parked' = 'all'): number {
  const now = deps.clock();
  const runningRes = scope === 'all' ? reconcileRunningTasks(deps, now) : { closed: 0, requeued: 0 };
  let closed = runningRes.closed;

  for (const task of deps.store.awaitingApproval()) {
    if (deps.launcher.isActive(task.id)) continue;
    deps.store.update(task.id, { status: 'failed', note: NO_DECISION_NOTE, finishedAt: now }, now);
    closed++;
  }

  if (closed > 0) {
    const suffix = runningRes.requeued > 0 ? ` (${runningRes.requeued} put back in To Do to run again)` : '';
    deps.log('warn', `${closed} task(s) were left over from before the server restarted and were closed${suffix}`);
  }

  if (scope === 'all') {
    deps.store.abandonRunsOfIdleTasks(now);
    const activeIds = new Set(deps.store.running().map((t) => t.id));
    for (const lease of deps.store.listPathLeases()) {
      if (!activeIds.has(lease.taskId) && (lease.owner === deps.owner || !claimantAlive(lease.owner))) {
        deps.store.releasePathLease(lease.taskId);
      }
    }
  }
  if (closed > 0) deps.notifyQueueChanged();
  return closed;
}

function expireBoardApproval(deps: BoardHousekeepingDeps, task: TaskRecord, hours: number): void {
  const now = deps.clock();
  try {
    deps.launcher.cancel(task.id);
  } catch (err) {
    if (!(err instanceof ServiceError && err.status === 404)) {
      deps.log('warn', `could not discard '${task.title}' (${task.id}) after it waited ${hours} h: ${messageOf(err)}`);
      return;
    }
  }
  const note = `No decision came within ${hours} h, so the run was discarded and nothing was applied. Run it again when someone can decide.`;
  deps.closeRun(task.id, 'cancelled', note, now);
  deps.store.update(task.id, { status: 'failed', note, finishedAt: now }, now);
  deps.alerts?.resolve(`approval:${task.id}`);
  deps.alerts?.raise({
    key: `approval-expired:${task.id}`,
    kind: 'approval_expired',
    severity: 'warning',
    title: `'${task.title}' (${task.id}) was discarded: nobody decided within ${hours} h`,
    detail: 'Nothing was applied. Run it again when someone can sign it off.',
  });
  deps.log('warn', `discarded '${task.title}' (${task.id}) after waiting ${hours} h with no decision`);
  deps.notifyQueueChanged();
}

export function sweepBoardApprovals(deps: BoardHousekeepingDeps): void {
  const settings = deps.store.settings();
  const now = deps.clock();
  const reminderMs = settings.approvalReminderMinutes * MS_PER_MINUTE;
  const expiryMs = settings.approvalExpiryHours * MS_PER_HOUR;

  for (const task of deps.store.awaitingApproval()) {
    if (!deps.launcher.isActive(task.id)) continue;
    const waitedMs = now - (task.finishedAt ?? task.updatedAt);
    if (expiryMs > 0 && waitedMs >= expiryMs) {
      expireBoardApproval(deps, task, settings.approvalExpiryHours);
    } else if (reminderMs > 0) {
      const hours = Math.floor(waitedMs / MS_PER_HOUR);
      const minutes = Math.floor(waitedMs / MS_PER_MINUTE);
      deps.alerts?.raise({
        key: `approval:${task.id}`,
        kind: 'approval_waiting',
        severity: 'warning',
        title: `'${task.title}' (${task.id}) is waiting for approval`,
        detail: `Waiting ${hours >= 1 ? `${hours} h` : `${minutes} min`}.${expiryMs > 0 ? ` It is discarded after ${settings.approvalExpiryHours} h without a decision.` : ''}`,
        repeatAfterMs: reminderMs,
      });
    }
  }
}
