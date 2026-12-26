/**
 * Fires initiatives on a timetable: once, every so often, or on a cron expression.
 *
 * A schedule is a template, not a run. Each firing turns the template into an ordinary initiative with a fresh id and
 * submits it through the same path as one the operator typed in, so everything that protects a manual run applies to a
 * scheduled one unchanged: a high-impact template suspends at the human approval gate and waits for a decision, the change
 * policy, sandbox and quality gate still judge the work, and the run is journalled and logged like any other. Nothing
 * here lifts a gate; `autonomousDelegation` is honoured only when the operator put it in the template themselves.
 *
 * Unattended spending is bounded by: no overlap by default (a firing is skipped while the previous one is still running
 * or waiting for approval, so approvals do not pile up), missed firings are not replayed after downtime unless the
 * schedule asks, a schedule is switched off after repeated failures, and `maxRuns` ends a recurring one.
 *
 * One server fires at a time. Servers sharing a schedule file compete for a lease kept in that file; the holder renews it
 * on every tick, and another takes over when it stops (the holder died) or lets go (a clean shutdown).
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { leaseFromEnv, type LeaseBackend } from '../utils/lease.js';
import { ServiceError } from '../server/initiative_service.js';
import {
  ScheduleStore,
  type CatchUpPolicy,
  type OverlapPolicy,
  type RunOutcome,
  type ScheduleRecord,
  type ScheduleRunRecord,
} from './store.js';
import { describeSpec, firstRun, MIN_INTERVAL_MS, nextRun, validateSpec, type ScheduleSpec } from './spec.js';

const SUSPENDED = 'SUSPENDED_AWAITING_APPROVAL';

/** What the scheduler needs from the server: to check a template, to run one, and to ask whether a run is still alive. */
export interface ScheduleLauncher {
  /** The application used when a schedule names none. */
  defaultApp(): string;
  /** Throws a `ServiceError` (404 unknown application, 400 or 403 invalid initiative) when the template could not run. */
  validate(app: string, initiative: Record<string, unknown>): void;
  /** Runs the initiative and resolves when it ends or parks at the approval gate; rejects when it cannot run. */
  launch(app: string, initiative: Record<string, unknown>): Promise<{ status: string; summary?: string }>;
  /** True while the initiative is running or waiting for a decision. */
  isActive(initiativeId: string): boolean;
}

/** Something that happened to a schedule's firing: it started, ended, was missed or skipped. */
export interface ScheduleEvent {
  scheduleId: string;
  name: string;
  state: 'fired' | 'completed' | 'failed' | 'cancelled' | 'missed' | 'skipped';
  initiativeId?: string;
  detail?: string;
  /** The schedule switched itself off because of this. */
  disabled?: boolean;
}

export interface SchedulerOptions {
  store: ScheduleStore;
  launcher: ScheduleLauncher;
  /** Injected in tests. */
  now?: () => number;
  /** How often due schedules are looked for. Default 15 seconds. */
  tickMs?: number;
  /** How late a firing may start and still count as on time. Later than this it is "missed". Default 5 minutes. */
  graceMs?: number;
  /** Consecutive failed firings after which a schedule is switched off. Default 3. */
  maxConsecutiveFailures?: number;
  /** How long a server keeps the right to fire after its last tick. Default four ticks, at least a minute. */
  leaseMs?: number;
  /** Where the lease is kept. Default: the schedule file (`PIPELINE_LEASE=redis` for Redis). */
  lease?: LeaseBackend;
  /** Shortest interval accepted. Default one minute. */
  minIntervalMs?: number;
  /** Most schedules that may exist. Default 100. */
  maxSchedules?: number;
  /** Where the scheduler reports what it did. Default: the console. */
  log?: (level: 'info' | 'warn', message: string) => void;
}

