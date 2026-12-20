/**
 * Unified, append-only SQLite replayable event ledger keyed by `(runId, seq)`.
 *
 * Guarantees:
 * - Monotonic `(initiativeId, leaseEpoch)` fencing prevents stale writers from mutating a superseded run.
 * - Explicit lifecycle states (`running`, `checkpoint`, `suspended`, `blocked_by_env`, `rolled_back`, `done`, `error`).
 * - Deterministic byte- and count-capped trimming that NEVER silently drops terminal, checkpoint, or error events.
 * - Survives server respawns so re-attaching clients can replay missed events from SQLite.
 */
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';
import { StaleEpochError } from '../utils/lease.js';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';

export type LedgerRunStatus =
  | 'running'
  | 'checkpoint'
  | 'suspended'
  | 'blocked_by_env'
  | 'rolled_back'
  | 'done'
  | 'error';

export interface LedgerRunRecord {
  runId: string;
  initiativeId: string;
  tenantId: string;
  sessionKey?: string;
  leaseEpoch: number;
  ownerKey?: string;
  status: LedgerRunStatus;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  byteSize: number;
  trimmedEvents: number;
}

export interface LedgerEventRow {
  runId: string;
  seq: number;
  event: string;
  at: number;
  leaseEpoch: number;
  payload: string;
  bytes: number;
  protected: boolean;
}

export interface ReplayEventLedgerOptions {
  /** Max retained payload bytes per run before trimming oldest non-protected events (default: 2 MB). */
  maxBytesPerRun?: number;
  /** Max retained events per run before trimming oldest non-protected events (default: 5000). */
  maxEventsPerRun?: number;
  /** Hard ceiling on retained protected events per run so pathological error floods cannot starve disk (default: 256). */
  maxProtectedEventsPerRun?: number;
  /** Max runs retained in the ledger (default: 200). */
  maxRuns?: number;
  /** Optional max age of finished runs in ms before TTL pruning (0 disables TTL pruning; default: 30 days). */
  maxAgeMs?: number;
  clock?: () => number;
}

const PROTECTED_EVENTS = new Set([
  'result',
  'error',
  'checkpoint',
  'suspended',
  'blocked_by_env',
  'rolled_back',
  'approval_required',
  'tool_error',
]);

export function isProtectedLedgerEvent(event: string): boolean {
  const lower = event.toLowerCase();
  return PROTECTED_EVENTS.has(lower) || lower.endsWith('_error') || lower.endsWith(':error');
}

export class ReplayEventLedger {
  private conn: Database.Database | null = null;
  private readonly maxBytesPerRun: number;
  private readonly maxEventsPerRun: number;
  private readonly maxProtectedEventsPerRun: number;
  private readonly maxRuns: number;
  private readonly maxAgeMs: number;
  private readonly clock: () => number;

