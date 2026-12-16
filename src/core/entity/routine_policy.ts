/**
 * When an autonomic routine may run again, and what is remembered about it across restarts.
 *
 * A routine that fails must not be retried at the pace of the idle tick, and a restart must not make every routine due at once:
 * the last run and the number of failures in a row are kept (in the improvement store's `meta` table), each failure doubles the
 * wait up to a day, and after `BREAKER_THRESHOLD` failures in a row a person is told once, until a run succeeds.
 */
import type { EntityVitals, RoutineRecord } from './state.js';

export type RoutineName = keyof EntityVitals['routines'];
export type Routines = Record<RoutineName, RoutineRecord>;

export const ROUTINE_NAMES: readonly RoutineName[] = ['dream', 'patrol', 'reflect', 'ideate', 'orient'];

/** The wait after a run, success or failure (a failure waits longer, see `backoffMs`). */
export const ROUTINE_COOLDOWN_MS: Record<RoutineName, number> = {
  dream: 30 * 60 * 1000,
  patrol: 60 * 60 * 1000,
  reflect: 6 * 60 * 60 * 1000,
  ideate: 60 * 60 * 1000,
  orient: 24 * 60 * 60 * 1000,
};

/** Failures in a row after which the routine is reported as suspended. */
export const BREAKER_THRESHOLD = 3;
/** The longest a failing routine waits, unless its own cooldown is longer. */
export const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

/** The wait before the next attempt: the cooldown, doubled for every failure after the first, capped at a day. */
export function backoffMs(cooldownMs: number, consecutiveFailures: number): number {
  if (consecutiveFailures <= 1) return cooldownMs;
  return Math.min(cooldownMs * 2 ** (consecutiveFailures - 1), Math.max(MAX_BACKOFF_MS, cooldownMs));
}

/** The routines that spend model time looking for something to hand a person; the others are bookkeeping. */
export const YIELD_TRACKED: readonly RoutineName[] = ['reflect', 'ideate'];
/** Runs in a row that produced nothing before the routine is put aside. */
export const YIELD_WINDOW = 6;
/** How long a routine that keeps producing nothing is left alone. */
export const UNPRODUCTIVE_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000;
/** How many outcomes are kept. */
export const MAX_OUTCOMES = 12;

/**
 * Whether a model-time routine has run `YIELD_WINDOW` times without once producing anything (an ideation that filed no proposal, a
 * reflection that proposed no change). A routine that costs tokens every hour and has yielded nothing in six runs is not helping.
 */
export function isUnproductive(name: RoutineName, record: RoutineRecord): boolean {
  if (!YIELD_TRACKED.includes(name)) return false;
  const last = (record.outcomes ?? []).slice(-YIELD_WINDOW);
  return last.length >= YIELD_WINDOW && !last.includes('productive');
}

export function routineDue(record: RoutineRecord, cooldownMs: number, now: number, name?: RoutineName): boolean {
  if (!record.lastExecutedAt) return true;
  const wait = backoffMs(cooldownMs, record.consecutiveFailures ?? 0);
  return now - record.lastExecutedAt > (name && isUnproductive(name, record) ? Math.max(wait, UNPRODUCTIVE_BACKOFF_MS) : wait);
}

/** Whether the routine has failed often enough in a row that a person should be told. */
export const isSuspended = (record: RoutineRecord): boolean => (record.consecutiveFailures ?? 0) >= BREAKER_THRESHOLD;

/** Where the routine records are kept between runs of the process. */
export interface RoutineStore {
  load(): Partial<Record<RoutineName, RoutineRecord>>;
  save(routines: Routines): void;
}

export const ROUTINES_META_KEY = 'entity.routines';

interface MetaStore {
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
}

/** Keeps the records in a store with a `meta` table (the improvement store). `store` is looked up on every call. */
export function metaRoutineStore(store: () => MetaStore): RoutineStore {
  return {
    load() {
      try {
        const raw = store().getMeta(ROUTINES_META_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, Partial<RoutineRecord>>;
        const found: Partial<Record<RoutineName, RoutineRecord>> = {};
        for (const name of ROUTINE_NAMES) {
          const r = parsed?.[name];
          if (!r || typeof r !== 'object') continue;
          found[name] = {
            lastExecutedAt: typeof r.lastExecutedAt === 'number' ? r.lastExecutedAt : null,
            // A routine that was running when the process stopped is not running now
            status: r.status === 'failed' ? 'failed' : r.status === 'completed' ? 'completed' : 'idle',
            ...(typeof r.summary === 'string' && { summary: r.summary }),
            ...(typeof r.error === 'string' && { error: r.error }),
            ...(typeof r.consecutiveFailures === 'number' && r.consecutiveFailures > 0 && { consecutiveFailures: r.consecutiveFailures }),
            ...(Array.isArray(r.outcomes) && {
              outcomes: r.outcomes.filter((o): o is 'productive' | 'empty' | 'failed' => o === 'productive' || o === 'empty' || o === 'failed').slice(-MAX_OUTCOMES),
            }),
          };
        }
        return found;
      } catch {
        return {};
      }
    },
    save(routines) {
      try {
        store().setMeta(ROUTINES_META_KEY, JSON.stringify(routines));
      } catch {
        // Remembering is a convenience; the routine still ran
      }
    },
  };
}