/** A schedule as the API shows it: times as ISO strings, plus when it will fire next. */
export interface ScheduleView {
  id: string;
  app: string;
  name: string;
  schedule: ScheduleSpec;
  /** Human-readable form of `schedule`. */
  when: string;
  initiative: Record<string, unknown>;
  enabled: boolean;
  overlap: OverlapPolicy;
  catchUp: CatchUpPolicy;
  maxRuns: number | null;
  runCount: number;
  failures: number;
  nextRunAt: string | null;
  /** The next few firings after `nextRunAt` would be listed here; empty when disabled. */
  upcoming: string[];
  lastRunAt: string | null;
  lastInitiativeId: string | null;
  lastStatus: RunOutcome | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  history?: Array<{
    initiativeId: string | null;
    scheduledFor: string;
    startedAt: string;
    finishedAt: string | null;
    status: RunOutcome;
    detail: string | null;
  }>;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const messageOf = (err: unknown): string => (err as { message?: string })?.message ?? String(err);
const UPCOMING_SHOWN = 3;
const MAX_NAME_CHARS = 100;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export class Scheduler {
  private readonly store: ScheduleStore;
  private readonly launcher: ScheduleLauncher;
  private readonly clock: () => number;
  private readonly tickMs: number;
  private readonly graceMs: number;
  private readonly maxFailures: number;
  private readonly minIntervalMs: number;
  private readonly maxSchedules: number;
  private readonly leaseMs: number;
  private readonly lease: LeaseBackend;
  /** Names this process in the lease. */
  private readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 6)}`;
  private leading = false;
  /** Firings of this process that have not ended, so a takeover does not mistake them for a dead server's. */
  private readonly liveRuns = new Set<number>();
  private readonly log: NonNullable<SchedulerOptions['log']>;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** Firings that have started and not yet ended or parked. */
  private readonly inflight = new Set<Promise<void>>();
  /** Deterministic slot keys (`sched:<id>:<scheduledFor>`) already launched, preventing double-fire on failover. */
  private readonly firedSlotKeys = new Set<string>();
  private readonly eventListeners = new Set<(event: ScheduleEvent) => void>();

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.launcher = options.launcher;
    this.clock = options.now ?? Date.now;
    this.tickMs = options.tickMs ?? 15_000;
    this.graceMs = options.graceMs ?? 5 * 60_000;
    this.maxFailures = options.maxConsecutiveFailures ?? 3;
    this.minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_MS;
    this.maxSchedules = options.maxSchedules ?? 100;
    this.leaseMs = options.leaseMs ?? Math.max(this.tickMs * 4, 60_000);
    this.lease = options.lease ?? leaseFromEnv(this.store.leases());
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Scheduler] ${message}`));
  }

  // ---- lifecycle ----

  /** Looks for due schedules now and on every tick. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.leading) {
      this.leading = false;
      // The lease runs out by itself if this fails
      void Promise.resolve(this.lease.release('scheduler', this.owner)).catch(() => undefined);
    }
  }

  /** True while this process is the one that fires schedules; false when another server sharing the file holds the lease. */
  get active(): boolean {
    return this.leading;
  }

  /** Resolves when every firing started so far has ended or parked (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  // ---- the operator's side ----

  create(raw: unknown): ScheduleView {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const now = this.clock();

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw new ServiceError(400, 'name is required');
    if (name.length > MAX_NAME_CHARS) throw new ServiceError(400, `name is longer than ${MAX_NAME_CHARS} characters`);
    if (this.store.list().length >= this.maxSchedules) throw new ServiceError(409, `At most ${this.maxSchedules} schedules may exist; delete one first`);

    const app = this.appOf(body.app);
    const spec = validateSpec(body.schedule, now, this.minIntervalMs);
    const initiative = this.templateOf(app, body.initiative, name);
    const overlap = this.enumOf<OverlapPolicy>(body.overlap, ['skip', 'allow'], 'skip', 'overlap');
    const catchUp = this.enumOf<CatchUpPolicy>(body.catchUp, ['skip', 'run-once'], spec.kind === 'once' ? 'run-once' : 'skip', 'catchUp');
    const maxRuns = this.maxRunsOf(body.maxRuns);
    const enabled = body.enabled === undefined ? true : body.enabled === true;

    const record = this.store.insert(
      { id: `sch-${randomUUID().slice(0, 8)}`, app, name, spec, initiative, enabled, overlap, catchUp, maxRuns, nextRunAt: firstRun(spec, now) },
      now
    );
    this.log('info', `created '${name}' (${record.id}, ${app}): ${describeSpec(spec)}`);
    return this.view(record);
  }

  list(app?: string): ScheduleView[] {
    return this.store.list(app).map((record) => this.view(record));
  }

  get(id: string): ScheduleView {
    return this.view(this.require(id), true);
  }

  update(id: string, raw: unknown): ScheduleView {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const current = this.require(id);
    const now = this.clock();
    const patch: Parameters<ScheduleStore['update']>[1] = {};

    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > MAX_NAME_CHARS) throw new ServiceError(400, `name must be 1-${MAX_NAME_CHARS} characters`);
      patch.name = name;
    }
    if (body.initiative !== undefined) patch.initiative = this.templateOf(current.app, body.initiative, patch.name ?? current.name);
    if (body.overlap !== undefined) patch.overlap = this.enumOf<OverlapPolicy>(body.overlap, ['skip', 'allow'], 'skip', 'overlap');
    if (body.catchUp !== undefined) patch.catchUp = this.enumOf<CatchUpPolicy>(body.catchUp, ['skip', 'run-once'], 'skip', 'catchUp');
    if (body.maxRuns !== undefined) patch.maxRuns = this.maxRunsOf(body.maxRuns);

    const respecified = body.schedule !== undefined;
    const spec = respecified ? validateSpec(body.schedule, now, this.minIntervalMs) : current.spec;
    if (respecified) patch.spec = spec;
    const enabled = body.enabled === undefined ? current.enabled : body.enabled === true;
    if (body.enabled !== undefined) patch.enabled = enabled;

    // A new timetable, or switching a schedule back on, starts from now; a stale `nextRunAt` would fire at once
    if (respecified || (enabled && !current.enabled)) {
      const next = firstRun(spec, now);
      if (enabled && (next === null || (spec.kind === 'once' && next <= now))) {
        throw new ServiceError(400, 'This schedule has no future time left to fire; give it a new schedule first');
      }
      patch.nextRunAt = next;
    }
    if (enabled && !current.enabled) {
      patch.failures = 0;
      patch.lastError = null;
    }
    return this.view(this.store.update(id, patch, now)!);
  }

  remove(id: string): void {
    this.require(id);
    this.store.remove(id);
    this.log('info', `deleted ${id}`);
  }

  /** Fires the schedule now, off its timetable. It does not change when it fires next or count toward `maxRuns`. */
  runNow(id: string): { initiativeId: string } {
    const schedule = this.require(id);
    if (schedule.overlap === 'skip' && this.stillActive(schedule)) {
      throw new ServiceError(409, `The previous run (${schedule.lastInitiativeId}) is still running or waiting for a decision`);
    }
    const now = this.clock();
    const initiativeId = this.newInitiativeId(schedule);
    this.store.markStarted(id, initiativeId, now);
    this.begin(schedule, initiativeId, now, now);
    return { initiativeId };
  }

  // ---- the clock's side ----

  /** Fires every schedule that is due. Safe to call at any time; a call while another is running does nothing. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.clock();
      const led = this.lead(now);
      if (!(typeof led === 'boolean' ? led : await led)) return;
      this.reconcile();
      for (const schedule of this.store.due(now)) {
        try {
          this.fireDue(schedule, now);
        } catch (err) {
          this.log('warn', `could not fire '${schedule.name}' (${schedule.id}): ${messageOf(err)}`);
        }
      }
    } catch (err) {
      this.log('warn', `tick failed: ${messageOf(err)}`);
    } finally {
      this.ticking = false;
    }
  }

  private leaseEpoch = 0;

  /** Current monotonic fencing epoch held for the scheduler leader lease. */
  currentLeaseEpoch(): number {
    return this.leaseEpoch;
  }

  /** Takes or renews the lease. A server that has just taken over closes the firings its predecessor left running. */
  private lead(now: number): boolean | Promise<boolean> {
    const apply = (held: boolean, epoch?: number) => {
      if (held && epoch !== undefined) this.leaseEpoch = epoch;
      return this.led(held, now);
    };
    try {
      if (this.lease.acquireFenced) {
        const res = this.lease.acquireFenced('scheduler', this.owner, this.leaseMs, now);
        if (res instanceof Promise) {
          return res.then(
            (r) => apply(r.acquired, r.epoch),
            (err) => {
              this.log('warn', `could not take the scheduler lease: ${messageOf(err)}`);
              return apply(false);
            }
          );
        }
        return apply(res.acquired, res.epoch);
      }
      const outcome = this.lease.acquire('scheduler', this.owner, this.leaseMs, now);
      if (typeof outcome === 'boolean') return apply(outcome);
      return outcome.then(
        (held) => apply(held),
        (err) => {
          this.log('warn', `could not take the scheduler lease: ${messageOf(err)}`);
          return apply(false);
        }
      );
    } catch (err) {
      this.log('warn', `could not take the scheduler lease: ${messageOf(err)}`);
      return apply(false);
    }
  }

  /** What follows from holding the lease, or not: a server that has just taken over closes what its predecessor left running. */
  private led(held: boolean, now: number): boolean {
    if (held && !this.leading) {
      this.log('info', 'this server now fires schedules');
      const abandoned = this.store.abandonRunning(now, [...this.liveRuns]);
      if (abandoned > 0) this.log('warn', `${abandoned} firing(s) were interrupted by the last shutdown`);
    } else if (!held && this.leading) {
      this.log('warn', 'another server now fires schedules; this one stands by');
    }
    this.leading = held;
    return held;
  }

  /** A firing marked as waiting for approval whose run no longer exists (it waited too long, or was lost) can never end by itself. */
  private reconcile(): void {
    for (const run of this.store.suspendedRuns()) {
      if (run.initiativeId && !this.launcher.isActive(run.initiativeId)) {
        this.finishRun(run.scheduleId, run.id, 'expired', 'No decision arrived: the run waited too long or was lost in a restart', run.initiativeId);
      }
    }
  }

  /**
   * How a firing that waited for approval ended, once the decision (or the operator's stop) has been dealt with. It
   * ignores initiatives no schedule made and firings that are not waiting, so the server can report every decision.
   */
  recordOutcome(initiativeId: string, outcome: { status: string; summary?: string } | { error: unknown }): void {
    const run = this.store.runByInitiative(initiativeId);
    if (!run || run.status !== 'suspended') return;
    const failed = 'error' in outcome;
    const status = failed ? (isCancelled(outcome.error) ? 'cancelled' : 'failed') : outcomeOf(outcome.status);
    if (status === 'suspended') return;
    const detail = failed ? messageOf(outcome.error) : (outcome.summary ?? outcome.status);
    this.finishRun(run.scheduleId, run.id, status, detail, initiativeId);
  }

  /** Called whenever a firing starts, ends, is missed or skipped. Returns the function that stops listening. */
  onEvent(listener: (event: ScheduleEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => void this.eventListeners.delete(listener);
  }

  private announce(event: ScheduleEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // a listener's failure never changes what the schedule does
      }
    }
  }

  private fireDue(schedule: ScheduleRecord, now: number): void {
    const due = schedule.nextRunAt!;
    const next = nextRun(schedule.spec, due, now);
    const late = now - due;

    if (late > this.graceMs && schedule.catchUp === 'skip') {
      const detail = `due ${iso(due)}, ${Math.round(late / 60_000)} min late; not replayed`;
      this.store.claim(schedule.id, { nextRunAt: next, fired: false, now });
      this.store.addRun({ scheduleId: schedule.id, initiativeId: null, scheduledFor: due, startedAt: now, finishedAt: now, status: 'missed', detail });
      this.store.finish(schedule.id, { status: 'missed', error: detail }, now);
      this.log('warn', `'${schedule.name}' missed a firing: ${detail}`);
      this.announce({ scheduleId: schedule.id, name: schedule.name, state: 'missed', detail });
      return;
    }

    if (schedule.overlap === 'skip' && this.stillActive(schedule)) {
      const detail = `previous run ${schedule.lastInitiativeId} is still running or waiting for a decision`;
      this.store.claim(schedule.id, { nextRunAt: next, fired: false, now });
      this.store.addRun({ scheduleId: schedule.id, initiativeId: null, scheduledFor: due, startedAt: now, finishedAt: now, status: 'skipped', detail });
      this.store.finish(schedule.id, { status: 'skipped', error: detail }, now);
      this.log('info', `'${schedule.name}' skipped a firing: ${detail}`);
      this.announce({ scheduleId: schedule.id, name: schedule.name, state: 'skipped', detail });
      return;
    }

    const initiativeId = this.newInitiativeId(schedule);
    this.store.claim(schedule.id, { nextRunAt: next, fired: true, now, initiativeId });
    // The last firing allowed: switch off now, so a restart before it ends cannot fire it again
    if (schedule.maxRuns !== null && schedule.runCount + 1 >= schedule.maxRuns) {
      this.store.update(schedule.id, { enabled: false }, now);
    }
    this.begin(schedule, initiativeId, due, now);
  }

  /** Starts one firing without waiting for it: a long run must not hold up the other schedules. */
  private begin(schedule: ScheduleRecord, initiativeId: string, scheduledFor: number, now: number): void {
    const idempotencyKey = `sched:${schedule.id}:${scheduledFor}`;
    if (this.firedSlotKeys.has(idempotencyKey)) {
      this.log('warn', `skipping duplicate firing slot ${idempotencyKey}`);
      return;
    }
    this.firedSlotKeys.add(idempotencyKey);
    if (this.firedSlotKeys.size > 500) {
      const oldest = this.firedSlotKeys.values().next().value;
      if (oldest !== undefined) this.firedSlotKeys.delete(oldest);
    }

    const runId = this.store.addRun({ scheduleId: schedule.id, initiativeId, scheduledFor, startedAt: now, finishedAt: null, status: 'running' });
    this.liveRuns.add(runId);
    this.log('info', `firing '${schedule.name}' (${schedule.id}) as ${initiativeId}`);
    this.announce({ scheduleId: schedule.id, name: schedule.name, state: 'fired', initiativeId });

    const work = Promise.resolve()
      .then(() =>
        this.launcher.launch(schedule.app, {
          ...schedule.initiative,
          initiativeId,
          idempotency_key: idempotencyKey,
          trustTier: 'T1_AUTOMATED_JOB',
        })
      )
      .then(
        (report) => {
          this.finishRun(schedule.id, runId, outcomeOf(report.status), report.summary ?? report.status);
        },
        (err) => this.finishRun(schedule.id, runId, isCancelled(err) ? 'cancelled' : 'failed', messageOf(err))
      )
      .catch((err) => this.log('warn', `could not record the end of ${initiativeId}: ${messageOf(err)}`));
    this.inflight.add(work);
    void work.finally(() => this.inflight.delete(work));
  }

  /** `initiativeId` is given for a firing that ended long after it started: only the schedule's latest firing speaks for the schedule. */
  private finishRun(scheduleId: string, runId: number, status: RunOutcome, detail: string, initiativeId?: string): void {
    const now = this.clock();
    this.liveRuns.delete(runId);
    this.store.finishRun(runId, status, now, detail);
    if (initiativeId && this.store.get(scheduleId)?.lastInitiativeId !== initiativeId) return;
    const after = this.store.finish(scheduleId, { status, error: status === 'failed' ? detail : null }, now);
    const disabled = status === 'failed' && after !== undefined && after.failures >= this.maxFailures && after.enabled;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      this.announce({ scheduleId, name: after?.name ?? scheduleId, state: status, ...(initiativeId && { initiativeId }), detail, ...(disabled && { disabled: true }) });
    }
    if (status === 'failed' && after && after.failures >= this.maxFailures && after.enabled) {
      this.store.update(scheduleId, { enabled: false, lastError: `${detail} (switched off after ${after.failures} failures in a row)` }, now);
      this.log('warn', `'${after.name}' (${scheduleId}) switched off after ${after.failures} failures in a row: ${detail}`);
    } else if (status === 'failed') {
      this.log('warn', `'${after?.name ?? scheduleId}' failed: ${detail}`);
    }
  }

  // ---- helpers ----

  private require(id: string): ScheduleRecord {
    const record = this.store.get(id);
    if (!record) throw new ServiceError(404, `Unknown schedule '${id}'`);
    return record;
  }

  private stillActive(schedule: ScheduleRecord): boolean {
    return schedule.lastInitiativeId !== null && this.launcher.isActive(schedule.lastInitiativeId);
  }

  private newInitiativeId(schedule: ScheduleRecord): string {
    return `${schedule.id}-${this.clock().toString(36)}-${randomUUID().slice(0, 4)}`;
  }

  private appOf(raw: unknown): string {
    if (raw === undefined || raw === null || raw === '') return this.launcher.defaultApp();
    if (typeof raw !== 'string') throw new ServiceError(400, 'app must be a string');
    return raw;
  }

  /** The initiative every firing is made from. It is checked now, as the application would check a submitted one. */
  private templateOf(app: string, raw: unknown, scheduleName: string): Record<string, unknown> {
    const given = asRecord(raw);
    if (!given) throw new ServiceError(400, 'initiative must be an object (title, description, ...)');
    // Each firing gets its own id; one in the template would make every firing the same initiative
    const { initiativeId: _ignored, ...rest } = given;
    const template = { requestedBy: `schedule: ${scheduleName}`, ...rest };
    this.launcher.validate(app, { ...template, initiativeId: 'schedule-check' });
    return template;
  }

  private enumOf<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, field: string): T {
    if (raw === undefined) return fallback;
    if (!allowed.includes(raw as T)) throw new ServiceError(400, `${field} must be ${allowed.map((a) => `'${a}'`).join(' or ')}`);
    return raw as T;
  }

  private maxRunsOf(raw: unknown): number | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) throw new ServiceError(400, 'maxRuns must be a whole number of 1 or more');
    return raw;
  }

  private view(record: ScheduleRecord, withHistory = false): ScheduleView {
    const now = this.clock();
    const view: ScheduleView = {
      id: record.id,
      app: record.app,
      name: record.name,
      schedule: record.spec,
      when: describeSpec(record.spec),
      initiative: record.initiative,
      enabled: record.enabled,
      overlap: record.overlap,
      catchUp: record.catchUp,
      maxRuns: record.maxRuns,
      runCount: record.runCount,
      failures: record.failures,
      nextRunAt: iso(record.enabled ? record.nextRunAt : null),
      upcoming: record.enabled && record.nextRunAt !== null ? this.following(record, now) : [],
      lastRunAt: iso(record.lastRunAt),
      lastInitiativeId: record.lastInitiativeId,
      lastStatus: record.lastStatus,
      lastError: record.lastError,
      createdAt: iso(record.createdAt)!,
      updatedAt: iso(record.updatedAt)!,
    };
    if (withHistory) view.history = this.store.history(record.id).map(historyView);
    return view;
  }

  /** The firings after the next one. */
  private following(record: ScheduleRecord, now: number): string[] {
    const times: string[] = [];
    let due = record.nextRunAt!;
    while (times.length < UPCOMING_SHOWN) {
      const after = nextRun(record.spec, due, Math.max(due, now));
      if (after === null) break;
      times.push(new Date(after).toISOString());
      due = after;
    }
    return times;
  }
}

const isCancelled = (err: unknown): boolean => (err as { name?: string })?.name === 'RunCancelledError';

/** How a finished run report reads as a firing's outcome. */
function outcomeOf(status: string): RunOutcome {
  if (
    status === SUSPENDED ||
    status === 'SUSPENDED_AWAITING_APPROVAL' ||
    status === 'SUSPENDED_AWAITING_CO_CEO_DECISION' ||
    status === 'AWAITING_APPROVAL' ||
    status === 'SUSPENDED_AWAITING' ||
    /SUSPENDED/i.test(status)
  ) return 'suspended';
  if (/FAIL/i.test(status)) return 'failed';
  if (/REJECT/i.test(status)) return 'rejected';
  return 'completed';
}

const historyView = (run: ScheduleRunRecord) => ({
  initiativeId: run.initiativeId,
  scheduledFor: iso(run.scheduledFor)!,
  startedAt: iso(run.startedAt)!,
  finishedAt: iso(run.finishedAt),
  status: run.status,
  detail: run.detail,
});
