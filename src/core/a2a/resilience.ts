/**
 * What keeps one struggling profile from dragging the assistant down with it: retries that wait a growing, randomized time, and a
 * circuit breaker that stops sending work to a profile that keeps failing, so a down model does not cost a timeout on every request.
 *
 * Only failures that say "not now" count (a provider limit, a refused connection, a timeout). A profile that ran and said no, a
 * rejected approval, or a task the profile found invalid is the task's outcome, not the profile's health.
 */

export interface RetryPolicy {
  /** Tries in all, the first included. */
  maxAttempts: number;
  /** The wait before the first retry grows from here, doubling each time. */
  baseMs: number;
  /** No wait is longer than this. */
  maxMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseMs: 500, maxMs: 8000 };

/**
 * How long to wait before retry number `retry` (1 for the first): a random time between 0 and the exponential ceiling ("full jitter"),
 * so many callers that failed together do not come back together.
 */
export function backoffDelay(retry: number, policy: RetryPolicy = DEFAULT_RETRY, random: () => number = Math.random): number {
  const ceiling = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, retry - 1));
  return Math.floor(random() * ceiling);
}

const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529]);
const TRANSIENT_TEXT = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up)\b|RESOURCE_EXHAUSTED|rate.?limit|quota|overloaded|temporar(?:y|ily) unavailable|try again|too many requests|\b(?:429|502|503|504|529)\b/i;

/** Whether an error is the kind that a later try may get past. */
export function isTransientError(err: unknown): boolean {
  const status = (err as { status?: unknown })?.status;
  if (typeof status === 'number') return TRANSIENT_STATUS.has(status);
  const code = (err as { code?: unknown })?.code;
  const text = `${typeof code === 'string' ? code : ''} ${err instanceof Error ? err.message : String(err)}`;
  return TRANSIENT_TEXT.test(text);
}

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerOptions {
  /** Consecutive failures that open the circuit. Default 3. */
  failureThreshold?: number;
  /** How long it stays open before one probe is allowed. Default 60 s. */
  openMs?: number;
  now?: () => number;
}

/**
 * closed     work flows; failures are counted, a success resets the count
 * open       work is refused outright until `openMs` has passed
 * half_open  one probe is let through: its success closes the circuit, its failure opens it again
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private current: BreakerState = 'closed';
  private probing = false;
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: () => number;

  constructor(options: BreakerOptions = {}) {
    this.threshold = options.failureThreshold ?? 3;
    this.openMs = options.openMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  get state(): BreakerState {
    if (this.current === 'open' && this.now() - this.openedAt >= this.openMs) return 'half_open';
    return this.current;
  }

  /** May a task go through now? `retryInMs` says how long until the next probe when it may not. */
  allow(): { allowed: true } | { allowed: false; retryInMs: number } {
    const state = this.state;
    if (state === 'closed') return { allowed: true };
    if (state === 'half_open' && !this.probing) {
      this.current = 'half_open';
      this.probing = true;
      return { allowed: true };
    }
    // Open, or a probe is already out: wait for it
    return { allowed: false, retryInMs: state === 'open' ? Math.max(0, this.openMs - (this.now() - this.openedAt)) : this.openMs };
  }

  success(): void {
    this.failures = 0;
    this.probing = false;
    this.current = 'closed';
  }

  failure(): void {
    this.probing = false;
    this.failures++;
    if (this.current === 'half_open' || this.failures >= this.threshold) {
      this.current = 'open';
      this.openedAt = this.now();
    }
  }

  /** The probe ended without telling anything about health (a rejected task, say): let the next one probe. */
  release(): void {
    this.probing = false;
  }
}

/** One breaker per profile, made when first needed. */
export class BreakerSet {
  private readonly breakers = new Map<string, CircuitBreaker>();
  constructor(private readonly options: BreakerOptions = {}) {}

  of(id: string): CircuitBreaker {
    let breaker = this.breakers.get(id);
    if (!breaker) this.breakers.set(id, (breaker = new CircuitBreaker(this.options)));
    return breaker;
  }

  /** The state of every profile that has had traffic. */
  states(): Record<string, BreakerState> {
    return Object.fromEntries([...this.breakers].map(([id, b]) => [id, b.state]));
  }
}
