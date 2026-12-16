/**
 * What the owner has granted, and what was done under it, kept in SQLite (`db/trust.db`, `PIPELINE_TRUST_DB`; `:memory:` or `off` keeps
 * it in the process).
 *
 * Three tables, none of which a model or an agent ever writes:
 *   grants   standing permissions the owner made: one profile, the work it covers, the highest risk, a daily allowance, an expiry.
 *   uses     every run that went ahead under a grant, what it was reserved against the allowance, what it cost, how it ended.
 *   events   an audit trail of every decision about trust: grants made and revoked, gates opened, budgets extended, and by what route.
 */
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { isRiskLevel, type RiskLevel } from './risk.js';

/** The highest level a grant may cover. `high` is never grantable. */
export type GrantRisk = Exclude<RiskLevel, 'high'>;

/** How the owner reached the system when they decided: the app, a typed or spoken chat message, a verified messaging channel. */
export type DecisionRoute = 'ui' | 'chat' | 'voice' | 'channel' | 'api';

export interface TrustGrant {
  id: string;
  /** The profile (application) whose work it covers. */
  profile: string;
  /** Words that narrow it to one kind of work: a task is covered when its title or description holds any. Empty: all of the profile's work. */
  keywords: string[];
  maxRisk: GrantRisk;
  /** The most that runs under this grant may be reserved or spent in a local day. */
  dailyBudgetUsd: number;
  /** The most one run under it may cost. A run is stopped when it reaches this, so it is also what the run is reserved at. */
  maxRunUsd: number;
  maxRunsPerDay: number;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  createdVia: DecisionRoute;
  note?: string;
}

/** A standing permission for the house: Seraph may act on these guarded devices without asking, a number of times a day, until a date. */
export interface DeviceGrant {
  id: string;
  /** Entity-id patterns (`climate.living_room`, `switch.office_*`). Locks, alarms and cameras can never be named. */
  patterns: string[];
  maxActionsPerDay: number;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  createdVia: DecisionRoute;
  note?: string;
}

export interface GrantUse {
  id: number;
  grantId: string;
  taskId: string;
  profile: string;
  at: number;
  risk: RiskLevel;
  reservedUsd: number;
  /** What the task had cost before this run began, so the run's own cost is the difference. */
  baselineUsd: number;
  costUsd?: number;
  /** Absent while the run is under way; then how it ended: completed, failed, rejected, cancelled. */
  outcome?: string;
  /** The run ended well and its change needed no review. Absent until it ends. */
  clean?: boolean;
  settledAt?: number;
}

export interface TrustEvent {
  id: number;
  at: number;
  kind: string;
  via: string;
  subject: string;
  detail: string;
}

interface GrantRow {
  id: string;
  profile: string;
  keywords: string;
  max_risk: string;
  daily_budget_usd: number;
  max_run_usd: number;
  max_runs_per_day: number;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  created_via: string;
  note: string | null;
}

interface UseRow {
  id: number;
  grant_id: string;
  task_id: string;
  profile: string;
  at: number;
  risk: string;
  reserved_usd: number;
  baseline_usd: number;
  cost_usd: number | null;
  outcome: string | null;
  clean: number | null;
  settled_at: number | null;
}

interface DeviceGrantRow {
  id: string;
  patterns: string;
  max_actions_per_day: number;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  created_via: string;
  note: string | null;
}

const toDeviceGrant = (r: DeviceGrantRow): DeviceGrant => ({
  id: r.id,
  patterns: JSON.parse(r.patterns) as string[],
  maxActionsPerDay: r.max_actions_per_day,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  ...(r.revoked_at !== null && { revokedAt: r.revoked_at }),
  createdVia: r.created_via as DecisionRoute,
  ...(r.note && { note: r.note }),
});

const toGrant = (r: GrantRow): TrustGrant => ({
  id: r.id,
  profile: r.profile,
  keywords: JSON.parse(r.keywords) as string[],
  maxRisk: r.max_risk === 'medium' ? 'medium' : 'low',
  dailyBudgetUsd: r.daily_budget_usd,
  maxRunUsd: r.max_run_usd,
  maxRunsPerDay: r.max_runs_per_day,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  ...(r.revoked_at !== null && { revokedAt: r.revoked_at }),
  createdVia: r.created_via as DecisionRoute,
  ...(r.note && { note: r.note }),
});

const toUse = (r: UseRow): GrantUse => ({
  id: r.id,
  grantId: r.grant_id,
  taskId: r.task_id,
  profile: r.profile,
  at: r.at,
  risk: isRiskLevel(r.risk) ? r.risk : 'high',
  reservedUsd: r.reserved_usd,
  baselineUsd: r.baseline_usd,
  ...(r.cost_usd !== null && { costUsd: r.cost_usd }),
  ...(r.outcome !== null && { outcome: r.outcome }),
  ...(r.clean !== null && { clean: r.clean === 1 }),
  ...(r.settled_at !== null && { settledAt: r.settled_at }),
});