  constructor(
    private readonly dbPath: string = ':memory:',
    options: ReplayEventLedgerOptions = {}
  ) {
    this.maxBytesPerRun = Math.max(256, options.maxBytesPerRun ?? 2 * 1024 * 1024);
    this.maxEventsPerRun = Math.max(4, options.maxEventsPerRun ?? 5000);
    this.maxProtectedEventsPerRun = Math.max(2, options.maxProtectedEventsPerRun ?? Math.min(256, this.maxEventsPerRun));
    this.maxRuns = Math.max(10, options.maxRuns ?? 200);
    this.maxAgeMs = options.maxAgeMs !== undefined ? Math.max(0, options.maxAgeMs) : 30 * 24 * 60 * 60 * 1000;
    this.clock = options.clock ?? Date.now;
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS replay_runs (
          run_id TEXT PRIMARY KEY,
          initiative_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL DEFAULT 'default',
          session_key TEXT,
          lease_epoch INTEGER NOT NULL DEFAULT 1,
          owner_key TEXT,
          status TEXT NOT NULL DEFAULT 'running',
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER,
          byte_size INTEGER NOT NULL DEFAULT 0,
          trimmed_events INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS replay_runs_initiative ON replay_runs (initiative_id, lease_epoch DESC);

        CREATE TABLE IF NOT EXISTS replay_events (
          run_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event TEXT NOT NULL,
          at INTEGER NOT NULL,
          lease_epoch INTEGER NOT NULL,
          payload TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          protected INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (run_id, seq)
        );
        CREATE INDEX IF NOT EXISTS replay_events_trim ON replay_events (run_id, protected ASC, seq ASC);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /** Highest lease epoch ever recorded for `initiativeId` (0 if none). */
  latestEpoch(initiativeId: string): number {
    const row = this.db
      .prepare('SELECT MAX(lease_epoch) AS maxEpoch FROM replay_runs WHERE initiative_id = ?')
      .get(initiativeId) as { maxEpoch: number | null } | undefined;
    return row?.maxEpoch ?? 0;
  }

  /** Opens a new fenced run in the ledger. Throws `StaleEpochError` if `leaseEpoch` is older than the latest epoch. */
  openRun(input: {
    runId: string;
    initiativeId: string;
    tenantId?: string;
    sessionKey?: string;
    leaseEpoch?: number;
    ownerKey?: string;
  }): LedgerRunRecord {
    const now = this.clock();
    const prevEpoch = this.latestEpoch(input.initiativeId);
    const epoch = input.leaseEpoch ?? prevEpoch + 1;
    if (epoch < prevEpoch) {
      throw new StaleEpochError(input.initiativeId, epoch, prevEpoch);
    }
    this.db
      .prepare(
        `INSERT INTO replay_runs (run_id, initiative_id, tenant_id, session_key, lease_epoch, owner_key, status, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           lease_epoch = excluded.lease_epoch,
           owner_key = excluded.owner_key,
           status = 'running',
           updated_at = excluded.updated_at`
      )
      .run(
        input.runId,
        input.initiativeId,
        input.tenantId ?? 'default',
        input.sessionKey ?? null,
        epoch,
        input.ownerKey ?? null,
        now,
        now
      );
    this.pruneOldRuns();
    return this.getRun(input.runId)!;
  }

  /**
   * Appends a single event keyed by `(runId, seq)`, fenced by `leaseEpoch`.
   * Deterministically trims oldest non-protected events when caps are exceeded, preserving terminal/error events.
   */
  appendEvent(input: {
    runId: string;
    seq: number;
    event: string;
    payload: string;
    at?: number;
    leaseEpoch: number;
  }): LedgerEventRow {
    const run = this.getRun(input.runId);
    if (!run) {
      throw new Error(`ReplayEventLedger: unknown runId '${input.runId}'`);
    }
    const latest = this.latestEpoch(run.initiativeId);
    if (input.leaseEpoch < run.leaseEpoch || input.leaseEpoch < latest) {
      throw new StaleEpochError(run.initiativeId, input.leaseEpoch, Math.max(run.leaseEpoch, latest));
    }

    const at = input.at ?? this.clock();
    const safePayload = redactCwe532Secrets(input.payload);
    const bytes = Buffer.byteLength(safePayload, 'utf8');
    const isProtected = isProtectedLedgerEvent(input.event) ? 1 : 0;

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO replay_events (run_id, seq, event, at, lease_epoch, payload, bytes, protected)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(input.runId, input.seq, input.event, at, input.leaseEpoch, safePayload, bytes, isProtected);

      this.db
        .prepare('UPDATE replay_runs SET byte_size = byte_size + ?, updated_at = ? WHERE run_id = ?')
        .run(bytes, at, input.runId);

      this.trimRun(input.runId);
    });
    tx();

    return {
      runId: input.runId,
      seq: input.seq,
      event: input.event,
      at,
      leaseEpoch: input.leaseEpoch,
      payload: safePayload,
      bytes,
      protected: isProtected === 1,
    };
  }

  /** Transitions a run's lifecycle status, fenced by `leaseEpoch`. */
  transitionStatus(runId: string, status: LedgerRunStatus, leaseEpoch: number): LedgerRunRecord {
    const run = this.getRun(runId);
    if (!run) throw new Error(`ReplayEventLedger: unknown runId '${runId}'`);
    const latest = this.latestEpoch(run.initiativeId);
    if (leaseEpoch < run.leaseEpoch || leaseEpoch < latest) {
      throw new StaleEpochError(run.initiativeId, leaseEpoch, Math.max(run.leaseEpoch, latest));
    }
    const now = this.clock();
    const isTerminal = status === 'done' || status === 'error' || status === 'rolled_back' || status === 'blocked_by_env';
    this.db
      .prepare('UPDATE replay_runs SET status = ?, updated_at = ?, finished_at = COALESCE(?, finished_at) WHERE run_id = ?')
      .run(status, now, isTerminal ? now : null, runId);
    return this.getRun(runId)!;
  }

