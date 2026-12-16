/**
 * Work that takes a while does not hold the conversation. A task is given a short time in the foreground; if the profile has not
 * answered by then it is moved to the background, the assistant tells the owner it is working on it, and the owner is notified when
 * the answer is ready (or when it needs them, or has failed).
 *
 * Every task is recorded in the ledger (`task_ledger.ts`) as it starts, so a restart does not lose it:
 *   - what was queued or running is run again if that is safe (the profile is not sensitive, and it has not already been tried too
 *     often), and otherwise marked interrupted and the owner told, because a half-done change in a sensitive profile must not be
 *     redone without someone looking;
 *   - what finished while nobody was listening is announced now.
 *
 * Notifications go through a `Notifier`: `alertsNotifier` sends them through the board's alerts (the log, and the webhook set in
 * `PIPELINE_ALERT_WEBHOOK`). Only the profile, the task title and a short outcome are sent, never a result's content.
 */
import type { AlertInput } from '../board/alerts.js';
import type { AuditSink } from './audit.js';
import type { A2ADispatcher, SendOptions } from './dispatcher.js';
import type { CapabilityRegistry } from './registry.js';
import { isRunnable, type TaskLedger, type TaskRecord, type TaskState } from './task_ledger.js';
import { replyFailure, type A2AMessage, type A2ATaskMessage } from './types.js';

export type NoticeOutcome = 'succeeded' | 'needs_input' | 'failed' | 'interrupted';

export interface Notice {
  task_id: string;
  trace_id: string;
  profile: string;
  outcome: NoticeOutcome;
  /** What the task was, in a few words. */
  title: string;
  /** How it ended, in a sentence. */
  detail: string;
}

export type Notifier = (notice: Notice) => void;

/** A notifier that raises the notice as an alert on the board's alerts. */
export function alertsNotifier(alerts: { raise(input: AlertInput): boolean }): Notifier {
  return (notice) => {
    alerts.raise({
      key: `delegation:${notice.task_id}`,
      kind: notice.outcome === 'succeeded' ? 'delegation_done' : notice.outcome === 'needs_input' ? 'delegation_needs_input' : 'delegation_failed',
      severity: notice.outcome === 'succeeded' ? 'info' : 'warning',
      title: `${notice.profile}: ${notice.title}`,
      detail: notice.detail,
    });
  };
}

export type DetachResult =
  | { kind: 'reply'; reply: A2AMessage }
  | { kind: 'background'; task_id: string; trace_id: string; profile: string };

