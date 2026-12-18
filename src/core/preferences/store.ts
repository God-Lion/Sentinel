/**
 * What the UI used to keep in the browser's localStorage, kept on the server so every browser (and a cleared one) shows the
 * same choices: which profile is active, the codebase folders connected before, and that the Autopilot warning was read.
 *
 * It is a small key/value table, but only a fixed set of keys is accepted and each value is checked against the shape the
 * UI reads back, so nothing else can be parked here. The file is opened on first use (importing this module creates nothing)
 * and is git-ignored. The values are the person's own choices; none is a secret.
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { ServiceError } from '../server/initiative_service.js';

/** The folders a person connected, and the one to reconnect when the app starts. */
export interface SavedCodebases {
  folders: string[];
  last: string | null;
}

/** Every preference, with the type of its value. */
export interface Preferences {
  /** The profile the person picked. Checked against the profiles that exist before it is used. */
  activeProfile: string | null;
  savedCodebases: SavedCodebases;
  /** The person has read what Autopilot does, so the warning is not shown again. */
  autopilotConfirmed: boolean;
  /** Disables all cloud / frontier APIs; routes 100% of workflows to local SLMs (Colibri & Ollama). */
  offline_local_only: boolean;
  /** Optional recurring footer line appended to chat replies when requested by the owner. */
  replyFooter: string | null;
}

export type PreferenceKey = keyof Preferences;

const MAX_TEXT = 1024;
const MAX_FOLDERS = 200;

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT) throw new ServiceError(400, `${what} must be a text of 1 to ${MAX_TEXT} characters`);
  return value;
};

/** How to read a value for each key: returns it in its stored form or throws a 400. Also the list of keys that exist. */
const VALIDATORS: { [K in PreferenceKey]: (value: unknown) => Preferences[K] } = {
  activeProfile: (value) => (value === null ? null : text(value, 'activeProfile')),
  savedCodebases: (value) => {
    const { folders, last } = (value ?? {}) as Partial<SavedCodebases>;
    if (!Array.isArray(folders) || folders.length > MAX_FOLDERS) throw new ServiceError(400, `savedCodebases.folders must be a list of at most ${MAX_FOLDERS} folders`);
    return { folders: folders.map((f) => text(f, 'A saved folder')), last: last == null ? null : text(last, 'savedCodebases.last') };
  },
  autopilotConfirmed: (value) => {
    if (typeof value !== 'boolean') throw new ServiceError(400, 'autopilotConfirmed must be true or false');
    return value;
  },
  offline_local_only: (value) => {
    if (typeof value !== 'boolean') throw new ServiceError(400, 'offline_local_only must be true or false');
    return value;
  },
  replyFooter: (value) => (value === null ? null : text(value, 'replyFooter')),
};

export const PREFERENCE_KEYS = Object.keys(VALIDATORS) as PreferenceKey[];
export const isPreferenceKey = (key: string): key is PreferenceKey => Object.hasOwn(VALIDATORS, key);

export class PreferenceStore {
  private conn: Database.Database | null = null;

  /** `:memory:` keeps the preferences in the process. */
  constructor(private readonly dbPath: string = ':memory:') {
    if (!globalPreferenceStore) {
      globalPreferenceStore = this;
    }
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS ui_preferences (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    }
    return this.conn;
  }

  /** The preferences that have been set. A key nobody has set is absent, so the UI keeps its own default. */
  all(): Partial<Preferences> {
    const out: Record<string, unknown> = {};
    for (const row of this.db.prepare('SELECT key, value FROM ui_preferences').all() as Array<{ key: string; value: string }>) {
      if (!isPreferenceKey(row.key)) continue; // a key an older or newer version wrote
      try {
        out[row.key] = JSON.parse(row.value);
      } catch {
        // A value that cannot be read is treated as not set
      }
    }
    return out as Partial<Preferences>;
  }

  /** Sets one preference. Throws a 400 `ServiceError` for an unknown key or a value of the wrong shape. Returns what was stored. */
  set<K extends PreferenceKey>(key: string, value: unknown): { key: K; value: Preferences[K] } {
    if (!isPreferenceKey(key)) throw new ServiceError(404, `Unknown preference "${key.slice(0, 64)}"`);
    const clean = VALIDATORS[key](value);
    this.db
      .prepare('INSERT INTO ui_preferences (key, value, updated_at) VALUES (@key, @value, @now) ON CONFLICT(key) DO UPDATE SET value = @value, updated_at = @now')
      .run({ key, value: JSON.stringify(clean), now: Date.now() });
    return { key: key as K, value: clean as Preferences[K] };
  }

  /**
   * Sets a preference only if nobody has set it yet. The one-time move of a browser's old values goes through here, so a
   * choice made on the server since is never overwritten by an older copy in a browser. Returns whether it was set.
   */
  setIfAbsent(key: string, value: unknown): boolean {
    if (!isPreferenceKey(key)) throw new ServiceError(404, `Unknown preference "${key.slice(0, 64)}"`);
    const clean = VALIDATORS[key](value);
    return (
      this.db
        .prepare('INSERT OR IGNORE INTO ui_preferences (key, value, updated_at) VALUES (@key, @value, @now)')
        .run({ key, value: JSON.stringify(clean), now: Date.now() }).changes > 0
    );
  }

  /** Forgets a preference, so the UI goes back to its default. */
  delete(key: string): void {
    if (!isPreferenceKey(key)) throw new ServiceError(404, `Unknown preference "${key.slice(0, 64)}"`);
    this.db.prepare('DELETE FROM ui_preferences WHERE key = ?').run(key);
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }
}

/**
 * The store the server uses, from `PIPELINE_PREFS_DB` (a file path; default `db/preferences.db`). `off`, `0`, `false` or `no`
 * turns it off, and the UI then keeps these choices for the page's lifetime only.
 */
let globalPreferenceStore: PreferenceStore | undefined;

export function usePreferenceStore(store: PreferenceStore | undefined): void {
  globalPreferenceStore = store;
}

export function getGlobalPreferenceStore(): PreferenceStore | undefined {
  if (!globalPreferenceStore) {
    try {
      globalPreferenceStore = preferenceStoreFromEnv();
    } catch {
      // ignore
    }
  }
  return globalPreferenceStore;
}

export function isOfflineLocalOnly(): boolean {
  if (typeof process !== 'undefined') {
    const envVal = process.env?.OFFLINE_LOCAL_ONLY || process.env?.AIR_GAP_LOCAL_ONLY;
    if (envVal && /^(true|1|on)$/i.test(envVal.trim())) return true;
    if (envVal && /^(false|0|off)$/i.test(envVal.trim())) return false;
  }
  const store = getGlobalPreferenceStore();
  return store?.all()?.offline_local_only === true;
}

export function preferenceStoreFromEnv(env: NodeJS.ProcessEnv = process.env): PreferenceStore | undefined {
  const setting = env.PIPELINE_PREFS_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  if (env.NODE_ENV === 'test' && !setting) return undefined;
  return new PreferenceStore(setting || `${DB_DIR}/preferences.db`);
}