  getRun(runId: string): LedgerRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM replay_runs WHERE run_id = ?').get(runId) as any;
    return row ? this.mapRun(row) : undefined;
  }

  /** Returns the most recent run (by highest `lease_epoch`, then `started_at`) for `initiativeId`. */
  latestRunForInitiative(initiativeId: string): LedgerRunRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM replay_runs WHERE initiative_id = ? ORDER BY lease_epoch DESC, started_at DESC LIMIT 1')
      .get(initiativeId) as any;
    return row ? this.mapRun(row) : undefined;
  }

  /** Replays all retained events for `runId` with `seq > afterSeq`, in strict `seq` order. */
  replay(runId: string, afterSeq = 0): LedgerEventRow[] {
    const rows = this.db
      .prepare('SELECT run_id, seq, event, at, lease_epoch, payload, bytes, protected FROM replay_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC')
      .all(runId, afterSeq) as any[];
    return rows.map((r) => ({
      runId: r.run_id,
      seq: r.seq,
      event: r.event,
      at: r.at,
      leaseEpoch: r.lease_epoch,
      payload: r.payload,
      bytes: r.bytes,
      protected: Boolean(r.protected),
    }));
  }

  private trimRun(runId: string): void {
    const stats = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS totalBytes FROM replay_events WHERE run_id = ?')
      .get(runId) as { cnt: number; totalBytes: number };

    let remainingCount = stats.cnt;
    let remainingBytes = stats.totalBytes;
    const toDelete: number[] = [];

    if (remainingCount > this.maxEventsPerRun || remainingBytes > this.maxBytesPerRun) {
      // Phase 1: trim oldest NON-protected events first.
      const candidates = this.db
        .prepare('SELECT seq, bytes FROM replay_events WHERE run_id = ? AND protected = 0 ORDER BY seq ASC')
        .all(runId) as Array<{ seq: number; bytes: number }>;

      for (const c of candidates) {
        if (remainingCount <= this.maxEventsPerRun && remainingBytes <= this.maxBytesPerRun) break;
        toDelete.push(c.seq);
        remainingCount -= 1;
        remainingBytes -= c.bytes;
      }
    }

    // Phase 2: enforce hard ceiling on protected events (e.g., pathological tool_error flood)
    // while ALWAYS preserving the latest terminal event and latest checkpoint.
    const protectedRows = this.db
      .prepare('SELECT seq, event, bytes FROM replay_events WHERE run_id = ? AND protected = 1 ORDER BY seq ASC')
      .all(runId) as Array<{ seq: number; event: string; bytes: number }>;

    if (protectedRows.length > this.maxProtectedEventsPerRun) {
      const latestTerminalSeq = [...protectedRows]
        .reverse()
        .find((r) => r.event === 'result' || r.event === 'error' || r.event === 'rolled_back' || r.event === 'blocked_by_env')?.seq;
      const latestCheckpointSeq = [...protectedRows].reverse().find((r) => r.event === 'checkpoint')?.seq;
      const pinned = new Set<number>([
        ...(latestTerminalSeq !== undefined ? [latestTerminalSeq] : []),
        ...(latestCheckpointSeq !== undefined ? [latestCheckpointSeq] : []),
      ]);

      let protectedCount = protectedRows.length;
      for (const row of protectedRows) {
        if (protectedCount <= this.maxProtectedEventsPerRun) break;
        if (pinned.has(row.seq)) continue;
        toDelete.push(row.seq);
        protectedCount -= 1;
        remainingCount -= 1;
        remainingBytes -= row.bytes;
      }
    }

    if (toDelete.length === 0) return;

    const delStmt = this.db.prepare('DELETE FROM replay_events WHERE run_id = ? AND seq = ?');
    for (const seq of toDelete) delStmt.run(runId, seq);

    this.db
      .prepare('UPDATE replay_runs SET byte_size = ?, trimmed_events = trimmed_events + ? WHERE run_id = ?')
      .run(Math.max(0, remainingBytes), toDelete.length, runId);
  }

  private pruneOldRuns(): void {
    const delEvents = this.db.prepare('DELETE FROM replay_events WHERE run_id = ?');
    const delRun = this.db.prepare('DELETE FROM replay_runs WHERE run_id = ?');

    if (this.maxAgeMs > 0) {
      const cutoff = this.clock() - this.maxAgeMs;
      const expired = this.db
        .prepare("SELECT run_id FROM replay_runs WHERE status != 'running' AND updated_at < ?")
        .all(cutoff) as Array<{ run_id: string }>;
      for (const r of expired) {
        delEvents.run(r.run_id);
        delRun.run(r.run_id);
      }
    }

    const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM replay_runs').get() as { n: number };
    if (countRow.n <= this.maxRuns) return;
    const excess = countRow.n - this.maxRuns;
    const oldRuns = this.db
      .prepare("SELECT run_id FROM replay_runs WHERE status != 'running' ORDER BY updated_at ASC LIMIT ?")
      .all(excess) as Array<{ run_id: string }>;
    for (const r of oldRuns) {
      delEvents.run(r.run_id);
      delRun.run(r.run_id);
    }
  }

  private mapRun(row: any): LedgerRunRecord {
    return {
      runId: row.run_id,
      initiativeId: row.initiative_id,
      tenantId: row.tenant_id,
      ...(row.session_key ? { sessionKey: row.session_key } : {}),
      leaseEpoch: row.lease_epoch,
      ...(row.owner_key ? { ownerKey: row.owner_key } : {}),
      status: row.status as LedgerRunStatus,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      ...(row.finished_at !== null && row.finished_at !== undefined ? { finishedAt: row.finished_at } : {}),
      byteSize: row.byte_size,
      trimmedEvents: row.trimmed_events,
    };
  }
}
