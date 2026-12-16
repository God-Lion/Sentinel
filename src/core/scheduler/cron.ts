/**
 * Five-field cron expressions (`minute hour day-of-month month day-of-week`), evaluated in local time or UTC.
 *
 * Supported: `*`, lists (`1,15`), ranges (`1-5`), steps (`*\/10`, `0-30/5`), month and weekday names (`jan`, `mon`),
 * `7` as Sunday, and the shortcuts `@hourly @daily @weekly @monthly @yearly`. As in standard cron, when both the day of
 * month and the day of week are restricted a day matches if either does.
 */

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronError';
  }
}

export interface CronFields {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dayOfMonth: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dayOfWeek: ReadonlySet<number>;
  /** The day-of-month / day-of-week field was `*`, so it does not restrict the day. */
  anyDayOfMonth: boolean;
  anyDayOfWeek: boolean;
}

const SHORTCUTS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  /** Added to a name's index to get its value (months start at 1). */
  nameOffset?: number;
}

const FIELDS: FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, nameOffset: 1 },
  { name: 'day of week', min: 0, max: 7, names: WEEKDAYS, nameOffset: 0 },
];

function valueOf(token: string, field: FieldSpec): number {
  const named = field.names?.indexOf(token.toLowerCase()) ?? -1;
  if (named >= 0) return named + (field.nameOffset ?? 0);
  if (!/^\d+$/.test(token)) throw new CronError(`Invalid ${field.name} value '${token}'`);
  const n = Number(token);
  if (n < field.min || n > field.max) throw new CronError(`${field.name} ${n} is out of range ${field.min}-${field.max}`);
  return n;
}

function parseField(text: string, field: FieldSpec): { values: Set<number>; any: boolean } {
  const values = new Set<number>();
  let any = false;
  for (const part of text.split(',')) {
    if (part === '') throw new CronError(`Empty entry in ${field.name} field`);
    const [rangeText, stepText, extra] = part.split('/');
    if (extra !== undefined) throw new CronError(`Invalid step in ${field.name} field '${part}'`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new CronError(`Invalid step '${stepText}' in ${field.name} field`);
      step = Number(stepText);
    }

    let from: number;
    let to: number;
    if (rangeText === '*') {
      from = field.min;
      to = field.max === 7 ? 6 : field.max;
      if (stepText === undefined) any = true;
    } else if (rangeText.includes('-')) {
      const [a, b, more] = rangeText.split('-');
      if (more !== undefined || a === '' || b === undefined || b === '') throw new CronError(`Invalid range '${rangeText}' in ${field.name} field`);
      from = valueOf(a, field);
      to = valueOf(b, field);
      if (from > to) throw new CronError(`Range '${rangeText}' in ${field.name} field runs backwards`);
    } else {
      from = valueOf(rangeText, field);
      // `5/10` means "from 5, every 10"; a bare value is just that value
      to = stepText === undefined ? from : field.max === 7 ? 6 : field.max;
    }
    for (let v = from; v <= to; v += step) values.add(field.max === 7 && v === 7 ? 0 : v);
  }
  return { values, any };
}