export interface BackgroundOptions {
  dispatcher: Pick<A2ADispatcher, 'send'> & Partial<Pick<A2ADispatcher, 'cancel' | 'cancelParked'>>;
  ledger: TaskLedger;
  notify?: Notifier;
  registry: () => CapabilityRegistry;
  audit?: AuditSink;
  /** Runs a task may have had before a restart stops it being run again on its own. Default 2. */
  maxRecoveryAttempts?: number;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class BackgroundRunner {
  private readonly inflight = new Map<string, Promise<A2AMessage>>();
  /** Tasks whose answer nobody is waiting for any more: finishing one is announced. */
  private readonly detached = new Set<string>();
  /** Tasks the owner has cancelled that have not finished stopping yet. */
  private readonly cancelling = new Set<string>();
  private readonly maxRecoveryAttempts: number;

  constructor(private readonly options: BackgroundOptions) {
    this.maxRecoveryAttempts = options.maxRecoveryAttempts ?? 2;
  }

  private note(task: A2ATaskMessage, reason: string, detail?: Record<string, unknown>): void {
    this.options.audit?.record({ trace_id: task.trace_id, task_id: task.task_id, kind: 'background', actor: 'assistant', target: task.recipient, reason, detail });
  }

  private launch(task: A2ATaskMessage, sendOptions?: SendOptions): Promise<A2AMessage> {
    const { ledger } = this.options;
    ledger.create(task);
    ledger.markRunning(task.task_id);
    const promise = (async (): Promise<A2AMessage> => {
      let reply: A2AMessage;
      try {
        reply = await this.options.dispatcher.send(task, sendOptions);
      } catch (err) {
        // `send` does not throw; a bug in it must still end the task instead of leaving it "running" forever
        reply = replyFailure(task, 'internal', `the assistant failed while delegating: ${err instanceof Error ? err.message : String(err)}`, true);
      }
      const state = ledger.complete(task.task_id, reply);
      this.inflight.delete(task.task_id);
      this.cancelling.delete(task.task_id);
      // The owner stopped it themselves: there is nothing to tell them
      if (state === 'cancelled') ledger.markNotified(task.task_id);
      else if (this.detached.has(task.task_id)) this.announce(task, reply, state === 'waiting' ? 'needs_input' : state === 'succeeded' ? 'succeeded' : 'failed');
      return reply;
    })();
    this.inflight.set(task.task_id, promise);
    return promise;
  }

  /**
   * Starts a task and waits up to `foregroundMs` for the answer. If it comes, it is returned. If not, the task carries on in the
   * background and the caller gets a handle to say so; the owner is notified when it ends.
   */
  async runOrDetach(task: A2ATaskMessage, options: { foregroundMs: number } & SendOptions): Promise<DetachResult> {
    const promise = this.launch(task, { fresh: options.fresh });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), options.foregroundMs);
    });
    const winner = await Promise.race([promise, late]);
    clearTimeout(timer);
    if (winner !== 'late') return { kind: 'reply', reply: winner };

    this.detached.add(task.task_id);
    this.options.ledger.markBackground(task.task_id);
    this.note(task, 'moved to the background', { after_ms: options.foregroundMs });
    // It may have ended between the timer and here, before it was marked as detached: say so now
    if (!this.inflight.has(task.task_id)) {
      const record = this.options.ledger.get(task.task_id);
      if (record?.reply && !record.notified) this.announce(task, record.reply, record.state === 'waiting' ? 'needs_input' : record.state === 'succeeded' ? 'succeeded' : 'failed');
    }
    return { kind: 'background', task_id: task.task_id, trace_id: task.trace_id, profile: task.recipient };
  }

  private announce(task: A2ATaskMessage, reply: A2AMessage | undefined, outcome: NoticeOutcome): void {
    const title = clip(task.payload.instruction.replace(/\s+/g, ' ').trim(), 80);
    let detail: string;
    if (!reply) detail = 'The assistant was restarted while this was running, and it could not safely be run again. Please ask again if you still need it.';
    else if (reply.kind === 'result') detail = reply.payload.summary ? clip(reply.payload.summary, 200) : 'It is done; ask me for the result.';
    else if (reply.kind === 'clarification') detail = reply.payload.awaiting ? `Waiting for an approval in ${reply.payload.awaiting.profile}.` : clip(reply.payload.questions.join(' '), 200);
    else if (reply.kind === 'error') detail = clip(reply.payload.message, 200);
    else detail = '';
    try {
      this.options.notify?.({ task_id: task.task_id, trace_id: task.trace_id, profile: task.recipient, outcome, title, detail });
    } catch {
      // A notification that fails is not a task that failed
    }
    this.options.ledger.markNotified(task.task_id);
    this.note(task, `owner notified: ${outcome}`, { outcome });
  }

  /**
   * Stops a task at the owner's request. One that is running is stopped in its profile (changes rolled back, privileged session
   * revoked); one parked at an approval gate has its run in that profile discarded, so the approval no longer waits for anyone; one
   * that has already ended cannot be undone, and is said to have ended. The task ends `cancelled` and the owner is not notified of it.
   */
  cancel(taskId: string): { cancelled: boolean; state: TaskState | 'unknown'; reason?: string } {
    const { ledger, dispatcher } = this.options;
    const record = ledger.get(taskId);
    if (!record) return { cancelled: false, state: 'unknown', reason: `No task ${taskId}.` };
    if (this.cancelling.has(taskId)) return { cancelled: false, state: 'cancelled', reason: 'It was already cancelled.' };
    if (record.state === 'succeeded' || record.state === 'failed' || record.state === 'interrupted' || record.state === 'cancelled') {
      return { cancelled: false, state: record.state, reason: record.state === 'cancelled' ? 'It was already cancelled.' : `It had already ${record.state === 'succeeded' ? 'finished' : record.state === 'failed' ? 'failed' : 'been interrupted'}, so there is nothing to stop.` };
    }

    if (record.state === 'waiting') {
      // `send` has returned: the profile's run is parked at its own gate. Discard it there
      const awaiting = record.reply?.kind === 'clarification' ? record.reply.payload.awaiting : undefined;
      if (awaiting) dispatcher.cancelParked?.(awaiting.profile, awaiting.initiative_id);
      ledger.setState(taskId, 'cancelled');
      ledger.markNotified(taskId);
    } else {
      const stopped = dispatcher.cancel?.(taskId) ?? false;
      if (this.inflight.has(taskId)) this.cancelling.add(taskId);
      // Nothing of it runs in this process (it was recorded before a restart): the ledger is all there is to correct
      if (!stopped && !this.inflight.has(taskId)) {
        ledger.setState(taskId, 'cancelled');
        ledger.markNotified(taskId);
      }
    }
    this.note(record.task, 'cancelled by the owner', { was: record.state });
    return { cancelled: true, state: 'cancelled' };
  }

  /** Where a task stands: from the ledger, so it answers for tasks of an earlier run of the process too. */
  status(taskId: string): TaskRecord | undefined {
    return this.options.ledger.get(taskId);
  }

  /**
   * After a restart: runs again what was queued or running, where that is safe, marks the rest interrupted, and announces what finished
   * while nobody was listening. Returns what it did.
   */
  recover(): { requeued: string[]; interrupted: string[]; announced: string[] } {
    const result = { requeued: [] as string[], interrupted: [] as string[], announced: [] as string[] };
    const { ledger, registry } = this.options;

    for (const record of ledger.open()) {
      const sensitive = registry().get(record.recipient)?.access.sensitive ?? true;
      if (!isRunnable(record) || sensitive || record.attempts >= this.maxRecoveryAttempts) {
        ledger.setState(record.task_id, 'interrupted');
        ledger.markBackground(record.task_id);
        this.announce(record.task, undefined, 'interrupted');
        result.interrupted.push(record.task_id);
        continue;
      }
      this.detached.add(record.task_id);
      ledger.markBackground(record.task_id);
      this.note(record.task, 'recovered after a restart; running again', { attempts: record.attempts });
      void this.launch(record.task);
      result.requeued.push(record.task_id);
    }

    for (const record of ledger.unnotified()) {
      if (this.inflight.has(record.task_id)) continue;
      this.announce(record.task, record.reply, record.state === 'succeeded' ? 'succeeded' : record.state === 'waiting' ? 'needs_input' : record.state === 'interrupted' ? 'interrupted' : 'failed');
      result.announced.push(record.task_id);
    }
    return result;
  }

  /** Resolves when every task now running has ended (shutdown, tests). */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.inflight.values()]);
  }

  get running(): number {
    return this.inflight.size;
  }
}
