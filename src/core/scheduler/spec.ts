/**
 * When a schedule fires: once at a moment, every so often, or on a cron expression.
 *
 *   { kind: 'once', at: '2026-10-05T09:00:00Z' }
 *   { kind: 'interval', every: '6h' }                  (s, m, h, d; never more often than once a minute)
 *   { kind: 'cron', expr: '0 9 * * mon-fri', timezone?: 'Europe/Paris' }   (the server's time zone unless `timezone`, or `utc: true`)
 */
import { ServiceError } from '../server/initiative_service.js';
import { CronError, isTimeZone, localTimeZone, nextCronTime, parseCron } from './cron.js';

export type ScheduleSpec =
  | { kind: 'once'; at: string }
  | { kind: 'interval'; every: string }
  | { kind: 'cron'; expr: string; utc?: boolean; timezone?: string };

export const MIN_INTERVAL_MS = 60_000;
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "90s", "15m", "6h", "1d" as milliseconds. */
export function parseEvery(text: string): number {
  const match = /^\s*(\d+)\s*([smhd])\s*$/i.exec(text);
  if (!match) throw new ServiceError(400, `Invalid interval '${text}': use a number and s, m, h or d (e.g. 15m, 6h, 1d)`);
  return Number(match[1]) * UNIT_MS[match[2].toLowerCase()];
}

/** Checks a client-supplied spec and returns it in canonical form. Throws a 400 `ServiceError` saying what is wrong. */
export function validateSpec(raw: unknown, now: number, minIntervalMs = MIN_INTERVAL_MS): ScheduleSpec {
  const spec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  switch (spec.kind) {
    case 'once': {
      const at = typeof spec.at === 'string' ? Date.parse(spec.at) : NaN;
      if (!Number.isFinite(at)) throw new ServiceError(400, "A 'once' schedule needs 'at': an ISO date-time such as 2026-10-05T09:00:00Z");
      if (at <= now) throw new ServiceError(400, `'at' (${spec.at}) is in the past`);
      return { kind: 'once', at: new Date(at).toISOString() };
    }
    case 'interval': {
      if (typeof spec.every !== 'string') throw new ServiceError(400, "An 'interval' schedule needs 'every', e.g. '15m'");
      const ms = parseEvery(spec.every);
      if (ms < minIntervalMs) throw new ServiceError(400, `An interval must be at least ${Math.ceil(minIntervalMs / 1000)} seconds`);
      return { kind: 'interval', every: spec.every.trim().toLowerCase() };
    }
    case 'cron': {
      if (typeof spec.expr !== 'string') throw new ServiceError(400, "A 'cron' schedule needs 'expr', e.g. '0 9 * * mon-fri'");
      const utc = spec.utc === true;
      const timezone = typeof spec.timezone === 'string' ? spec.timezone.trim() : undefined;
      if (spec.timezone !== undefined && !timezone) throw new ServiceError(400, "'timezone' must be an IANA time zone name such as Europe/Paris");
      if (timezone && !isTimeZone(timezone)) throw new ServiceError(400, `Unknown time zone '${timezone}': use an IANA name such as Europe/Paris or America/New_York`);
      if (timezone && utc) throw new ServiceError(400, "Give either 'utc' or 'timezone', not both");
      try {
        if (nextCronTime(parseCron(spec.expr), now, timezone ?? utc) === null) {
          throw new ServiceError(400, `Cron expression '${spec.expr}' never fires`);
        }
      } catch (err) {
        if (err instanceof CronError) throw new ServiceError(400, err.message);
        throw err;
      }
      return { kind: 'cron', expr: spec.expr.trim(), ...(utc && { utc }), ...(timezone && { timezone }) };
    }
    default:
      throw new ServiceError(400, "schedule.kind must be 'once', 'interval' or 'cron'");
  }
}

/** Where a cron schedule's clock is: an IANA zone, UTC, or (false) the server's own. */
const cronZone = (spec: Extract<ScheduleSpec, { kind: 'cron' }>): boolean | string => spec.timezone ?? spec.utc === true;

/** The first firing of a new schedule, as epoch milliseconds. */
export function firstRun(spec: ScheduleSpec, now: number): number | null {
  switch (spec.kind) {
    case 'once':
      return Date.parse(spec.at);
    case 'interval':
      return now + parseEvery(spec.every);
    case 'cron':
      return nextCronTime(parseCron(spec.expr), now, cronZone(spec));
  }
}

/**
 * The firing after the one that was due at `due`, given that it is `now`. A schedule that fell behind (the server was
 * down, or a tick was late) does not make up the missed firings: the next one is the first in the future.
 */
export function nextRun(spec: ScheduleSpec, due: number, now: number): number | null {
  switch (spec.kind) {
    case 'once':
      return null;
    case 'interval': {
      const every = parseEvery(spec.every);
      const behind = Math.max(0, now - due);
      return due + every * (Math.floor(behind / every) + 1);
    }
    case 'cron':
      return nextCronTime(parseCron(spec.expr), Math.max(due, now), cronZone(spec));
  }
}

export function describeSpec(spec: ScheduleSpec): string {
  switch (spec.kind) {
    case 'once':
      return `once at ${spec.at}`;
    case 'interval':
      return `every ${spec.every}`;
    case 'cron':
      return `cron '${spec.expr}' (${spec.timezone ?? (spec.utc ? 'UTC' : `server time, ${localTimeZone()}`)})`;
  }
}