export function trustDbFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PIPELINE_TRUST_DB?.trim();
  if (!raw) return `${DB_DIR}/trust.db`;
  return /^(off|memory|:memory:)$/i.test(raw) ? ':memory:' : raw;
}

export class TrustStore {
  private readonly db: Database.Database;

  constructor(file: string = trustDbFromEnv()) {
    this.db = openDatabase(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trust_grants (
        id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        keywords TEXT NOT NULL,
        max_risk TEXT NOT NULL,
        daily_budget_usd REAL NOT NULL,
        max_run_usd REAL NOT NULL DEFAULT 1,
        max_runs_per_day INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        created_via TEXT NOT NULL,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS trust_uses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grant_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        profile TEXT NOT NULL,
        at INTEGER NOT NULL,
        risk TEXT NOT NULL,
        reserved_usd REAL NOT NULL,
        baseline_usd REAL NOT NULL DEFAULT 0,
        cost_usd REAL,
        outcome TEXT,
        clean INTEGER,
        settled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS trust_uses_by_grant ON trust_uses (grant_id, at);
      CREATE INDEX IF NOT EXISTS trust_uses_by_task ON trust_uses (task_id);
      CREATE TABLE IF NOT EXISTS trust_device_grants (
        id TEXT PRIMARY KEY,
        patterns TEXT NOT NULL,
        max_actions_per_day INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        created_via TEXT NOT NULL,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS trust_device_uses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grant_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        service TEXT NOT NULL,
        entities TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trust_device_uses_by_grant ON trust_device_uses (grant_id, at);
      CREATE TABLE IF NOT EXISTS trust_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        via TEXT NOT NULL,
        subject TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trust_events_by_kind ON trust_events (kind, subject, at);
    `);
    // A file made before grants had a per-run limit
    const columns = this.db.prepare('PRAGMA table_info(trust_grants)').all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'max_run_usd')) this.db.exec('ALTER TABLE trust_grants ADD COLUMN max_run_usd REAL NOT NULL DEFAULT 1');
  }

  close(): void {
    this.db.close();
  }

  // ---- grants ----

  addGrant(grant: Omit<TrustGrant, 'id'>): TrustGrant {
    const id = `g-${randomBytes(4).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO trust_grants (id, profile, keywords, max_risk, daily_budget_usd, max_run_usd, max_runs_per_day, created_at, expires_at, created_via, note)
         VALUES (@id, @profile, @keywords, @maxRisk, @dailyBudgetUsd, @maxRunUsd, @maxRunsPerDay, @createdAt, @expiresAt, @createdVia, @note)`
      )
      .run({ ...grant, id, keywords: JSON.stringify(grant.keywords), note: grant.note ?? null });
    return this.grant(id)!;
  }

  grant(id: string): TrustGrant | undefined {
    const row = this.db.prepare('SELECT * FROM trust_grants WHERE id = ?').get(id) as GrantRow | undefined;
    return row ? toGrant(row) : undefined;
  }

  /** Every grant, newest first. */
  grants(): TrustGrant[] {
    return (this.db.prepare('SELECT * FROM trust_grants ORDER BY created_at DESC, rowid DESC').all() as GrantRow[]).map(toGrant);
  }

  /** The grants in force at `now`: not revoked, not expired. */
  activeGrants(now: number): TrustGrant[] {
    return (this.db.prepare('SELECT * FROM trust_grants WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, rowid DESC').all(now) as GrantRow[]).map(toGrant);
  }

  revokeGrant(id: string, now: number): boolean {
    return this.db.prepare('UPDATE trust_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id).changes > 0;
  }

  // ---- device grants ----

  addDeviceGrant(grant: Omit<DeviceGrant, 'id'>): DeviceGrant {
    const id = `d-${randomBytes(4).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO trust_device_grants (id, patterns, max_actions_per_day, created_at, expires_at, created_via, note)
         VALUES (@id, @patterns, @maxActionsPerDay, @createdAt, @expiresAt, @createdVia, @note)`
      )
      .run({ ...grant, id, patterns: JSON.stringify(grant.patterns), note: grant.note ?? null });
    return this.deviceGrant(id)!;
  }

  deviceGrant(id: string): DeviceGrant | undefined {
    const row = this.db.prepare('SELECT * FROM trust_device_grants WHERE id = ?').get(id) as DeviceGrantRow | undefined;
    return row ? toDeviceGrant(row) : undefined;
  }

  deviceGrants(): DeviceGrant[] {
    return (this.db.prepare('SELECT * FROM trust_device_grants ORDER BY created_at DESC, rowid DESC').all() as DeviceGrantRow[]).map(toDeviceGrant);
  }

  activeDeviceGrants(now: number): DeviceGrant[] {
    return (this.db.prepare('SELECT * FROM trust_device_grants WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, rowid DESC').all(now) as DeviceGrantRow[]).map(toDeviceGrant);
  }

  revokeDeviceGrant(id: string, now: number): boolean {
    return this.db.prepare('UPDATE trust_device_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id).changes > 0;
  }

  addDeviceUse(grantId: string, at: number, service: string, entities: readonly string[]): void {
    this.db.prepare('INSERT INTO trust_device_uses (grant_id, at, service, entities) VALUES (?, ?, ?, ?)').run(grantId, at, service, JSON.stringify(entities));
  }

  deviceUsesSince(grantId: string, since: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM trust_device_uses WHERE grant_id = ? AND at >= ?').get(grantId, since) as { n: number }).n;
  }

  // ---- uses ----

  addUse(use: { grantId: string; taskId: string; profile: string; at: number; risk: RiskLevel; reservedUsd: number; baselineUsd: number }): GrantUse {
    const info = this.db
      .prepare('INSERT INTO trust_uses (grant_id, task_id, profile, at, risk, reserved_usd, baseline_usd) VALUES (@grantId, @taskId, @profile, @at, @risk, @reservedUsd, @baselineUsd)')
      .run(use);
    return toUse(this.db.prepare('SELECT * FROM trust_uses WHERE id = ?').get(info.lastInsertRowid) as UseRow);
  }

  /** Forgets the open use of a task whose decision was refused: it never ran, so it counts for nothing. */
  voidUse(taskId: string): void {
    this.db.prepare('DELETE FROM trust_uses WHERE task_id = ? AND outcome IS NULL').run(taskId);
  }

  /** The open use of a task (a run approved under a grant that has not ended), if any. */
  openUse(taskId: string): GrantUse | undefined {
    const row = this.db.prepare('SELECT * FROM trust_uses WHERE task_id = ? AND outcome IS NULL ORDER BY id DESC LIMIT 1').get(taskId) as UseRow | undefined;
    return row ? toUse(row) : undefined;
  }

  settleUse(id: number, ending: { outcome: string; costUsd: number; clean: boolean; at: number }): void {
    this.db
      .prepare('UPDATE trust_uses SET outcome = @outcome, cost_usd = @costUsd, clean = @clean, settled_at = @at WHERE id = @id AND outcome IS NULL')
      .run({ id, outcome: ending.outcome, costUsd: ending.costUsd, clean: ending.clean ? 1 : 0, at: ending.at });
  }

  /** The uses of a grant since `since`, oldest first. */
  usesOf(grantId: string, since = 0): GrantUse[] {
    return (this.db.prepare('SELECT * FROM trust_uses WHERE grant_id = ? AND at >= ? ORDER BY id').all(grantId, since) as UseRow[]).map(toUse);
  }

  /** The uses of a profile since `since`, newest first. */
  usesOfProfile(profile: string, since: number, limit = 200): GrantUse[] {
    return (this.db.prepare('SELECT * FROM trust_uses WHERE profile = ? AND at >= ? ORDER BY id DESC LIMIT ?').all(profile, since, limit) as UseRow[]).map(toUse);
  }

  /** What runs under a grant have been reserved against the allowance since `since`: the cost once it ended, the reservation until then. */
  spentUnder(grantId: string, since: number): { usd: number; runs: number } {
    const row = this.db
      .prepare('SELECT COUNT(*) AS runs, COALESCE(SUM(COALESCE(cost_usd, reserved_usd)), 0) AS usd FROM trust_uses WHERE grant_id = ? AND at >= ?')
      .get(grantId, since) as { runs: number; usd: number };
    return { usd: row.usd, runs: row.runs };
  }

  // ---- events ----

  record(kind: string, via: string, subject: string, detail: string, at: number): void {
    this.db.prepare('INSERT INTO trust_events (at, kind, via, subject, detail) VALUES (?, ?, ?, ?, ?)').run(at, kind, via, subject, detail.slice(0, 500));
  }

  events(limit = 50, kind?: string): TrustEvent[] {
    const rows = (kind
      ? this.db.prepare('SELECT * FROM trust_events WHERE kind = ? ORDER BY id DESC LIMIT ?').all(kind, limit)
      : this.db.prepare('SELECT * FROM trust_events ORDER BY id DESC LIMIT ?').all(limit)) as TrustEvent[];
    return rows;
  }

  /** When something was last recorded about `subject` under `kind`, or 0. */
  lastEvent(kind: string, subject: string): number {
    const row = this.db.prepare('SELECT MAX(at) AS at FROM trust_events WHERE kind = ? AND subject = ?').get(kind, subject) as { at: number | null };
    return row.at ?? 0;
  }
}
