/**
 * Durable schedules and the history of what they fired.
 *
 * A schedule holds an initiative *template*: everything but the id, which is made per firing, so each firing is an
 * ordinary initiative with its own approval gate, journal and log. The file is opened on first use (importing this module
 * creates nothing) and is git-ignored; it holds task descriptions, so it is as sensitive as the tasks themselves.
 */
import type Database from 'better-sqlite3';
import { LEASE_TABLE_SQL, acquireSqlLease, releaseSqlLease, sqlLease, type LeaseBackend } from '../utils/lease.js';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { ScheduleSpec } from './spec.js';

/** `skip`: do not fire while the previous firing is still running or waiting for approval. `allow`: fire regardless. */
export type OverlapPolicy = 'skip' | 'allow';
/** What to do when a firing was missed by more than the grace period: `skip` it, or `run-once` late. */
export type CatchUpPolicy = 'skip' | 'run-once';

/**
 * How a firing stands. `suspended` is waiting for an approval decision; it ends as `completed`, `failed`, `rejected` (the
 * approver said no), `cancelled` (the operator stopped it) or `expired` (nobody decided in time, or the run was lost).
 */
export type RunOutcome = 'running' | 'completed' | 'suspended' | 'failed' | 'rejected' | 'cancelled' | 'expired' | 'skipped' | 'missed';

