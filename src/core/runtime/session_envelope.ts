/**
 * Single Session Envelope (Identity + Incarnation Fencing).
 *
 * Attaches `(sessionKey, sessionId, lifecycleRevision, ownerRunId)` to chat turns,
 * workflow runs, board mutations, and lease acquisitions. Rejects stale completions
 * or late background commits whose incarnation (`sessionId` or `lifecycleRevision`)
 * no longer matches the active session — without AsyncLocalStorage/actor indirection.
 */
import { randomUUID } from 'node:crypto';

export interface SessionEnvelope {
  readonly sessionKey: string;
  readonly sessionId: string;
  readonly lifecycleRevision: number;
  readonly ownerRunId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export class StaleRevisionError extends Error {
  constructor(
    readonly sessionKey: string,
    readonly expectedRevision: number,
    readonly currentRevision: number,
    readonly reason: string = 'stale_lifecycle_revision',
    readonly status: number = 409
  ) {
    super(
      `Stale session envelope for "${sessionKey}" (${reason}): expected revision ${expectedRevision}, active revision is ${currentRevision}`
    );
    this.name = 'StaleRevisionError';
  }
}

/**
 * Pure incarnation fencing predicate: throws `StaleRevisionError` when a candidate
 * envelope has a mismatched `sessionId` or an outdated `lifecycleRevision`.
 */
export function assertEnvelopeCurrent(
  active: Pick<SessionEnvelope, 'sessionKey' | 'sessionId' | 'lifecycleRevision'>,
  candidate: Pick<SessionEnvelope, 'sessionId' | 'lifecycleRevision'>
): void {
  if (candidate.lifecycleRevision !== active.lifecycleRevision) {
    throw new StaleRevisionError(
      active.sessionKey,
      candidate.lifecycleRevision,
      active.lifecycleRevision,
      'stale_lifecycle_revision'
    );
  }
  if (candidate.sessionId !== active.sessionId) {
    throw new StaleRevisionError(
      active.sessionKey,
      candidate.lifecycleRevision,
      active.lifecycleRevision,
      'session_incarnation_mismatch'
    );
  }
}

/**
 * Lightweight in-process incarnation registry keyed by `sessionKey`.
 * Bumping/resetting a session mints a new `sessionId` and increments `lifecycleRevision`,
 * immediately fencing out any in-flight background worker holding an older envelope.
 */
export class SessionEnvelopeRegistry {
  private readonly envelopes = new Map<string, SessionEnvelope>();

  constructor(private readonly clock: () => number = Date.now) {}

  get(sessionKey: string): SessionEnvelope | undefined {
    return this.envelopes.get(sessionKey);
  }

  getOrCreate(sessionKey: string, ownerRunId?: string): SessionEnvelope {
    const existing = this.envelopes.get(sessionKey);
    if (existing) return existing;
    const now = this.clock();
    const created: SessionEnvelope = {
      sessionKey,
      sessionId: randomUUID(),
      lifecycleRevision: 1,
      ...(ownerRunId ? { ownerRunId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.envelopes.set(sessionKey, created);
    return created;
  }

  /**
   * Advances `lifecycleRevision` and rotates `sessionId` (e.g. on `/clear`, reset, or
   * respawn recovery) so late completions from the previous incarnation are rejected.
   */
  resetIncarnation(sessionKey: string, ownerRunId?: string): SessionEnvelope {
    const prev = this.envelopes.get(sessionKey);
    const now = this.clock();
    const next: SessionEnvelope = {
      sessionKey,
      sessionId: randomUUID(),
      lifecycleRevision: (prev?.lifecycleRevision ?? 0) + 1,
      ...(ownerRunId ? { ownerRunId } : {}),
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    this.envelopes.set(sessionKey, next);
    return next;
  }

  /** Attaches or updates `ownerRunId` on the active incarnation, verifying CAS on `expectedRevision` if given. */
  bindRun(sessionKey: string, ownerRunId: string, expectedRevision?: number): SessionEnvelope {
    const current = this.getOrCreate(sessionKey);
    if (expectedRevision !== undefined && expectedRevision !== current.lifecycleRevision) {
      throw new StaleRevisionError(sessionKey, expectedRevision, current.lifecycleRevision);
    }
    const updated: SessionEnvelope = {
      ...current,
      ownerRunId,
      updatedAt: this.clock(),
    };
    this.envelopes.set(sessionKey, updated);
    return updated;
  }

  /** Throws `StaleRevisionError` if `candidate` is no longer the active incarnation for `sessionKey`. */
  assertCurrent(candidate: Pick<SessionEnvelope, 'sessionKey' | 'sessionId' | 'lifecycleRevision'>): SessionEnvelope {
    const active = this.envelopes.get(candidate.sessionKey);
    if (!active) {
      throw new StaleRevisionError(candidate.sessionKey, candidate.lifecycleRevision, 0, 'session_not_found');
    }
    assertEnvelopeCurrent(active, candidate);
    return active;
  }
}

let sharedRegistry: SessionEnvelopeRegistry | undefined;

export function getSharedSessionRegistry(): SessionEnvelopeRegistry {
  if (!sharedRegistry) sharedRegistry = new SessionEnvelopeRegistry();
  return sharedRegistry;
}