export function parseCron(expression: string): CronFields {
  const text = expression.trim();
  const expanded = SHORTCUTS[text.toLowerCase()] ?? text;
  const parts = expanded.split(/\s+/).filter(Boolean);
  if (parts.length !== 5) throw new CronError(`A cron expression has 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts.map((part, i) => parseField(part, FIELDS[i]));
  return {
    minute: minute.values,
    hour: hour.values,
    dayOfMonth: dayOfMonth.values,
    month: month.values,
    dayOfWeek: dayOfWeek.values,
    anyDayOfMonth: dayOfMonth.any,
    anyDayOfWeek: dayOfWeek.any,
  };
}

/** How far ahead a search goes before the expression is taken to never fire (e.g. February 30th). */
const HORIZON_YEARS = 8;
const MINUTE_MS = 60_000;

/** A wall-clock reading: what a calendar and a clock on the wall would show. */
interface WallTime {
  y: number;
  mo: number;
  d: number;
  dow: number;
  h: number;
  mi: number;
}

/** Whether `zone` names a time zone this runtime knows (an IANA name such as `Europe/Paris`). */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The time zone of the machine the server runs on. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Reads an instant in an IANA time zone, seconds included so the zone's offset can be derived from it. */
function wallTimeIn(zone: string, ms: number): WallTime & { s: number } {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(zone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {
    y: Number(parts.year),
    mo: Number(parts.month),
    d: Number(parts.day),
    dow: WEEKDAY_INDEX[parts.weekday],
    h: Number(parts.hour),
    mi: Number(parts.minute),
    s: Number(parts.second),
  };
}

/** How far ahead of UTC the zone's wall clock is at that instant. */
function offsetIn(zone: string, ms: number): number {
  const w = wallTimeIn(zone, ms);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which the zone's clock first reads `y-mo-d h:00` (day and hour may overflow, as with `Date`). A wall time
 * that does not exist (the hour skipped when clocks go forward) lands just after the gap.
 */
function instantOf(zone: string, y: number, mo: number, d: number, h: number): number {
  const wall = Date.UTC(y, mo - 1, d, h, 0, 0, 0);
  const guess = wall - offsetIn(zone, wall);
  return wall - offsetIn(zone, guess);
}

/**
 * The first minute after `afterMs` that matches, as epoch milliseconds, or null when none does within the horizon.
 * `zone` is where the expression's clock is: `false` the server's local time, `true` UTC, or an IANA name.
 */
export function nextCronTime(fields: CronFields, afterMs: number, zone: boolean | string = false): number | null {
  const named = typeof zone === 'string' && zone.toUpperCase() !== 'UTC' ? zone : undefined;
  const utc = zone === true || (typeof zone === 'string' && !named);

  const get: (ms: number) => WallTime = named
    ? (ms) => wallTimeIn(named, ms)
    : utc
      ? (ms) => {
          const d = new Date(ms);
          return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
        }
      : (ms) => {
          const d = new Date(ms);
          return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), dow: d.getDay(), h: d.getHours(), mi: d.getMinutes() };
        };
  const at: (y: number, mo: number, d: number, h: number) => number = named
    ? (y, mo, d, h) => instantOf(named, y, mo, d, h)
    : utc
      ? (y, mo, d, h) => Date.UTC(y, mo - 1, d, h, 0, 0, 0)
      : (y, mo, d, h) => new Date(y, mo - 1, d, h, 0, 0, 0).getTime();

  // Start at the next whole minute
  let t = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const limit = afterMs + HORIZON_YEARS * 366 * 24 * 60 * MINUTE_MS;
  /** Moves forward to `next`, but always at least a minute, so a jump into a clock gap cannot loop. */
  const jump = (next: number) => {
    t = Math.max(next, t + MINUTE_MS);
  };

  while (t <= limit) {
    const p = get(t);

    if (!fields.month.has(p.mo)) {
      jump(at(p.mo === 12 ? p.y + 1 : p.y, p.mo === 12 ? 1 : p.mo + 1, 1, 0));
      continue;
    }
    const domOk = fields.dayOfMonth.has(p.d);
    const dowOk = fields.dayOfWeek.has(p.dow);
    const dayOk = fields.anyDayOfMonth || fields.anyDayOfWeek ? domOk && dowOk : domOk || dowOk;
    if (!dayOk) {
      jump(at(p.y, p.mo, p.d + 1, 0));
      continue;
    }
    if (!fields.hour.has(p.h)) {
      jump(at(p.y, p.mo, p.d, p.h + 1));
      continue;
    }
    if (!fields.minute.has(p.mi)) {
      t += MINUTE_MS;
      continue;
    }
    return t;
  }
  return null;
}
