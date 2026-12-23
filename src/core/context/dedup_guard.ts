/**
 * Anti-repetition guard keyed by `(seq, fingerprint)`.
 *
 * Eliminates:
 *   - Out-of-order stale pub/sub notifications (`seq < lastSeq`)
 *   - Exact duplicate event replays (`${seq}:${fingerprint}`)
 *   - Repeated unchanged status announcements within `cooldownMs`
 */
import type { DedupVerdict, NarratedStatus } from './types.js';

export interface DedupGuardOptions {
  cooldownMs?: number;
  repeatMode?: 'suppress' | 'condense';
  condensedMessage?: string;
  maxSeenPerSession?: number;
  now?: () => number;
}

interface SessionDedupState {
  lastSeq: number;
  lastFingerprint?: string;
  lastEmittedAtMs: number;
  seenPairs: Set<string>;
}

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_SEEN = 500;
const DEFAULT_CONDENSED_MESSAGE = 'No change since the last status update.';

export class DedupGuard {
  private readonly cooldownMs: number;
  private readonly repeatMode: 'suppress' | 'condense';
  private readonly condensedMessage: string;
  private readonly maxSeenPerSession: number;
  private readonly now: () => number;

  private readonly sessions = new Map<string, SessionDedupState>();
  private emittedCount = 0;
  private suppressedCount = 0;
  private condensedCount = 0;

  constructor(options: DedupGuardOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.repeatMode = options.repeatMode ?? 'suppress';
    this.condensedMessage = options.condensedMessage ?? DEFAULT_CONDENSED_MESSAGE;
    this.maxSeenPerSession = Math.max(10, options.maxSeenPerSession ?? DEFAULT_MAX_SEEN);
    this.now = options.now ?? Date.now;
  }

  evaluate(sessionId: string, status: Pick<NarratedStatus, 'seq' | 'fingerprint' | 'summary'>): DedupVerdict {
    const nowMs = this.now();
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { lastSeq: -1, lastEmittedAtMs: 0, seenPairs: new Set() };
      this.sessions.set(sessionId, state);
    }

    const pairKey = `${status.seq}:${status.fingerprint}`;

    // 1. Out-of-order stale event
    if (status.seq < state.lastSeq) {
      this.suppressedCount += 1;
      return {
        action: 'suppress',
        seq: status.seq,
        fingerprint: status.fingerprint,
        reason: 'stale_seq',
      };
    }

    // 2. Exact `(seq, fingerprint)` replay
    if (state.seenPairs.has(pairKey)) {
      this.suppressedCount += 1;
      return {
        action: 'suppress',
        seq: status.seq,
        fingerprint: status.fingerprint,
        reason: 'duplicate_fingerprint',
      };
    }

    // 3. Unchanged status fingerprint within cooldown window
    if (
      state.lastFingerprint === status.fingerprint &&
      nowMs - state.lastEmittedAtMs < this.cooldownMs
    ) {
      state.lastSeq = Math.max(state.lastSeq, status.seq);
      this.rememberPair(state, pairKey);
      if (this.repeatMode === 'condense') {
        this.condensedCount += 1;
        return {
          action: 'condense',
          text: this.condensedMessage,
          seq: status.seq,
          fingerprint: status.fingerprint,
          reason: 'duplicate_fingerprint',
        };
      }
      this.suppressedCount += 1;
      return {
        action: 'suppress',
        seq: status.seq,
        fingerprint: status.fingerprint,
        reason: 'duplicate_fingerprint',
      };
    }

    // 4. Genuine delta (or cooldown expired)
    state.lastSeq = status.seq;
    state.lastFingerprint = status.fingerprint;
    state.lastEmittedAtMs = nowMs;
    this.rememberPair(state, pairKey);
    this.emittedCount += 1;

    return {
      action: 'emit',
      text: status.summary,
      seq: status.seq,
      fingerprint: status.fingerprint,
    };
  }

  private rememberPair(state: SessionDedupState, pairKey: string): void {
    state.seenPairs.add(pairKey);
    if (state.seenPairs.size > this.maxSeenPerSession) {
      const oldest = state.seenPairs.values().next().value;
      if (oldest !== undefined) state.seenPairs.delete(oldest);
    }
  }

  resetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  lastReported(
    sessionId: string
  ): { seq: number; fingerprint?: string; emittedAtMs: number } | undefined {
    const state = this.sessions.get(sessionId);
    if (!state || state.lastSeq < 0) return undefined;
    return {
      seq: state.lastSeq,
      fingerprint: state.lastFingerprint,
      emittedAtMs: state.lastEmittedAtMs,
    };
  }

  stats(): { emitted: number; suppressed: number; condensed: number; dedupRate: number } {
    const total = this.emittedCount + this.suppressedCount + this.condensedCount;
    const avoided = this.suppressedCount + this.condensedCount;
    return {
      emitted: this.emittedCount,
      suppressed: this.suppressedCount,
      condensed: this.condensedCount,
      dedupRate: total === 0 ? 0 : avoided / total,
    };
  }
}
