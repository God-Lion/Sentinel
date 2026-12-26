/**
 * The audit trail on disk: an append-only SQLite table, so what the agents did (bash commands, blocked or run, workflow runs)
 * is still there after a restart.
 *
 * Each row carries the hash of the row before it (`prev_hash`) and its own (`hash`, over the previous hash and the row's
 * content), so a row that is edited or removed from the middle shows up in `verify()`. It is tamper-evident, not tamper-proof:
 * someone who can rewrite the whole file can rewrite the chain. There is no update or delete here except `prune`, which drops
 * the oldest rows past a limit and records the last dropped row's hash in `audit_chain_anchor`, so deleting rows from the
 * head (not just the middle) is still detectable.
 *
 * The hash also binds `hop_index`, `attenuation_hash`, `payload_digest` and `idempotency_key` so that a multi-hop A2A
 * delegation cannot be replayed, attenuated, or swapped without breaking the chain.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { DB_DIR, openDatabase } from '../utils/sqlite_file.js';
import { redactCwe532Secrets } from './log_sanitizer.js';
import type { AuditLogArchivalJob } from '../types/telemetry.js';

export interface AuditRow extends AuditLogArchivalJob {
  id: number;
  prevHash: string;
  hash: string;
}

interface Row {
  id: number;
  run_id: string;
  tenant_id: string;
  workflow_name: string;
  task_tree: string;
  token_count: number;
  duration_ms: number;
  actor_id: string;
  timestamp: string;
  prev_hash: string;
  hash: string;
  hop_index: number | null;
  attenuation_hash: string | null;
  payload_digest: string | null;
  idempotency_key: string | null;
}

export const DEFAULT_MAX_AUDIT_ROWS = 200_000;
export const DEFAULT_AUDIT_TTL_DAYS = 30;
/** How many inserts between checks of the row limit. */
const PRUNE_EVERY = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const GENESIS = '0'.repeat(64);

export interface AuditStoreOptions {
  /** Maximum age of audit rows in days before head-pruning (0 disables TTL pruning). Defaults to 0 unless set. */
  maxAgeDays?: number;
  /** Clock override for deterministic TTL tests. */
  now?: () => number;
}

const hashOf = (prev: string, job: AuditLogArchivalJob, taskTreeJson?: string): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        prev,
        job.runId,
        job.tenantId,
        job.workflowName,
        taskTreeJson ?? JSON.stringify(job.taskTree ?? {}),
        job.tokenCount,
        job.durationMs,
        job.actorId,
        job.timestamp,
        job.hopIndex ?? null,
        job.attenuationHash ?? null,
        job.payloadDigest ?? null,
        job.idempotencyKey ?? null,
      ])
    )
    .digest('hex');

const toRow = (r: Row): AuditRow => ({
  id: r.id,
  runId: r.run_id,
  tenantId: r.tenant_id,
  workflowName: r.workflow_name,
  taskTree: JSON.parse(r.task_tree) as Record<string, unknown>,
  tokenCount: r.token_count,
  durationMs: r.duration_ms,
  actorId: r.actor_id,
  timestamp: r.timestamp,
  hopIndex: r.hop_index ?? undefined,
  attenuationHash: r.attenuation_hash ?? undefined,
  payloadDigest: r.payload_digest ?? undefined,
  idempotencyKey: r.idempotency_key ?? undefined,
  prevHash: r.prev_hash,
  hash: r.hash,
});

export class AuditStore {
  private conn: Database.Database | null = null;
  private lastHash: string | null = null;
  private cachedCount: number | null = null;
  private sincePrune = 0;
  private readonly maxAgeDays: number;
  private readonly now: () => number;