export interface ScheduleRecord {
  id: string;
  /** The application (profile) whose pipeline the firings run on. */
  app: string;
  name: string;
  spec: ScheduleSpec;
  /** The initiative every firing is made from, without `initiativeId`. */
  initiative: Record<string, unknown>;
  enabled: boolean;
  overlap: OverlapPolicy;
  catchUp: CatchUpPolicy;
  /** Stops (disables) the schedule after this many firings. */
  maxRuns: number | null;
  runCount: number;
  /** Failed firings in a row; reset by a firing that did not fail. */
  failures: number;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastInitiativeId: string | null;
  lastStatus: RunOutcome | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleRunRecord {
  id: number;
  scheduleId: string;
  initiativeId: string | null;
  /** When the firing was due. */
  scheduledFor: number;
  startedAt: number;
  finishedAt: number | null;
  status: RunOutcome;
  detail: string | null;
}

/** Firings remembered per schedule; the oldest go first. */
export const MAX_HISTORY_PER_SCHEDULE = 50;
const DETAIL_CHARS = 500;

interface ScheduleRow {
  id: string;
  app: string;
  name: string;
  spec: string;
  initiative: string;
  enabled: number;
  overlap: OverlapPolicy;
  catch_up: CatchUpPolicy;
  max_runs: number | null;
  run_count: number;
  failures: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_initiative_id: string | null;
  last_status: RunOutcome | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  id: number;
  schedule_id: string;
  initiative_id: string | null;
  scheduled_for: number;
  started_at: number;
  finished_at: number | null;
  status: RunOutcome;
  detail: string | null;
}

const toSchedule = (r: ScheduleRow): ScheduleRecord => ({
  id: r.id,
  app: r.app,
  name: r.name,
  spec: JSON.parse(r.spec) as ScheduleSpec,
  initiative: JSON.parse(r.initiative) as Record<string, unknown>,
  enabled: r.enabled === 1,
  overlap: r.overlap,
  catchUp: r.catch_up,
  maxRuns: r.max_runs,
  runCount: r.run_count,
  failures: r.failures,
  nextRunAt: r.next_run_at,
  lastRunAt: r.last_run_at,
  lastInitiativeId: r.last_initiative_id,
  lastStatus: r.last_status,
  lastError: r.last_error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toRun = (r: RunRow): ScheduleRunRecord => ({
  id: r.id,
  scheduleId: r.schedule_id,
  initiativeId: r.initiative_id,
  scheduledFor: r.scheduled_for,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  status: r.status,
  detail: r.detail,
});

/** Error text goes into history and the API, so it is cleaned like any log line. */
const cleanDetail = (text: string | null | undefined): string | null =>
  text ? String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim().slice(0, DETAIL_CHARS) : null;

export type NewSchedule = Pick<ScheduleRecord, 'id' | 'app' | 'name' | 'spec' | 'initiative' | 'enabled' | 'overlap' | 'catchUp' | 'maxRuns' | 'nextRunAt'>;

export class ScheduleStore {
  private conn: Database.Database | null = null;

  /** `:memory:` keeps schedules in the process. */
  constructor(private readonly dbPath: string = ':memory:') {}

  /** Which server fires schedules, when several share this file (see `utils/lease.ts`). */
  leases(): LeaseBackend {
    return sqlLease(() => this.db);
  }

  /** Takes or renews the firing lease for `owner` until `now + ttlMs`; false while another owner holds an unexpired one. */
  acquireLease(owner: string, now: number, ttlMs: number): boolean {
    return acquireSqlLease(this.db, 'scheduler', owner, ttlMs, now);
  }

  releaseLease(owner: string): void {
    releaseSqlLease(this.db, 'scheduler', owner);
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        ${LEASE_TABLE_SQL}
        CREATE TABLE IF NOT EXISTS schedules (
          id TEXT PRIMARY KEY,
          app TEXT NOT NULL,
          name TEXT NOT NULL,
          spec TEXT NOT NULL,
          initiative TEXT NOT NULL,
          enabled INTEGER NOT NULL,
          overlap TEXT NOT NULL,
          catch_up TEXT NOT NULL,
          max_runs INTEGER,
          run_count INTEGER NOT NULL DEFAULT 0,
          failures INTEGER NOT NULL DEFAULT 0,
          next_run_at INTEGER,
          last_run_at INTEGER,
          last_initiative_id TEXT,
          last_status TEXT,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS schedules_due ON schedules (enabled, next_run_at);
        CREATE TABLE IF NOT EXISTS schedule_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          schedule_id TEXT NOT NULL,
          initiative_id TEXT,
          scheduled_for INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          status TEXT NOT NULL,
          detail TEXT
        );
        CREATE INDEX IF NOT EXISTS schedule_runs_by_schedule ON schedule_runs (schedule_id, id);
        CREATE INDEX IF NOT EXISTS schedule_runs_by_initiative ON schedule_runs (initiative_id);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  insert(schedule: NewSchedule, now: number): ScheduleRecord {
    this.db
      .prepare(
        `INSERT INTO schedules (id, app, name, spec, initiative, enabled, overlap, catch_up, max_runs, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        schedule.id,
        schedule.app,
        schedule.name,
        JSON.stringify(schedule.spec),
        JSON.stringify(schedule.initiative),
        schedule.enabled ? 1 : 0,
        schedule.overlap,
        schedule.catchUp,
        schedule.maxRuns,
        schedule.nextRunAt,
        now,
        now
      );
    return this.get(schedule.id)!;
  }

  get(id: string): ScheduleRecord | undefined {
    const row = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
    return row && toSchedule(row);
  }

  list(app?: string): ScheduleRecord[] {
    const rows = (app === undefined
      ? this.db.prepare('SELECT * FROM schedules ORDER BY created_at, id').all()
      : this.db.prepare('SELECT * FROM schedules WHERE app = ? ORDER BY created_at, id').all(app)) as ScheduleRow[];
    return rows.map(toSchedule);
  }

  /** Enabled schedules whose next firing is at or before `now`, earliest first. */
  due(now: number): ScheduleRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, id')
      .all(now) as ScheduleRow[];
    return rows.map(toSchedule);
  }

  /** Changes the fields the operator may edit. Returns the record, or undefined when it does not exist. */
  update(
    id: string,
    patch: Partial<Pick<ScheduleRecord, 'name' | 'spec' | 'initiative' | 'enabled' | 'overlap' | 'catchUp' | 'maxRuns' | 'nextRunAt' | 'failures' | 'lastError'>>,
    now: number
  ): ScheduleRecord | undefined {
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (column: string, value: unknown) => (sets.push(`${column} = ?`), values.push(value));
    if (patch.name !== undefined) set('name', patch.name);
    if (patch.spec !== undefined) set('spec', JSON.stringify(patch.spec));
    if (patch.initiative !== undefined) set('initiative', JSON.stringify(patch.initiative));
    if (patch.enabled !== undefined) set('enabled', patch.enabled ? 1 : 0);
    if (patch.overlap !== undefined) set('overlap', patch.overlap);
    if (patch.catchUp !== undefined) set('catch_up', patch.catchUp);
    if (patch.maxRuns !== undefined) set('max_runs', patch.maxRuns);
    if (patch.nextRunAt !== undefined) set('next_run_at', patch.nextRunAt);
    if (patch.failures !== undefined) set('failures', patch.failures);
    if (patch.lastError !== undefined) set('last_error', cleanDetail(patch.lastError));
    set('updated_at', now);
    this.db.prepare(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    return this.get(id);
  }

  remove(id: string): boolean {
    this.db.prepare('DELETE FROM schedule_runs WHERE schedule_id = ?').run(id);
    return this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0;
  }

  /**
   * Takes a due firing: moves the schedule on to its next time (or disables it when it has none) and counts the firing,
   * in one step, so a second tick, or a restart, cannot fire the same time twice.
   */
  claim(id: string, claim: { nextRunAt: number | null; fired: boolean; now: number; initiativeId?: string }): void {
    this.db
      .prepare(
        `UPDATE schedules SET
           next_run_at = @next,
           enabled = CASE WHEN @next IS NULL THEN 0 ELSE enabled END,
           run_count = run_count + @fired,
           last_run_at = CASE WHEN @fired = 1 THEN @now ELSE last_run_at END,
           last_status = CASE WHEN @fired = 1 THEN 'running' ELSE last_status END,
           last_initiative_id = COALESCE(@initiativeId, last_initiative_id),
           updated_at = @now
         WHERE id = @id`
      )
      .run({ id, next: claim.nextRunAt, fired: claim.fired ? 1 : 0, now: claim.now, initiativeId: claim.initiativeId ?? null });
  }

  /** Notes a firing the operator asked for. It leaves the schedule's own timetable and run count alone. */
  markStarted(id: string, initiativeId: string, now: number): void {
    this.db
      .prepare("UPDATE schedules SET last_run_at = ?, last_status = 'running', last_initiative_id = ?, updated_at = ? WHERE id = ?")
      .run(now, initiativeId, now, id);
  }

  /** Writes how the latest firing ended. A failure counts toward auto-disabling; anything else clears the count. */
  finish(id: string, outcome: { status: RunOutcome; error?: string | null; disable?: boolean }, now: number): ScheduleRecord | undefined {
    const failed = outcome.status === 'failed';
    this.db
      .prepare(
        `UPDATE schedules SET
           last_status = ?,
           last_error = ?,
           failures = CASE WHEN ? = 1 THEN failures + 1 WHEN ? IN ('completed') THEN 0 ELSE failures END,
           enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
           updated_at = ?
         WHERE id = ?`
      )
      .run(outcome.status, cleanDetail(outcome.error), failed ? 1 : 0, outcome.status, outcome.disable ? 1 : 0, now, id);
    return this.get(id);
  }

  addRun(run: Omit<ScheduleRunRecord, 'id' | 'detail'> & { detail?: string | null }): number {
    const result = this.db
      .prepare('INSERT INTO schedule_runs (schedule_id, initiative_id, scheduled_for, started_at, finished_at, status, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(run.scheduleId, run.initiativeId, run.scheduledFor, run.startedAt, run.finishedAt, run.status, cleanDetail(run.detail));
    this.db
      .prepare('DELETE FROM schedule_runs WHERE schedule_id = ? AND id <= (SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)')
      .run(run.scheduleId, run.scheduleId, MAX_HISTORY_PER_SCHEDULE);
    return Number(result.lastInsertRowid);
  }

  finishRun(runId: number, status: RunOutcome, finishedAt: number, detail?: string | null): void {
    this.db.prepare('UPDATE schedule_runs SET status = ?, finished_at = ?, detail = ? WHERE id = ?').run(status, finishedAt, cleanDetail(detail), runId);
  }

  /** The firing of that initiative, if a schedule made it. */
  runByInitiative(initiativeId: string): ScheduleRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM schedule_runs WHERE initiative_id = ? ORDER BY id DESC LIMIT 1').get(initiativeId) as RunRow | undefined;
    return row && toRun(row);
  }

  /** Firings waiting for an approval decision. */
  suspendedRuns(): ScheduleRunRecord[] {
    return (this.db.prepare("SELECT * FROM schedule_runs WHERE status = 'suspended'").all() as RunRow[]).map(toRun);
  }

  /** Newest first. */
  history(scheduleId: string, limit = 20): ScheduleRunRecord[] {
    const rows = this.db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?').all(scheduleId, limit) as RunRow[];
    return rows.map(toRun);
  }

  abandonRunning(now: number, except: readonly number[] = []): number {
    const marks = except.map(() => '?').join(', ');
    return this.db
      .prepare(
        `UPDATE schedule_runs SET status = 'failed', finished_at = ?, detail = 'interrupted by a server restart'
         WHERE status = 'running'${except.length ? ` AND id NOT IN (${marks})` : ''}`
      )
      .run(now, ...except).changes;
  }
}

/**
 * The store the server uses, from `PIPELINE_SCHEDULE_DB` (a file path; default `db/schedules.db`). `off`, `0`, `false` or
 * `no` turns scheduling off.
 */
export function scheduleStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ScheduleStore | undefined {
  const setting = env.PIPELINE_SCHEDULE_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  return new ScheduleStore(setting || `${DB_DIR}/schedules.db`);
}
