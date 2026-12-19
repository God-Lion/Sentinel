/**
 * The audit trail on disk: an append-only SQLite table, so what the agents did (bash commands, blocked or run, workflow runs)
 * is still there after a restart.
 *
 * Each row carries the hash of the row before it (`prev_hash`) and its own (`hash`, over the previous hash and the row's
 * content), so a row that is edited or removed from the middle shows up in `verify()`. It is tamper-evident, not tamper-proof:
 * someone who can rewrite the whole file can rewrite the chain. There is no update or delete here except `prune`, which drops
 * the oldest rows past a limit (the chain then starts at the oldest row kept).
 *
 * The hash now also binds `hop_index`, `attenuation_hash`, `payload_digest` and `idempotency_key` so that a multi-hop A2A
 * delegation cannot be replayed, attenuated, or swapped without breaking the chain.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { DB_DIR, openDatabase } from '../utils/sqlite_file.js';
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
/** How many inserts between checks of the row limit. */
const PRUNE_EVERY = 500;
const GENESIS = '0'.repeat(64);

const hashOf = (prev: string, job: AuditLogArchivalJob): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        prev,
        job.runId,
        job.tenantId,
        job.workflowName,
        JSON.stringify(job.taskTree ?? {}),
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
  private sincePrune = 0;

  /** The file is opened on first use. `:memory:` keeps the trail in the process. */
  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly maxRows: number = DEFAULT_MAX_AUDIT_ROWS
  ) {}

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
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
    this.lastHash = null;
  }

  /** Appends one record. The caller passes what it already redacted. */
  append(job: AuditLogArchivalJob): AuditRow {
    const tx = this.db.transaction(() => {
      const last = this.db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { hash: string } | undefined;
      const prevHash = last?.hash ?? GENESIS;
      const taskTree = JSON.stringify(job.taskTree ?? {});
      const hash = hashOf(prevHash, job);
      const info = this.db
        .prepare(
          `INSERT INTO audit_log (run_id, tenant_id, workflow_name, task_tree, token_count, duration_ms, actor_id, timestamp, hop_index, attenuation_hash, payload_digest, idempotency_key, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          job.runId,
          job.tenantId,
          job.workflowName,
          taskTree,
          job.tokenCount,
          job.durationMs,
          job.actorId,
          job.timestamp,
          job.hopIndex ?? null,
          job.attenuationHash ?? null,
          job.payloadDigest ?? null,
          job.idempotencyKey ?? null,
          prevHash,
          hash
        );
      this.lastHash = hash;
      if (++this.sincePrune >= PRUNE_EVERY) {
        this.sincePrune = 0;
        this.prune();
      }
      return { ...job, id: Number(info.lastInsertRowid), prevHash, hash };
    });
    return tx();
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
    return (this.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n;
  }

  /** Drops the oldest rows past the limit; returns how many went. */
  prune(): number {
    return this.db
      .prepare('DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT ?)')
      .run(this.maxRows).changes;
  }

  /** Checks the chain from the oldest row kept. `brokenAt` is the id of the first row that does not match. */
  verify(): { ok: boolean; checked: number; brokenAt?: number } {
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY id ASC').iterate() as IterableIterator<Row>;
    let prev: string | undefined;
    let checked = 0;
    for (const r of rows) {
      const row = toRow(r);
      // The first row kept is trusted for its predecessor (older rows may have been pruned)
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
  return new AuditStore(setting || `${DB_DIR}/audit.db`, Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_AUDIT_ROWS);
}
