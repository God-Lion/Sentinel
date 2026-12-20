/**
 * Per-thread reply ordering (FIFO lease) and stop/abort custody (epoch + cutoff fencing).
 *
 * Guarantees:
 * - Outbound writes on a thread stay FIFO-ordered even if a fast reflex finishes before a slow turn,
 *   while `activeRunSafe` control commands (`/stop`, `/cancel`, `/status`, `/help`) bypass the queue.
 * - When `/stop` fires, a per-thread `(epoch, cutoffMessageId, cutoffTimestamp)` is recorded so
 *   delayed pre-stop messages or late-settling cancelled turns cannot write ghost replies.
 */

export const ACTIVE_RUN_SAFE_COMMANDS = new Set(['stop', 'cancel', 'status', 'help']);

export function isActiveRunSafeCommand(text: string | undefined): boolean {
  const trimmed = (text ?? '').trim();
  const m = /^\/([a-z0-9_-]+)\b/i.exec(trimmed);
  return Boolean(m && ACTIVE_RUN_SAFE_COMMANDS.has(m[1].toLowerCase()));
}

export interface AbortCutoff {
  epoch: number;
  cutoffTimestamp: number;
  cutoffMessageId?: string;
}

/**
 * Tracks monotonic per-thread epochs and stop cutoffs to prevent ghost replies after `/stop`.
 */
export class ThreadAbortCustody {
  private readonly threads = new Map<string, AbortCutoff>();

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
    if (this.threads.size > 1000) {
      const oldest = this.threads.keys().next().value;
      if (oldest !== undefined) this.threads.delete(oldest);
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

/**
 * Per-thread FIFO reply queue ensuring outbound writes settle in turn order unless `bypass: true`
 * (used for `activeRunSafe` commands like `/stop` or `/status`).
 */
export class ThreadReplyQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async enqueue<T>(
    threadKey: string,
    fn: () => Promise<T>,
    options: { bypass?: boolean } = {}
  ): Promise<T> {
    if (options.bypass) {
      return fn();
    }
    const prev = this.tails.get(threadKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    this.tails.set(threadKey, nextTail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(threadKey) === nextTail) {
        this.tails.delete(threadKey);
      }
    }
  }
}
