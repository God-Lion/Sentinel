/**
 * Shared Primary SLM Busy-Lease Tracker (`models/` layer).
 *
 * Lives in `core/models/` so `board/service.ts`, `entity/entity.ts`, and
 * `channels/slm_dispatcher.ts` all depend downward with zero circular or
 * upward `board -> channels` imports.
 */

export const DEFAULT_BUSY_TTL_MS = 20_000;
export const MAX_IN_FLIGHT_CALL_DURATION_MS = 60_000;

let isPrimaryBusy = false;
let primaryBusyExpiresAt = 0;
let inFlightCallSeq = 0;
const activePrimaryCalls = new Map<number, number>();

/** Returns true if a Primary SLM busy lease or active inference call is currently held. */
export function hasPrimarySlmBusyLease(now: number = Date.now()): boolean {
  if (isPrimaryBusy && now > primaryBusyExpiresAt) {
    isPrimaryBusy = false;
    primaryBusyExpiresAt = 0;
  }

  if (activePrimaryCalls.size > 0) {
    for (const [id, startedAt] of activePrimaryCalls.entries()) {
      if (now - startedAt > MAX_IN_FLIGHT_CALL_DURATION_MS) {
        activePrimaryCalls.delete(id);
      }
    }
  }

  return isPrimaryBusy || activePrimaryCalls.size > 0;
}

/** Explicitly mark Primary SLM busy state with an auto-expiring lease (TTL). */
export function setPrimarySlmBusy(busy: boolean, ttlMs: number = DEFAULT_BUSY_TTL_MS): void {
  if (busy) {
    isPrimaryBusy = true;
    primaryBusyExpiresAt = Date.now() + ttlMs;
  } else {
    isPrimaryBusy = false;
    primaryBusyExpiresAt = 0;
  }
}

/** Wrap an async operation so Primary SLM is tracked as busy during execution. */
export async function withPrimarySlmBusy<T>(fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const callId = ++inFlightCallSeq;
  isPrimaryBusy = true;
  primaryBusyExpiresAt = now + DEFAULT_BUSY_TTL_MS;
  activePrimaryCalls.set(callId, now);

  try {
    return await fn();
  } finally {
    activePrimaryCalls.delete(callId);
    if (activePrimaryCalls.size === 0) {
      isPrimaryBusy = false;
      primaryBusyExpiresAt = 0;
    }
  }
}

export function getActivePrimaryCallCount(): number {
  return activePrimaryCalls.size;
}

export function resetPrimarySlmBusyForTesting(): void {
  isPrimaryBusy = false;
  primaryBusyExpiresAt = 0;
  activePrimaryCalls.clear();
  inFlightCallSeq = 0;
}
