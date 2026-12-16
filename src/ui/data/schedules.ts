/**
 * What the schedule screens need that is not React: turning the form a person fills in into the schedule the server
 * takes (and back, to edit one), the wording of a firing's outcome, and the initiative a schedule fires.
 */
import type { ScheduleSpec } from '../../core/scheduler/spec.js';
import type { CatchUpPolicy, OverlapPolicy, RunOutcome } from '../../core/scheduler/store.js';

export type Frequency = 'once' | 'interval' | 'daily' | 'weekdays' | 'weekly' | 'cron';
export type IntervalUnit = 'm' | 'h' | 'd';

export const FREQUENCIES: ReadonlyArray<{ value: Frequency; label: string }> = [
  { value: 'once', label: 'Once' },
  { value: 'interval', label: 'Every...' },
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Every week' },
  { value: 'cron', label: 'Cron expression' },
];

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** Everything the schedule fields edit. Text fields stay text until the form is turned into a schedule. */
export interface ScheduleForm {
  frequency: Frequency;
  /** `datetime-local` value: the browser's own wall clock. */
  at: string;
  every: string;
  unit: IntervalUnit;
  /** `HH:MM` */
  time: string;
  /** 0 = Sunday */
  weekday: number;
  cron: string;
  /** An IANA name; empty means the time of the machine the server runs on. */
  timezone: string;
  overlap: OverlapPolicy;
  /** `default` lets the server choose (a one-off runs late after downtime, a recurring one skips what it missed). */
  catchUp: CatchUpPolicy | 'default';
  /** Empty means no limit. */
  maxRuns: string;
}

/** The time zone of this browser, which is where the person means "9 o'clock". */
export const browserTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return '';
  }
};

const pad = (n: number) => String(n).padStart(2, '0');

/** `datetime-local` text for a moment, in the browser's time. */
export const toLocalInput = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;

export function defaultScheduleForm(now: Date = new Date(), timezone: string = browserTimeZone()): ScheduleForm {
  return {
    frequency: 'daily',
    at: toLocalInput(new Date(now.getTime() + 60 * 60_000)),
    every: '1',
    unit: 'h',
    time: '09:00',
    weekday: 1,
    cron: '0 9 * * 1-5',
    timezone,
    overlap: 'skip',
    catchUp: 'default',
    maxRuns: '',
  };
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export type FormResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** The schedule the form describes, or what is wrong with it. */
export function specFromForm(form: ScheduleForm, now: Date = new Date()): FormResult<ScheduleSpec> {
  const zone = form.timezone.trim();
  const inZone = zone ? { timezone: zone } : {};
  switch (form.frequency) {
    case 'once': {
      const at = new Date(form.at);
      if (!form.at || Number.isNaN(at.getTime())) return { ok: false, error: 'Pick the date and time to run it' };
      if (at.getTime() <= now.getTime()) return { ok: false, error: 'That time has already passed' };
      return { ok: true, value: { kind: 'once', at: at.toISOString() } };
    }
    case 'interval': {
      const n = Number(form.every);
      if (!form.every.trim() || !Number.isInteger(n) || n < 1) return { ok: false, error: 'Enter a whole number of 1 or more' };
      return { ok: true, value: { kind: 'interval', every: `${n}${form.unit}` } };
    }
    case 'daily':
    case 'weekdays':
    case 'weekly': {
      const match = TIME.exec(form.time);
      if (!match) return { ok: false, error: 'Enter the time as HH:MM, e.g. 09:00' };
      const days = form.frequency === 'daily' ? '*' : form.frequency === 'weekdays' ? '1-5' : String(form.weekday);
      return { ok: true, value: { kind: 'cron', expr: `${Number(match[2])} ${Number(match[1])} * * ${days}`, ...inZone } };
    }
    case 'cron': {
      const expr = form.cron.trim().replace(/\s+/g, ' ');
      if (!expr.startsWith('@') && expr.split(' ').length !== 5) return { ok: false, error: 'A cron expression has 5 fields: minute hour day-of-month month day-of-week' };
      return { ok: true, value: { kind: 'cron', expr, ...inZone } };
    }
  }
}

/** The form for an existing schedule, so it can be edited. A cron expression the presets cannot express stays a cron expression. */
export function formFromSpec(spec: ScheduleSpec, base: ScheduleForm = defaultScheduleForm()): ScheduleForm {
  switch (spec.kind) {
    case 'once':
      return { ...base, frequency: 'once', at: toLocalInput(new Date(spec.at)) };
    case 'interval': {
      const match = /^(\d+)([smhd])$/.exec(spec.every);
      if (!match) return { ...base, frequency: 'interval', every: '1', unit: 'h' };
      // Seconds are not offered; whole minutes are the nearest thing
      const [n, unit] = wholeUnit(Number(match[1]), match[2]);
      return { ...base, frequency: 'interval', every: String(n), unit };
    }
    case 'cron': {
      const timezone = spec.timezone ?? (spec.utc ? 'UTC' : '');
      const preset = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(spec.expr);
      if (preset && Number(preset[1]) < 60 && Number(preset[2]) < 24) {
        const time = `${pad(Number(preset[2]))}:${pad(Number(preset[1]))}`;
        if (preset[3] === '*') return { ...base, frequency: 'daily', time, timezone };
        if (preset[3] === '1-5') return { ...base, frequency: 'weekdays', time, timezone };
        return { ...base, frequency: 'weekly', time, weekday: Number(preset[3]), timezone };
      }
      return { ...base, frequency: 'cron', cron: spec.expr, timezone };
    }
  }
}

function wholeUnit(n: number, unit: string): [number, IntervalUnit] {
  if (unit === 's') return [Math.max(1, Math.round(n / 60)), 'm'];
  return [n, unit as IntervalUnit];
}

/**
 * Whether two schedules fire at the same times. A one-off is compared to the minute, since the form cannot say more, so
 * saving an edit that did not touch the time does not count as moving it.
 */
export function sameSpec(a: ScheduleSpec, b: ScheduleSpec): boolean {
  if (a.kind === 'once' && b.kind === 'once') return Math.floor(Date.parse(a.at) / 60_000) === Math.floor(Date.parse(b.at) / 60_000);
  return JSON.stringify(a) === JSON.stringify(b);
}

/** What the server takes besides the name, the schedule and the initiative; undefined fields are left to its defaults. */
export function optionsFromForm(form: ScheduleForm): FormResult<{ overlap: OverlapPolicy; catchUp?: CatchUpPolicy; maxRuns: number | null }> {
  let maxRuns: number | null = null;
  if (form.maxRuns.trim()) {
    maxRuns = Number(form.maxRuns);
    if (!Number.isInteger(maxRuns) || maxRuns < 1) return { ok: false, error: 'Stop after: a whole number of 1 or more, or leave it empty' };
  }
  return { ok: true, value: { overlap: form.overlap, ...(form.catchUp !== 'default' && { catchUp: form.catchUp }), maxRuns } };
}

// ---- how a firing reads ----

export interface OutcomeLabel {
  label: string;
  color: 'default' | 'success' | 'warning' | 'error' | 'info';
}

const OUTCOMES: Record<RunOutcome, OutcomeLabel> = {
  running: { label: 'Running', color: 'info' },
  completed: { label: 'Completed', color: 'success' },
  suspended: { label: 'Waiting for approval', color: 'warning' },
  failed: { label: 'Failed', color: 'error' },
  rejected: { label: 'Rejected by approver', color: 'default' },
  cancelled: { label: 'Stopped', color: 'default' },
  expired: { label: 'Expired', color: 'default' },
  skipped: { label: 'Skipped', color: 'default' },
  missed: { label: 'Missed', color: 'warning' },
};

export const outcomeLabel = (status: RunOutcome | null | undefined): OutcomeLabel => (status ? OUTCOMES[status] : { label: 'Not run yet', color: 'default' });

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

/** "in 3 hours", "5 minutes ago". */
export function relativeTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return 'never';
  const diff = Date.parse(iso) - nowMs;
  if (Number.isNaN(diff)) return 'unknown';
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, size] of UNITS) {
    if (Math.abs(diff) >= size) return format.format(Math.round(diff / size), unit);
  }
  return Math.abs(diff) < 10_000 ? 'now' : format.format(Math.round(diff / 1000), 'second');
}