  /** The file is opened on first use. `:memory:` keeps the trail in the process. */
  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly maxRows: number = DEFAULT_MAX_AUDIT_ROWS,
    options: AuditStoreOptions = {}
  ) {
    this.maxAgeDays = Math.max(0, Number.isFinite(options.maxAgeDays) ? Number(options.maxAgeDays) : 0);
    this.now = options.now ?? Date.now;
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          workflow_name TEXT NOT NULL,
          task_tree TEXT NOT NULL,
          token_count INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          actor_id TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          hop_index INTEGER,
          attenuation_hash TEXT,
          payload_digest TEXT,
          idempotency_key TEXT,
          prev_hash TEXT NOT NULL,
          hash TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS audit_by_run ON audit_log (run_id);
        CREATE INDEX IF NOT EXISTS audit_by_workflow ON audit_log (workflow_name, id);
        CREATE INDEX IF NOT EXISTS audit_by_idempotency ON audit_log (idempotency_key);
        CREATE INDEX IF NOT EXISTS audit_by_timestamp ON audit_log (timestamp);
        CREATE TABLE IF NOT EXISTS audit_chain_anchor (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          pruned_through_id INTEGER NOT NULL,
          pruned_through_hash TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
    this.invalidateCaches();
  }

  /** Invalidates in-memory retention/chain caches (called on close and on SQLite transaction rollback). */
  invalidateCaches(): void {
    this.lastHash = null;
    this.cachedCount = null;
    this.sincePrune = 0;
  }

  /** The last pruned row's id and hash, when the head has ever been pruned: the root the kept chain starts from. */
  chainAnchor(): { id: number; hash: string } | undefined {
    return this.db
      .prepare('SELECT pruned_through_id AS id, pruned_through_hash AS hash FROM audit_chain_anchor WHERE id = 1')
      .get() as { id: number; hash: string } | undefined;
  }

  /** Appends one record, applying CWE-532 secret redaction to `taskTree` and invalidating caches on rollback. */
  append(job: AuditLogArchivalJob): AuditRow {
    const sanitizedJob: AuditLogArchivalJob = {
      ...job,
      taskTree: redactCwe532Secrets(job.taskTree ?? {}) as Record<string, unknown>,
    };
    const tx = this.db.transaction(() => {
      const last = this.db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { hash: string } | undefined;
      // After a full prune the kept table is empty: chain from the anchor, not from GENESIS, or verify() sees a break.
      const prevHash = last?.hash ?? this.chainAnchor()?.hash ?? GENESIS;
      const taskTree = JSON.stringify(sanitizedJob.taskTree ?? {});
      const hash = hashOf(prevHash, sanitizedJob, taskTree);
      const info = this.db
        .prepare(
          `INSERT INTO audit_log (run_id, tenant_id, workflow_name, task_tree, token_count, duration_ms, actor_id, timestamp, hop_index, attenuation_hash, payload_digest, idempotency_key, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          sanitizedJob.runId,
          sanitizedJob.tenantId,
          sanitizedJob.workflowName,
          taskTree,
          sanitizedJob.tokenCount,
          sanitizedJob.durationMs,
          sanitizedJob.actorId,
          sanitizedJob.timestamp,
          sanitizedJob.hopIndex ?? null,
          sanitizedJob.attenuationHash ?? null,
          sanitizedJob.payloadDigest ?? null,
          sanitizedJob.idempotencyKey ?? null,
          prevHash,
          hash
        );
      return { ...sanitizedJob, id: Number(info.lastInsertRowid), prevHash, hash };
    });
    let row: AuditRow;
    try {
      row = tx.immediate();
    } catch (err) {
      // Cache-invalidation-on-rollback: never let a rolled-back transaction poison subsequent inserts or counts.
      this.invalidateCaches();
      throw err;
    }
    this.lastHash = row.hash;
    if (this.cachedCount !== null) this.cachedCount += 1;
    if (++this.sincePrune >= PRUNE_EVERY) {
      this.sincePrune = 0;
      this.prune();
    }
    return row;
  }

  /** The newest records, newest first; optionally only one run's, or one kind of event. */
  recent(options: { limit?: number; runId?: string; workflowName?: string } = {}): AuditRow[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const where: string[] = [];
    const args: unknown[] = [];
    if (options.runId) (where.push('run_id = ?'), args.push(options.runId));
    if (options.workflowName) (where.push('workflow_name = ?'), args.push(options.workflowName));
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit) as Row[];
    return rows.map(toRow);
  }

  count(): number {
    if (this.cachedCount !== null) return this.cachedCount;
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n;
    this.cachedCount = n;
    return n;
  }

  /** Drops the oldest rows past `maxRows` or `maxAgeDays`, anchoring the chain at the last dropped row; returns how many went. */
  prune(nowMs: number = this.now()): number {
    const tx = this.db.transaction(() => {
      // 1. Row-count cutoff: the last row to be dropped past `maxRows`.
      const rowCutoff = this.db
        .prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1 OFFSET ?')
        .get(this.maxRows) as { id: number; hash: string } | undefined;

      // 2. TTL cutoff: newest contiguous head row older than `maxAgeDays` (ISO-8601 UTC sorts lexically).
      let ttlCutoff: { id: number; hash: string } | undefined;
      if (this.maxAgeDays > 0) {
        const cutoffIso = new Date(nowMs - this.maxAgeDays * DAY_MS).toISOString();
        ttlCutoff = this.db
          .prepare('SELECT id, hash FROM audit_log WHERE timestamp < ? ORDER BY id DESC LIMIT 1')
          .get(cutoffIso) as { id: number; hash: string } | undefined;
      }

      const cutoff =
        rowCutoff && ttlCutoff
          ? rowCutoff.id >= ttlCutoff.id
            ? rowCutoff
            : ttlCutoff
          : rowCutoff ?? ttlCutoff;

      if (!cutoff) return 0;
      this.db
        .prepare(
          `INSERT INTO audit_chain_anchor (id, pruned_through_id, pruned_through_hash, updated_at)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET pruned_through_id = excluded.pruned_through_id,
             pruned_through_hash = excluded.pruned_through_hash, updated_at = excluded.updated_at`
        )
        .run(cutoff.id, cutoff.hash, new Date(nowMs).toISOString());
      return this.db.prepare('DELETE FROM audit_log WHERE id <= ?').run(cutoff.id).changes;
    });
    let deleted: number;
    try {
      deleted = tx();
    } catch (err) {
      this.invalidateCaches();
      throw err;
    }
    if (deleted > 0) {
      this.cachedCount = this.cachedCount !== null ? Math.max(0, this.cachedCount - deleted) : null;
    }
    if (deleted >= 1000 && this.dbPath !== ':memory:') {
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Best-effort WAL compaction
      }
    }
    return deleted;
  }

  /**
   * Checks the chain from the oldest row kept. `brokenAt` is the id of the first row that does not match. When the head was
   * pruned, the first row kept must chain from the recorded anchor, so truncating the head further is a break too.
   */
  verify(): { ok: boolean; checked: number; brokenAt?: number } {
    const anchor = this.chainAnchor();
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY id ASC').iterate() as IterableIterator<Row>;
    let prev: string | undefined;
    let checked = 0;
    for (const r of rows) {
      const row = toRow(r);
      if (prev === undefined && anchor && (row.id !== anchor.id + 1 || row.prevHash !== anchor.hash)) {
        return { ok: false, checked, brokenAt: row.id };
      }
      if (prev !== undefined && row.prevHash !== prev) return { ok: false, checked, brokenAt: row.id };
      if (hashOf(row.prevHash, row) !== row.hash) return { ok: false, checked, brokenAt: row.id };
      prev = row.hash;
      checked++;
    }
    return { ok: true, checked };
  }
}

/** The store the server uses: `PIPELINE_AUDIT_DB` (a file; default `db/audit.db`), `off` for the process only. */
export function auditStoreFromEnv(env: NodeJS.ProcessEnv = process.env): AuditStore | undefined {
  const setting = env.PIPELINE_AUDIT_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  const max = Number(env.PIPELINE_AUDIT_MAX_ROWS);
  const rawTtl = env.PIPELINE_AUDIT_TTL_DAYS?.trim();
  let maxAgeDays = DEFAULT_AUDIT_TTL_DAYS;
  if (rawTtl !== undefined && rawTtl !== '') {
    if (/^(off|0|false|no)$/i.test(rawTtl)) {
      maxAgeDays = 0;
    } else {
      const parsed = Number(rawTtl);
      if (Number.isFinite(parsed) && parsed > 0) maxAgeDays = parsed;
    }
  }
  return new AuditStore(
    setting || `${DB_DIR}/audit.db`,
    Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_AUDIT_ROWS,
    { maxAgeDays }
  );
}
