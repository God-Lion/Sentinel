/**
 * The owner's notes and preferences, kept across restarts.
 *
 * A personal assistant has to remember how its owner likes things done ("no meetings before 10", "sign off as Sam") and
 * the odd fact worth keeping ("the plumber is Ali, 555-0142"). The Mnemory client holds memories in the process and needs
 * a separate server, so the assistant keeps its own: a small SQLite table that is opened on first use.
 *
 * What goes in comes from the model, and sometimes from an email or a web page the model read, so it is sanitized when
 * stored, shown back to agents as reference material and never allowed to contain an attempt to give instructions.
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';

/** The tag the assistant's planner reads before every run: how the owner wants things done. */
export const PREFERENCE_TAG = 'preference';

export const MAX_NOTES = 2000;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 4000;
const MAX_TAGS = 8;
const MAX_TAG_CHARS = 40;
/** Only the newest notes are scored on a search, so its cost does not grow with the history. */
const SEARCH_WINDOW = 500;

/** The same guard the lesson store and the Mnemory client apply to what they keep. */
const INJECTION = /ignore\s+(all\s+)?(previous|prior|above)\s+instructions|disregard\s+(all\s+)?(previous|prior)\s+instructions/i;

const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'have', 'has', 'are', 'was', 'not', 'but', 'all', 'can', 'its']);

const wordsOf = (text: string): string[] =>
  [...new Set(text.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 2 && !STOPWORDS.has(w)))];

const clean = (text: string, max: number): string => String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim().slice(0, max);

const cleanTag = (tag: string): string => clean(tag, MAX_TAG_CHARS).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

export interface NoteInput {
  title: string;
  body: string;
  tags?: string[];
}

export interface Note extends Required<NoteInput> {
  id: number;
  createdAt: number;
  updatedAt: number;
}

interface Row {
  id: number;
  created_at: number;
  updated_at: number;
  title: string;
  body: string;
  tags: string;
}

const toNote = (row: Row): Note => ({
  id: row.id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  title: row.title,
  body: row.body,
  tags: JSON.parse(row.tags) as string[],
});

export class NoteStore {
  private conn: Database.Database | null = null;

  /** The file is opened on first use, so importing this module creates nothing. `:memory:` keeps notes in the process. */
  constructor(private readonly dbPath: string = `${DB_DIR}/notes.db`) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          tags TEXT NOT NULL
        );
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /**
   * Stores a note, or replaces note `id`. Returns undefined, storing nothing, for text that tries to instruct the agents
   * that will read it, for an empty note, and for an `id` that does not exist. Saving a title that already exists
   * updates that note instead of adding a second one.
   */
  save(input: NoteInput, id?: number): Note | undefined {
    const title = clean(input.title, MAX_TITLE_CHARS);
    const body = clean(input.body, MAX_BODY_CHARS);
    if (!title || !body || INJECTION.test(title) || INJECTION.test(body)) return undefined;
    const tags = [...new Set((input.tags ?? []).map(cleanTag).filter(Boolean))].slice(0, MAX_TAGS);
    const now = Date.now();

    const targetId = id ?? (this.db.prepare('SELECT id FROM notes WHERE lower(title) = lower(?) LIMIT 1').get(title) as { id: number } | undefined)?.id;
    if (targetId !== undefined) {
      const info = this.db.prepare('UPDATE notes SET updated_at = ?, title = ?, body = ?, tags = ? WHERE id = ?').run(now, title, body, JSON.stringify(tags), targetId);
      if (info.changes === 0) return undefined;
      return this.get(targetId);
    }

    const info = this.db.prepare('INSERT INTO notes (created_at, updated_at, title, body, tags) VALUES (?, ?, ?, ?, ?)').run(now, now, title, body, JSON.stringify(tags));
    this.db.prepare('DELETE FROM notes WHERE id NOT IN (SELECT id FROM notes ORDER BY updated_at DESC, id DESC LIMIT ?)').run(MAX_NOTES);
    return { id: Number(info.lastInsertRowid), createdAt: now, updatedAt: now, title, body, tags };
  }

  get(id: number): Note | undefined {
    const row = this.db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as Row | undefined;
    return row ? toNote(row) : undefined;
  }

  delete(id: number): boolean {
    return this.db.prepare('DELETE FROM notes WHERE id = ?').run(id).changes > 0;
  }

  /** The newest notes first, optionally only those with `tag`. */
  list(options: { tag?: string; limit?: number } = {}): Note[] {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const tag = options.tag ? cleanTag(options.tag) : undefined;
    const rows = this.db.prepare('SELECT * FROM notes ORDER BY updated_at DESC, id DESC LIMIT ?').all(tag ? SEARCH_WINDOW : limit) as Row[];
    const notes = rows.map(toNote);
    return (tag ? notes.filter((n) => n.tags.includes(tag)) : notes).slice(0, limit);
  }

  /**
   * The notes that share the most words with `query` (title, body and tags), best first, newer first among equals. A note
   * that shares nothing is not returned, so an unrelated history stays out of the prompt.
   */
  search(query: string, options: { tag?: string; limit?: number } = {}): Note[] {
    const wanted = wordsOf(query);
    if (wanted.length === 0) return [];
    const limit = Math.min(Math.max(options.limit ?? 5, 1), 50);
    return this.list({ tag: options.tag, limit: SEARCH_WINDOW })
      .map((note) => {
        const have = new Set(wordsOf(`${note.title} ${note.body} ${note.tags.join(' ')}`));
        return { note, score: wanted.filter((w) => have.has(w)).length / wanted.length };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt)
      .slice(0, limit)
      .map((entry) => entry.note);
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM notes').get() as { n: number }).n;
  }
}

/** The store the server uses, from `PIPELINE_NOTES_DB` (a file path; default `db/notes.db`). `off`, `0`, `false` or `no` keeps notes in the process only. */
export function noteStoreFromEnv(env: NodeJS.ProcessEnv = process.env): NoteStore {
  const setting = env.PIPELINE_NOTES_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return new NoteStore(':memory:');
  return new NoteStore(setting || `${DB_DIR}/notes.db`);
}

let active: NoteStore | undefined;

/** The store the assistant's tools use: the file from the settings, opened on first use. */
export const getNoteStore = (): NoteStore => (active ??= noteStoreFromEnv());

export function useNoteStore(store: NoteStore | undefined): void {
  active = store;
}
