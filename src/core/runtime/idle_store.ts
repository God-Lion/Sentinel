/**
 * What quiet-hours work remembers across restarts, in SQLite.
 *
 * Two things would otherwise be lost every time the server restarts, and both cost model calls to redo: when each job last
 * finished (so its cooldown holds and a restart does not make everything due at once), and what the jobs already worked out (the
 * facts the scout read from an error, the runs the architect found nothing to teach in, the briefs prepared for backlog tasks).
 *
 * The jobs stay small and safe to redo, so this is a cache of finished work, never a place a half-done job can leave state.
 * `:memory:` keeps it in the process, which is what tests and `PIPELINE_IDLE_DB=off` get.
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';

export type IdleOutcome = 'completed' | 'interrupted' | 'failed';

/** What the controller keeps of a job. */
export interface PersistedJob {
  lastFinishedAt: number | null;
  lastOutcome: IdleOutcome | null;
  lastSummary?: string;
  lastError?: string;
  counts: Record<IdleOutcome, number>;
}

/** What the controller needs of a store: it may be anything that remembers jobs. */
export interface JobStateStore {
  loadJob(id: string): PersistedJob | undefined;
  saveJob(id: string, job: PersistedJob): void;
}

export interface StoredDoc<T = unknown> {
  key: string;
  value: T;
  updatedAt: number;
}

interface JobRow {
  last_finished_at: number | null;
  last_outcome: IdleOutcome | null;
  last_summary: string | null;
  last_error: string | null;
  completed: number;
  interrupted: number;
  failed: number;
}

export class IdleStateStore implements JobStateStore {
  private conn: Database.Database | null = null;

  /** The file is opened on first use, so importing this module creates nothing. */
  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly clock: () => number = Date.now,
  ) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS idle_jobs (
          id TEXT PRIMARY KEY,
          last_finished_at INTEGER,
          last_outcome TEXT,
          last_summary TEXT,
          last_error TEXT,
          completed INTEGER NOT NULL DEFAULT 0,
          interrupted INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS idle_docs (
          ns TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (ns, key)
        );
        CREATE INDEX IF NOT EXISTS idle_docs_by_time ON idle_docs (ns, updated_at);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  // ---- job state ----

  loadJob(id: string): PersistedJob | undefined {
    const row = this.db.prepare('SELECT * FROM idle_jobs WHERE id = ?').get(id) as JobRow | undefined;
    if (!row) return undefined;
    return {
      lastFinishedAt: row.last_finished_at,
      lastOutcome: row.last_outcome,
      ...(row.last_summary && { lastSummary: row.last_summary }),
      ...(row.last_error && { lastError: row.last_error }),
      counts: { completed: row.completed, interrupted: row.interrupted, failed: row.failed },
    };
  }

  saveJob(id: string, job: PersistedJob): void {
    this.db
      .prepare(
        `INSERT INTO idle_jobs (id, last_finished_at, last_outcome, last_summary, last_error, completed, interrupted, failed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_finished_at = excluded.last_finished_at, last_outcome = excluded.last_outcome,
           last_summary = excluded.last_summary, last_error = excluded.last_error,
           completed = excluded.completed, interrupted = excluded.interrupted, failed = excluded.failed`,
      )
      .run(id, job.lastFinishedAt, job.lastOutcome, job.lastSummary ?? null, job.lastError ?? null, job.counts.completed, job.counts.interrupted, job.counts.failed);
  }

  // ---- documents: what jobs have worked out, by namespace ----

  put(ns: string, key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO idle_docs (ns, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(ns, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(ns, key, JSON.stringify(value), this.clock());
  }

  get<T = unknown>(ns: string, key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM idle_docs WHERE ns = ? AND key = ?').get(ns, key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  has(ns: string, key: string): boolean {
    return this.db.prepare('SELECT 1 FROM idle_docs WHERE ns = ? AND key = ?').get(ns, key) !== undefined;
  }

  delete(ns: string, key: string): boolean {
    return this.db.prepare('DELETE FROM idle_docs WHERE ns = ? AND key = ?').run(ns, key).changes > 0;
  }

  /** Newest first. */
  list<T = unknown>(ns: string, limit = 50): Array<StoredDoc<T>> {
    const rows = this.db
      .prepare('SELECT key, value, updated_at FROM idle_docs WHERE ns = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?')
      .all(ns, Math.min(Math.max(limit, 1), 1000)) as Array<{ key: string; value: string; updated_at: number }>;
    return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value) as T, updatedAt: r.updated_at }));
  }

  count(ns: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM idle_docs WHERE ns = ?').get(ns) as { n: number }).n;
  }

  /** Keeps the newest `keep` documents of a namespace, so a cache does not grow for ever. */
  prune(ns: string, keep: number): number {
    return this.db
      .prepare('DELETE FROM idle_docs WHERE ns = ? AND rowid NOT IN (SELECT rowid FROM idle_docs WHERE ns = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?)')
      .run(ns, ns, keep).changes;
  }
}

/** `PIPELINE_IDLE_DB`: a file path, or `off` to keep it in the process. Default `db/idle.db`. */
export function idleStoreFromEnv(env: NodeJS.ProcessEnv = process.env): IdleStateStore {
  const setting = env.PIPELINE_IDLE_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return new IdleStateStore(':memory:');
  return new IdleStateStore(setting || `${DB_DIR}/idle.db`);
}
