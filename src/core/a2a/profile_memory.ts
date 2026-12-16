/**
 * Long-term memory per profile: what the owner has asked a profile for before and what it concluded, kept apart from the Context so
 * the A2A flow stays small. When a task is sent, the few memories of that profile most like it are put in its brief ("what you handled
 * for the owner before"); when a task succeeds, a short line about it is added. Only summaries are kept, never whole outputs.
 *
 * A profile only ever recalls its own memories. Work classed `confidential` is not remembered (a remembered line outlives the task
 * and would be shown to later tasks), and nothing from a task that the input screen flagged is.
 *
 * SQLite, in the file named by `PIPELINE_A2A_MEMORY_DB` (default `db/a2a_memory.db`; `off` keeps it in the process).
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { LexicalScorer, type RouteScorer } from './scorer.js';

export interface MemoryNote {
  key: string;
  text: string;
  at: number;
}

const MAX_TEXT = 600;
/** The most a profile remembers; the oldest go first. */
export const MAX_MEMORIES_PER_PROFILE = 200;

export class ProfileMemory {
  private conn: Database.Database | null = null;

  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly scorer: RouteScorer = new LexicalScorer(),
    private readonly clock: () => number = Date.now,
  ) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS a2a_profile_memory (
          profile TEXT NOT NULL,
          key TEXT NOT NULL,
          text TEXT NOT NULL,
          at INTEGER NOT NULL,
          PRIMARY KEY (profile, key)
        );
        CREATE INDEX IF NOT EXISTS a2a_profile_memory_by_time ON a2a_profile_memory (profile, at);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  remember(profile: string, key: string, text: string): void {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!clean) return;
    this.db
      .prepare('INSERT INTO a2a_profile_memory (profile, key, text, at) VALUES (?, ?, ?, ?) ON CONFLICT(profile, key) DO UPDATE SET text = excluded.text, at = excluded.at')
      .run(profile, key, clean, this.clock());
    this.db
      .prepare('DELETE FROM a2a_profile_memory WHERE profile = ? AND rowid NOT IN (SELECT rowid FROM a2a_profile_memory WHERE profile = ? ORDER BY at DESC, rowid DESC LIMIT ?)')
      .run(profile, profile, MAX_MEMORIES_PER_PROFILE);
  }

  /** The memories of `profile` most like `query`, best first; only those that resemble it at all. Never throws. */
  async recall(profile: string, query: string, limit = 3, minScore = 0.15): Promise<MemoryNote[]> {
    try {
      const rows = this.db.prepare('SELECT key, text, at FROM a2a_profile_memory WHERE profile = ? ORDER BY at DESC LIMIT ?').all(profile, MAX_MEMORIES_PER_PROFILE) as MemoryNote[];
      if (rows.length === 0) return [];
      const { scores } = await this.scorer.score(query, rows.map((r) => r.text));
      return rows
        .map((row, i) => ({ row, score: scores[i] ?? 0 }))
        .filter((r) => r.score >= minScore)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((r) => r.row);
    } catch {
      return [];
    }
  }

  count(profile: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM a2a_profile_memory WHERE profile = ?').get(profile) as { n: number }).n;
  }

  /** Forgets everything a profile remembers. */
  forget(profile: string): number {
    return this.db.prepare('DELETE FROM a2a_profile_memory WHERE profile = ?').run(profile).changes;
  }

  /** Where this store keeps its file, for the cache that shares it. */
  get path(): string {
    return this.dbPath;
  }
}

export const memoryDbPathFromEnv = (env: NodeJS.ProcessEnv = process.env): string => {
  const setting = env.PIPELINE_A2A_MEMORY_DB?.trim();
  return setting && /^(off|0|false|no)$/i.test(setting) ? ':memory:' : setting || `${DB_DIR}/a2a_memory.db`;
};
