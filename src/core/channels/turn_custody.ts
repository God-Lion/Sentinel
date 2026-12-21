/**
 * Per-(channel, account, conversation/thread) FIFO lease, stop/abort custody, and explicit
 * turn settlement (`markComplete`, `waitForIdle`, bounded drain timeout).
 *
 * Guarantees:
 * - Outbound writes on a lease stay FIFO-ordered while `activeRunSafe` control commands
 *   (`/stop`, `/cancel`, `/status`, `/help`) bypass the queue.
 * - When `/stop` fires, queued follow-ups and debounced bursts for that lease are cleared
 *   atomically without dropping later arrivals at the next epoch.
 * - Partial or timed-out cleanup states are surfaced explicitly in `TurnSettlementReceipt` / `StopCleanupReceipt`.
 */
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';
import type { InboundBurstDebouncer } from './outbound_hygiene.js';

export const ACTIVE_RUN_SAFE_COMMANDS = new Set(['stop', 'cancel', 'status', 'help']);

export function isActiveRunSafeCommand(text: string | undefined): boolean {
  const trimmed = (text ?? '').trim();
  const m = /^\/([a-z0-9_-]+)\b/i.exec(trimmed);
  return Boolean(m && ACTIVE_RUN_SAFE_COMMANDS.has(m[1].toLowerCase()));
}

/** Canonical per-`(channel, account, conversation/thread)` lease key. */
export function custodyLeaseKey(parts: {
  channel: string;
  accountId?: string;
  threadId: string;
}): string {
  const account = parts.accountId?.trim() || 'default';
  return `${parts.channel}:${account}:${parts.threadId}`;
}

export interface AbortCutoff {
  epoch: number;
  cutoffTimestamp: number;
  cutoffMessageId?: string;
}

export type TurnSettlementState = 'completed' | 'cancelled' | 'partial_timeout' | 'failed';

export interface TurnSettlementReceipt {
  turnId: string;
  leaseKey: string;
  epoch: number;
  state: TurnSettlementState;
  settledAt: number;
  timedOut?: boolean;
  reason?: string;
}

export interface StopCleanupReceipt {
  leaseKey: string;
  epoch: number;
  abortedActive: number;
  cancelledQueued: number;
  droppedDebounced: number;
  partial: boolean;
  timedOut: boolean;
  settledAt: number;
}

export interface QueueDrainResult {
  idle: boolean;
  timedOut: boolean;
  remaining: number;
}

/**
 * Tracks monotonic per-lease epochs and stop cutoffs to prevent ghost replies after `/stop`.
 */
export class ThreadAbortCustody {
  private readonly threads = new Map<string, AbortCutoff>();
  private db: Database.Database | null = null;

