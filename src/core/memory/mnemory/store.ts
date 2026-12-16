/**
 * The Mnemory client's memories on disk.
 *
 * The client keeps its memories and artifacts in the process (it only probes the Mnemory server's health; nothing is stored there),
 * so everything it held, such as the workspace orientation and consolidated directives the entity writes while idle, was gone at
 * every restart. This is the file behind them: written through on every change, read once at startup.
 */
import type Database from 'better-sqlite3';
import { DB_DIR, openDatabase } from '../../utils/sqlite_file.js';
import type { MnemoryArtifact, MnemoryEntry } from './types.js';

/** What a map of memories writes to when it is durable. */
export interface DurableSink<V> {
  put(key: string, value: V): void;
  remove(key: string): void;
  clear(): void;
}

export class MnemoryStore {
  private conn: Database.Database | null = null;

  /** The file is opened on first use. `:memory:` keeps everything in the process. */
  constructor(private readonly dbPath: string = ':memory:') {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS mnemory_entries (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS mnemory_artifacts (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  private load<V>(table: string): Array<[string, V]> {
    const rows = this.db.prepare(`SELECT id, json FROM ${table}`).all() as Array<{ id: string; json: string }>;
    const out: Array<[string, V]> = [];
    for (const row of rows) {
      try {
        out.push([row.id, JSON.parse(row.json) as V]);
      } catch {
        // A row that cannot be read is skipped, not fatal: the rest of memory still loads
      }
    }
    return out;
  }

  loadEntries(): Array<[string, MnemoryEntry]> {
    return this.load<MnemoryEntry>('mnemory_entries');
  }

  loadArtifacts(): Array<[string, MnemoryArtifact]> {
    return this.load<MnemoryArtifact>('mnemory_artifacts');
  }

  private sink<V>(table: string): DurableSink<V> {
    return {
      put: (key, value) => void this.db.prepare(`INSERT INTO ${table} (id, json) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json`).run(key, JSON.stringify(value)),
      remove: (key) => void this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(key),
      clear: () => void this.db.prepare(`DELETE FROM ${table}`).run(),
    };
  }

  entrySink(): DurableSink<MnemoryEntry> {
    return this.sink<MnemoryEntry>('mnemory_entries');
  }

  artifactSink(): DurableSink<MnemoryArtifact> {
    return this.sink<MnemoryArtifact>('mnemory_artifacts');
  }
}

/** The store the server uses: `PIPELINE_MEMORY_DB` (a file; default `db/memory.db`), `off` for the process only. */
export function mnemoryStoreFromEnv(env: NodeJS.ProcessEnv = process.env): MnemoryStore | undefined {
  const setting = env.PIPELINE_MEMORY_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  return new MnemoryStore(setting || `${DB_DIR}/memory.db`);
}