// ---- what a schedule fires ----

export interface TaskTemplateInput {
  prompt: string;
  title?: string;
  targetDirectory?: string;
  budgetUsd?: number;
  highImpact?: boolean;
  referenceArtifactIds?: string[];
  workspaceRoot?: string;
  /** One agent to run each firing on its own. Absent or the team: the team's pipeline runs it. */
  assignee?: { kind: 'team' } | { kind: 'agent'; agentId: string } | null;
}

const firstLine = (prompt: string): string => {
  const line = prompt.trim().split('\n')[0];
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
};

/** The initiative a schedule fires, built the way a task on the board becomes one, but without the id: each firing gets its own. */
export function templateFromTask(input: TaskTemplateInput): Record<string, unknown> {
  return {
    title: input.title?.trim() || firstLine(input.prompt),
    description: input.prompt.trim(),
    requestedBy: 'Studio Orchestrator Operator',
    isHighImpact: Boolean(input.highImpact),
    ...(input.budgetUsd !== undefined && { allocatedBudgetUsd: input.budgetUsd }),
    targetDirectory: input.targetDirectory?.trim() || 'src',
    ...(input.workspaceRoot && { workspaceRoot: input.workspaceRoot }),
    ...(input.referenceArtifactIds?.length && { referenceArtifactIds: input.referenceArtifactIds }),
    ...(input.assignee?.kind === 'agent' && { assignee: input.assignee }),
  };
}

/** How a schedule reads to a person. */
export function whenText(spec: ScheduleSpec, serverZone = ''): string {
  switch (spec.kind) {
    case 'once':
      return `once, on ${new Date(spec.at).toLocaleString()}`;
    case 'interval':
      return `every ${spec.every}`;
    case 'cron':
      return `on cron '${spec.expr}' (${spec.timezone ?? (spec.utc ? 'UTC' : `server time${serverZone ? `, ${serverZone}` : ''}`)})`;
  }
}

/** Time zones this browser knows, for a picker; empty where the browser cannot list them. */
export function knownTimeZones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}