  constructor(dbPath?: string) {
    if (dbPath) {
      this.db = openDatabase(dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS thread_abort_custody (
          thread_key TEXT PRIMARY KEY,
          epoch INTEGER NOT NULL,
          cutoff_timestamp INTEGER NOT NULL,
          cutoff_message_id TEXT
        );
      `);
      const rows = this.db
        .prepare('SELECT thread_key, epoch, cutoff_timestamp, cutoff_message_id FROM thread_abort_custody')
        .all() as Array<{ thread_key: string; epoch: number; cutoff_timestamp: number; cutoff_message_id: string | null }>;
      for (const r of rows) {
        this.threads.set(r.thread_key, {
          epoch: r.epoch,
          cutoffTimestamp: r.cutoff_timestamp,
          ...(r.cutoff_message_id ? { cutoffMessageId: r.cutoff_message_id } : {}),
        });
      }
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  currentEpoch(threadKey: string): number {
    return this.threads.get(threadKey)?.epoch ?? 0;
  }

  getCutoff(threadKey: string): AbortCutoff | undefined {
    return this.threads.get(threadKey);
  }

  /** Records a `/stop` event on `threadKey`, bumping the epoch and setting the cutoff timestamp. */
  recordStop(threadKey: string, cutoffTimestamp: number, cutoffMessageId?: string): AbortCutoff {
    const prev = this.threads.get(threadKey);
    const next: AbortCutoff = {
      epoch: (prev?.epoch ?? 0) + 1,
      cutoffTimestamp: Math.max(prev?.cutoffTimestamp ?? 0, cutoffTimestamp),
      ...(cutoffMessageId && { cutoffMessageId }),
    };
    this.threads.set(threadKey, next);
    if (this.db) {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO thread_abort_custody (thread_key, epoch, cutoff_timestamp, cutoff_message_id) VALUES (?, ?, ?, ?)'
        )
        .run(threadKey, next.epoch, next.cutoffTimestamp, next.cutoffMessageId ?? null);
    }
    if (this.threads.size > 1000) {
      const oldest = this.threads.keys().next().value;
      if (oldest !== undefined) {
        this.threads.delete(oldest);
        this.db?.prepare('DELETE FROM thread_abort_custody WHERE thread_key = ?').run(oldest);
      }
    }
    return next;
  }

  /**
   * True when a turn or delayed message has been superseded by a `/stop` cutoff on `threadKey`.
   */
  isSuperseded(
    threadKey: string,
    turn: { epoch?: number; timestamp?: number; messageId?: string }
  ): boolean {
    const state = this.threads.get(threadKey);
    if (!state) return false;
    if (turn.epoch !== undefined && turn.epoch < state.epoch) return true;
    if (turn.messageId && state.cutoffMessageId && turn.messageId === state.cutoffMessageId) return true;
    if (turn.timestamp !== undefined && turn.timestamp < state.cutoffTimestamp) return true;
    return false;
  }
}

interface QueuedEntry {
  cancelled: boolean;
  started: boolean;
}

/**
 * Per-lease FIFO reply queue with atomic `cancelQueued` (drops pending follow-ups without
 * dropping later arrivals) and bounded `waitForIdle` drain semantics.
 */
export class ThreadReplyQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly pendingByKey = new Map<string, Set<QueuedEntry>>();
  private readonly activePromises = new Set<Promise<void>>();

  async enqueue<T>(
    threadKey: string,
    fn: () => Promise<T>,
    options: { bypass?: boolean; signal?: AbortSignal } = {}
  ): Promise<T | undefined> {
    if (options.bypass) {
      return fn();
    }
    const prev = this.tails.get(threadKey) ?? Promise.resolve();
    const entry: QueuedEntry = { cancelled: false, started: false };
    let keySet = this.pendingByKey.get(threadKey);
    if (!keySet) {
      keySet = new Set();
      this.pendingByKey.set(threadKey, keySet);
    }
    keySet.add(entry);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    this.tails.set(threadKey, nextTail);

    const tracked = nextTail.finally(() => {
      this.activePromises.delete(tracked);
    });
    this.activePromises.add(tracked);

    await prev;
    keySet.delete(entry);
    if (keySet.size === 0) this.pendingByKey.delete(threadKey);

    try {
      if (entry.cancelled || options.signal?.aborted) {
        return undefined;
      }
      entry.started = true;
      return await fn();
    } finally {
      release();
      if (this.tails.get(threadKey) === nextTail) {
        this.tails.delete(threadKey);
      }
    }
  }

  /**
   * Atomically cancels all queued-but-not-yet-started items on `threadKey`.
   * Later `enqueue()` calls after this point are unaffected.
   */
  cancelQueued(threadKey: string): number {
    const keySet = this.pendingByKey.get(threadKey);
    if (!keySet) return 0;
    let cancelled = 0;
    for (const entry of keySet) {
      if (!entry.started && !entry.cancelled) {
        entry.cancelled = true;
        cancelled++;
      }
    }
    return cancelled;
  }

  queuedCount(threadKey?: string): number {
    if (threadKey) return this.pendingByKey.get(threadKey)?.size ?? 0;
    let total = 0;
    for (const set of this.pendingByKey.values()) total += set.size;
    return total;
  }

  /** Waits up to `timeoutMs` for all in-flight and queued reply leases (or one key) to settle. */
  async waitForIdle(timeoutMs = 5000, threadKey?: string): Promise<QueueDrainResult> {
    const targets = threadKey
      ? (this.tails.has(threadKey) ? [this.tails.get(threadKey)!] : [])
      : [...this.activePromises];
    if (targets.length === 0) {
      return { idle: true, timedOut: false, remaining: 0 };
    }
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, Math.max(1, timeoutMs));
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled(targets), timeoutPromise]);
    if (timer) clearTimeout(timer);
    const remaining = threadKey ? (this.tails.has(threadKey) ? 1 : 0) : this.activePromises.size;
    return { idle: remaining === 0 && !timedOut, timedOut, remaining };
  }
}

export interface ActiveTurnHandle {
  readonly turnId: string;
  readonly leaseKey: string;
  readonly epoch: number;
  readonly signal: AbortSignal;
  markComplete(): TurnSettlementReceipt;
  markFailed(reason: string): TurnSettlementReceipt;
  isSettled(): boolean;
}

interface InternalTurnRecord {
  turnId: string;
  leaseKey: string;
  epoch: number;
  abort: AbortController;
  settled: boolean;
  receipt?: TurnSettlementReceipt;
  resolveDone: () => void;
  done: Promise<void>;
}

/**
 * Unified turn settlement & abort-retirement coordinator tying together `ThreadAbortCustody`,
 * `ThreadReplyQueue`, active turn `AbortController`s, and optional `InboundBurstDebouncer`.
 */
export class TurnDispatcherCustody {
  private readonly activeTurns = new Map<string, InternalTurnRecord>();
  private readonly lastReceipts = new Map<string, TurnSettlementReceipt>();
  private readonly lastStopReceipts = new Map<string, StopCleanupReceipt>();

  constructor(
    readonly abortCustody: ThreadAbortCustody = new ThreadAbortCustody(),
    readonly replyQueue: ThreadReplyQueue = new ThreadReplyQueue(),
    private debouncer?: InboundBurstDebouncer,
    private readonly now: () => number = Date.now
  ) {}

  attachDebouncer(debouncer: InboundBurstDebouncer | undefined): void {
    this.debouncer = debouncer;
  }

  get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  getLastReceipt(leaseKey: string): TurnSettlementReceipt | undefined {
    return this.lastReceipts.get(leaseKey);
  }

  getLastStopReceipt(leaseKey: string): StopCleanupReceipt | undefined {
    return this.lastStopReceipts.get(leaseKey);
  }

  beginTurn(input: { turnId: string; leaseKey: string; epoch?: number; parentSignal?: AbortSignal }): ActiveTurnHandle {
    const epoch = input.epoch ?? this.abortCustody.currentEpoch(input.leaseKey);
    const abort = new AbortController();
    if (input.parentSignal) {
      if (input.parentSignal.aborted) abort.abort(input.parentSignal.reason);
      else input.parentSignal.addEventListener('abort', () => abort.abort(input.parentSignal?.reason), { once: true });
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const rec: InternalTurnRecord = {
      turnId: input.turnId,
      leaseKey: input.leaseKey,
      epoch,
      abort,
      settled: false,
      resolveDone,
      done,
    };
    this.activeTurns.set(input.turnId, rec);

    const settle = (state: TurnSettlementState, reason?: string): TurnSettlementReceipt => {
      if (rec.settled && rec.receipt) return rec.receipt;
      rec.settled = true;
      this.activeTurns.delete(rec.turnId);
      const receipt: TurnSettlementReceipt = {
        turnId: rec.turnId,
        leaseKey: rec.leaseKey,
        epoch: rec.epoch,
        state,
        settledAt: this.now(),
        ...(reason && { reason }),
      };
      rec.receipt = receipt;
      this.lastReceipts.set(rec.leaseKey, receipt);
      rec.resolveDone();
      return receipt;
    };

    return {
      turnId: rec.turnId,
      leaseKey: rec.leaseKey,
      epoch: rec.epoch,
      signal: abort.signal,
      markComplete: () => settle(abort.signal.aborted ? 'cancelled' : 'completed'),
      markFailed: (reason) => settle('failed', reason),
      isSettled: () => rec.settled,
    };
  }

  /**
   * Atomically retires active turns, queued replies, and debounced bursts on `leaseKey`
   * without dropping arrivals that come in after this stop.
   */
  async abortLease(
    leaseKey: string,
    opts: { cutoffTimestamp?: number; cutoffMessageId?: string; drainTimeoutMs?: number } = {}
  ): Promise<StopCleanupReceipt> {
    const cutoff = this.abortCustody.recordStop(leaseKey, opts.cutoffTimestamp ?? this.now(), opts.cutoffMessageId);
    const droppedDebounced = this.debouncer ? this.debouncer.cancelPrefix(`${leaseKey}:`) : 0;
    const cancelledQueued = this.replyQueue.cancelQueued(leaseKey);

    const toWait: Promise<void>[] = [];
    let abortedActive = 0;
    for (const rec of this.activeTurns.values()) {
      if (rec.leaseKey !== leaseKey || rec.settled) continue;
      abortedActive++;
      rec.abort.abort(new Error('The turn was stopped'));
      toWait.push(rec.done);
    }

    const drainTimeoutMs = opts.drainTimeoutMs ?? 0;
    let timedOut = false;
    if (drainTimeoutMs > 0 && toWait.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, drainTimeoutMs);
        timer.unref?.();
      });
      await Promise.race([Promise.allSettled(toWait), timeoutPromise]);
      if (timer) clearTimeout(timer);
    }

    const stillActive = [...this.activeTurns.values()].some((r) => r.leaseKey === leaseKey && !r.settled);
    const partial = timedOut || stillActive;
    const receipt: StopCleanupReceipt = {
      leaseKey,
      epoch: cutoff.epoch,
      abortedActive,
      cancelledQueued,
      droppedDebounced,
      partial,
      timedOut,
      settledAt: this.now(),
    };
    this.lastStopReceipts.set(leaseKey, receipt);
    return receipt;
  }

  /** Bounded drain waiting for active turns, reply queue, and debouncer to settle. */
  async waitForIdle(timeoutMs = 5000): Promise<{
    idle: boolean;
    timedOut: boolean;
    activeRemaining: number;
    queuedRemaining: number;
  }> {
    const deadline = this.now() + Math.max(1, timeoutMs);
    let timedOut = false;

    if (this.debouncer) {
      const deb = await this.debouncer.drain(Math.max(1, deadline - this.now()));
      if (deb.timedOut) timedOut = true;
    }

    const activeDone = [...this.activeTurns.values()].map((r) => r.done);
    if (activeDone.length > 0) {
      const remMs = Math.max(1, deadline - this.now());
      let timer: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, remMs);
        timer.unref?.();
      });
      await Promise.race([Promise.allSettled(activeDone), timeoutPromise]);
      if (timer) clearTimeout(timer);
    }

    const qRes = await this.replyQueue.waitForIdle(Math.max(1, deadline - this.now()));
    if (qRes.timedOut) timedOut = true;

    const activeRemaining = this.activeTurns.size;
    const queuedRemaining = qRes.remaining;
    return {
      idle: activeRemaining === 0 && queuedRemaining === 0 && !timedOut,
      timedOut,
      activeRemaining,
      queuedRemaining,
    };
  }
}
