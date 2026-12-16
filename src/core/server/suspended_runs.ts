/**
 * Durable copy of the runs that wait for a human approval decision.
 *
 * A suspended run lives in memory (`RunStore`: the initiative, the state the approval gate reads, and the agent
 * outputs the human saw). Without a copy on disk a restart, or a slow human, loses every run that was waiting, and the
 * work the agents did before the gate has to be paid for again. The store is written when a run suspends and removed
 * when it ends, so the file only ever holds runs that are waiting.
 *
 * The file holds agent outputs as they were produced, so it is as sensitive as the workspace. It is opened on first
 * use (importing this module creates nothing) and is git-ignored.
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import type { RunStore } from './context.js';

/** The suspended runs of one application (profile). */
export interface SuspendedRuns {
  /** Every run saved for the application. */
  load(): Array<{ id: string; store: RunStore }>;
  save(id: string, store: RunStore): void;
  remove(id: string): void;
}

interface Row {
  initiative_id: string;
  payload: string;
}

const entriesOf = (map: Map<string, unknown>): Array<[string, unknown]> => [...map.entries()];

export function serializeRunStore(store: RunStore): string {
  return JSON.stringify({
    initiative: store.initiative,
    state: entriesOf(store.state),
    memo: entriesOf(store.memo),
    createdAt: store.createdAt,
  });
}

export function deserializeRunStore(payload: string): RunStore {
  const raw = JSON.parse(payload) as { initiative: unknown; state: Array<[string, unknown]>; memo: Array<[string, string]>; createdAt: number };
  return { initiative: raw.initiative, state: new Map(raw.state), memo: new Map(raw.memo), createdAt: raw.createdAt };
}

export class SuspendedRunDB {
  private conn: Database.Database | null = null;

  constructor(private readonly dbPath: string) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS suspended_runs (
          namespace TEXT NOT NULL,
          initiative_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (namespace, initiative_id)
        );
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /** The application that holds this initiative, for a decision that arrives before that application is loaded. */
  namespaceOf(initiativeId: string): string | undefined {
    const row = this.db.prepare('SELECT namespace FROM suspended_runs WHERE initiative_id = ? LIMIT 1').get(initiativeId) as { namespace: string } | undefined;
    return row?.namespace;
  }

  /** The runs of one application. */
  scoped(namespace: string): SuspendedRuns {
    return {
      load: () =>
        (this.db.prepare('SELECT initiative_id, payload FROM suspended_runs WHERE namespace = ?').all(namespace) as Row[]).flatMap((row) => {
          try {
            return [{ id: row.initiative_id, store: deserializeRunStore(row.payload) }];
          } catch {
            // A row that cannot be read is dropped, not allowed to stop the server from starting
            this.db.prepare('DELETE FROM suspended_runs WHERE namespace = ? AND initiative_id = ?').run(namespace, row.initiative_id);
            return [];
          }
        }),
      save: (id, store) => {
        this.db
          .prepare('INSERT OR REPLACE INTO suspended_runs (namespace, initiative_id, created_at, payload) VALUES (?, ?, ?, ?)')
          .run(namespace, id, store.createdAt, serializeRunStore(store));
      },
      remove: (id) => {
        this.db.prepare('DELETE FROM suspended_runs WHERE namespace = ? AND initiative_id = ?').run(namespace, id);
      },
    };
  }
}

/**
 * The database the server uses, from `PIPELINE_RUN_DB` (a file path; default `db/run_state.db`). `off`, `0`, `false` or `no`
 * keeps suspended runs in memory only.
 */
export function suspendedRunsFromEnv(env: NodeJS.ProcessEnv = process.env): SuspendedRunDB | undefined {
  const setting = env.PIPELINE_RUN_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  return new SuspendedRunDB(setting || `${DB_DIR}/run_state.db`);
}
