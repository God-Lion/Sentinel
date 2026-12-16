/**
 * What earlier runs learned, kept across restarts.
 *
 * The Mnemory client (`mnemory/client.ts`) holds its memories in the process, so anything stored there is gone after a
 * restart and cannot carry a lesson from one run to the next. Lessons are the one kind of memory the pipeline writes by
 * itself (a run that failed, or needed more than one attempt, leaves one), so they live here, in SQLite, scoped to the
 * workspace they are about: a lesson about one repository must not steer work on another.
 *
 * Lessons are built from tool output and agent text, so they are sanitized when stored, shown to agents as reference
 * material rather than instructions, and never allowed to contain an attempt to give instructions.
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { SELF_MAINTENANCE_ARCHETYPES } from '../improvement/self_maintenance.js';

export type LessonOutcome = 'failed' | 'recovered';

export interface LessonInput {
  /** The workspace the lesson is about (an absolute path). */
  workspace: string;
  outcome: LessonOutcome;
  /** The route the run took (its archetype). */
  route: string;
  title: string;
  text: string;
  files?: string[];
  /**
   * Whether a person or a check stands behind it. Lessons the system writes about itself (post-mortems, syntheses) are not, and
   * are marked so the code that must not learn from its own output can leave them out (`verifiedOnly`). Default: true.
   */
  verified?: boolean;
}

export interface Lesson extends LessonInput {
  id: number;
  createdAt: number;
}

export interface LessonReadOptions {
  /** Leave out lessons nobody has verified. */
  verifiedOnly?: boolean;
}

export interface ConsolidatedDirective {
  title: string;
  directive: string;
  route: string;
  files: string[];
}

export interface MemoryConsolidationResult {
  consolidatedCount: number;
  prunedCount: number;
  directives: ConsolidatedDirective[];
}

/** Lessons kept per workspace; the oldest go first. */
export const MAX_LESSONS_PER_WORKSPACE = 200;
const MAX_TEXT_CHARS = 3000;
const MAX_TITLE_CHARS = 200;
const MAX_FILES = 20;
/** Only the newest lessons are scored on recall, so its cost does not grow with the history. */
const RECALL_WINDOW = 200;

/** The same guard the Mnemory client applies to what it stores. */
const INJECTION = /ignore\s+(all\s+)?(previous|prior|above)\s+instructions|disregard\s+(all\s+)?(previous|prior)\s+instructions/i;

const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'have', 'has', 'are', 'was', 'not', 'but', 'all', 'can', 'its']);

const wordsOf = (text: string): string[] =>
  [...new Set(text.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 2 && !STOPWORDS.has(w)))];

const clean = (text: string, max: number): string => String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim().slice(0, max);

/** A new lesson this similar (shared words over all words) to a recent one of the same route says nothing new. */
const NEAR_DUPLICATE = 0.8;
/**
 * Only texts with at least this many distinct words are compared: in a short note one changed word is a different note ("older
 * passkey note" and "newer passkey note"), while a long automatic post-mortem reworded is the same advice.
 */
const MIN_WORDS_FOR_DUPLICATE_CHECK = 12;
/** How many of a workspace's newest lessons a new one is compared with. */
const DUPLICATE_WINDOW = 40;

const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
};

interface Row {
  id: number;
  workspace: string;
  created_at: number;
  outcome: LessonOutcome;
  route: string;
  title: string;
  text: string;
  files: string;
  verified: number;
}

const toLesson = (row: Row): Lesson => ({
  id: row.id,
  workspace: row.workspace,
  createdAt: row.created_at,
  outcome: row.outcome,
  route: row.route,
  title: row.title,
  text: row.text,
  files: JSON.parse(row.files) as string[],
  verified: row.verified !== 0,
});

export class LessonStore {
  private conn: Database.Database | null = null;

  /** The file is opened on first use, so importing this module creates nothing. `:memory:` keeps lessons in the process. */
  constructor(private readonly dbPath: string = ':memory:') {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS lessons (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          workspace TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          outcome TEXT NOT NULL,
          route TEXT NOT NULL,
          title TEXT NOT NULL,
          text TEXT NOT NULL,
          files TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS lessons_by_workspace ON lessons (workspace, id);
      `);
      // Files made before lessons were marked verified or not: what they hold was written without the mark, so it counts as verified
      const columns = this.conn.prepare('PRAGMA table_info(lessons)').all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === 'verified')) this.conn.exec('ALTER TABLE lessons ADD COLUMN verified INTEGER NOT NULL DEFAULT 1');
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /**
   * Stores a lesson. Returns undefined, storing nothing, for text that tries to instruct the agents that will read it
   * and for a lesson this workspace already has.
   */
  record(input: LessonInput): Lesson | undefined {
    const text = clean(input.text, MAX_TEXT_CHARS);
    const title = clean(input.title, MAX_TITLE_CHARS);
    if (!text || !title || INJECTION.test(text) || INJECTION.test(title)) return undefined;

    const duplicate = this.db.prepare('SELECT id FROM lessons WHERE workspace = ? AND text = ? LIMIT 1').get(input.workspace, text);
    if (duplicate) return undefined;

    // The same advice reworded (a failing routine writes it again every time it fails) is one lesson, not forty
    const words = new Set(wordsOf(text));
    if (words.size >= MIN_WORDS_FOR_DUPLICATE_CHECK) {
      const recent = this.db
        .prepare('SELECT text FROM lessons WHERE workspace = ? AND route = ? AND outcome = ? ORDER BY id DESC LIMIT ?')
        .all(input.workspace, clean(input.route, 100), input.outcome, DUPLICATE_WINDOW) as Array<{ text: string }>;
      if (recent.some((r) => jaccard(words, new Set(wordsOf(r.text))) >= NEAR_DUPLICATE)) return undefined;
    }

    const files = (input.files ?? []).slice(0, MAX_FILES).map((f) => clean(f, 300));
    const createdAt = Date.now();
    const info = this.db
      .prepare('INSERT INTO lessons (workspace, created_at, outcome, route, title, text, files, verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.workspace, createdAt, input.outcome, clean(input.route, 100), title, text, JSON.stringify(files), input.verified === false ? 0 : 1);

    this.db
      .prepare('DELETE FROM lessons WHERE workspace = ? AND id NOT IN (SELECT id FROM lessons WHERE workspace = ? ORDER BY id DESC LIMIT ?)')
      .run(input.workspace, input.workspace, MAX_LESSONS_PER_WORKSPACE);

    return { ...input, title, text, files, route: clean(input.route, 100), verified: input.verified !== false, id: Number(info.lastInsertRowid), createdAt };
  }

  /**
   * The lessons of a workspace that share the most words with `query`, best first (newer first among equals).
   * A lesson that shares nothing is not returned, so an unrelated history stays out of the prompt.
   */
  recall(workspace: string, query: string, limit = 5, options: LessonReadOptions = {}): Lesson[] {
    const wanted = wordsOf(query);
    if (wanted.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT * FROM lessons WHERE workspace = ? ${options.verifiedOnly ? 'AND verified = 1' : ''} ORDER BY id DESC LIMIT ?`)
      .all(workspace, RECALL_WINDOW) as Row[];
    return rows
      .map((row) => {
        const have = new Set(wordsOf(`${row.title} ${row.text} ${row.files}`));
        const shared = wanted.filter((w) => have.has(w)).length;
        return { row, score: shared / wanted.length };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.row.id - a.row.id)
      .slice(0, limit)
      .map((entry) => toLesson(entry.row));
  }

  /**
   * Active Recall Injection: Pre-filters and scores lessons matching specific AST node symbols
   * and affected files, giving structural grounding to memory retrieval.
   */
  recallForAstNodes(workspace: string, astNodesOrSymbols: string[], query?: string, limit = 5): Lesson[] {
    const rawSymbols = (astNodesOrSymbols || []).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const symbolSet = new Set(rawSymbols);
    const queryWords = query ? wordsOf(query) : [];

    const rows = this.db.prepare('SELECT * FROM lessons WHERE workspace = ? ORDER BY id DESC LIMIT ?').all(workspace, RECALL_WINDOW) as Row[];

    return rows
      .map((row) => {
        let score = 0;
        const lessonFiles = (JSON.parse(row.files || '[]') as string[]).map((f) => f.toLowerCase());
        const lessonTextLower = `${row.title} ${row.text}`.toLowerCase();

        // 1. Direct AST symbol match bonus (Structural Anchor)
        for (const sym of symbolSet) {
          if (lessonTextLower.includes(sym)) score += 3.0;
          for (const file of lessonFiles) {
            if (file.includes(sym) || sym.includes(file)) score += 2.5;
          }
        }

        // 2. Query words match
        if (queryWords.length > 0) {
          const have = new Set(wordsOf(`${row.title} ${row.text} ${row.files}`));
          const shared = queryWords.filter((w) => have.has(w)).length;
          score += (shared / queryWords.length) * 1.5;
        }

        return { row, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.row.id - a.row.id)
      .slice(0, limit)
      .map((entry) => toLesson(entry.row));
  }

  /**
   * Sleep Cycle Memory Transfer & Consolidation:
   * Aggregates individual failed/recovered runs into high-level workspace directives,
   * synthesizes long-term architectural guidelines, and prunes redundant short-term records.
   */
  consolidateMemories(workspace: string): MemoryConsolidationResult {
    const consolidateTx = this.db.transaction(() => this.doConsolidateMemories(workspace));
    return consolidateTx();
  }

  private doConsolidateMemories(workspace: string): MemoryConsolidationResult {
    const rows = this.db.prepare('SELECT * FROM lessons WHERE workspace = ? ORDER BY id ASC').all(workspace) as Row[];
    if (rows.length < 2) {
      return { consolidatedCount: 0, prunedCount: 0, directives: [] };
    }

    const clusters = new Map<string, Row[]>();
    for (const row of rows) {
      if (row.route === 'consolidated-directive') continue;

      const files = JSON.parse(row.files || '[]') as string[];
      const key = files.length > 0 ? files.slice(0, 2).sort().join('|') : row.route;
      if (!clusters.has(key)) clusters.set(key, []);
      clusters.get(key)!.push(row);
    }

    const directives: ConsolidatedDirective[] = [];
    const rowsToPrune: number[] = [];

    for (const [key, clusterRows] of clusters.entries()) {
      if (clusterRows.length >= 2) {
        const failureCount = clusterRows.filter((r) => r.outcome === 'failed').length;
        const recoveredCount = clusterRows.filter((r) => r.outcome === 'recovered').length;
        const primaryFiles = Array.from(new Set(clusterRows.flatMap((r) => JSON.parse(r.files || '[]') as string[]))).slice(0, 5);

        const title = `Directive: Pattern synthesis for ${key}`;
        const summaryPoints = clusterRows.map((r) => r.title).slice(0, 3).join('; ');
        const directiveText = `Consolidated architectural guideline: Across ${clusterRows.length} observed runs (${failureCount} failed, ${recoveredCount} recovered) touching [${primaryFiles.join(', ')}], recurrent failure patterns occurred (${summaryPoints}). Ensure interface contracts, schema validation, and connected AST synapses are verified before mutation.`;

        const record = this.record({
          workspace,
          outcome: 'recovered',
          route: 'consolidated-directive',
          title,
          text: directiveText,
          files: primaryFiles,
        });

        if (record) {
          directives.push({
            title,
            directive: directiveText,
            route: 'consolidated-directive',
            files: primaryFiles,
          });
          rowsToPrune.push(...clusterRows.slice(0, clusterRows.length - 1).map((r) => r.id));
        }
      }
    }

    let prunedCount = 0;
    if (rowsToPrune.length > 0) {
      const placeholders = rowsToPrune.map(() => '?').join(',');
      const info = this.db.prepare(`DELETE FROM lessons WHERE id IN (${placeholders})`).run(...rowsToPrune);
      prunedCount = info.changes;
    }

    return {
      consolidatedCount: directives.length,
      prunedCount,
      directives,
    };
  }

  /** The newest lessons of a workspace, newest first, whatever they are about. */
  recent(workspace: string, limit = 5, options: LessonReadOptions = {}): Lesson[] {
    const rows = this.db
      .prepare(`SELECT * FROM lessons WHERE workspace = ? ${options.verifiedOnly ? 'AND verified = 1' : ''} ORDER BY id DESC LIMIT ?`)
      .all(workspace, Math.min(Math.max(limit, 1), 50)) as Row[];
    return rows.map(toLesson);
  }

  /** Every workspace that has lessons, the one with the newest lesson first. */
  workspaces(): string[] {
    const rows = this.db.prepare('SELECT workspace, MAX(id) AS newest FROM lessons GROUP BY workspace ORDER BY newest DESC').all() as Array<{ workspace: string }>;
    return rows.map((r) => r.workspace);
  }

  count(workspace: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM lessons WHERE workspace = ?').get(workspace) as { n: number }).n;
  }

  /** Every lesson of every workspace. */
  countAll(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM lessons').get() as { n: number }).n;
  }

  /**
   * Removes the lessons the system's own self-maintenance runs left (route REFLECT_PROMPT) and the syntheses made from them.
   * Those were written by a loop that failed on every pass, and say nothing about the workspace. Returns how many went.
   */
  purgeSelfMaintenance(): number {
    const routes = SELF_MAINTENANCE_ARCHETYPES.map((a) => `'${a}'`).join(', ');
    return this.db
      .prepare(`DELETE FROM lessons WHERE route IN (${routes}) OR (route = 'synthesized-directive' AND (text LIKE '%targetDirectory%' OR text LIKE '%target directory%' OR title LIKE '%target directory%'))`)
      .run().changes;
  }

  /** Marks the lessons the system wrote about itself ("Automatic ... (unverified): ...") as unverified; returns how many changed. */
  markAutomaticUnverified(): number {
    return this.db
      .prepare(
        `UPDATE lessons SET verified = 0 WHERE verified = 1 AND (text LIKE 'Automatic post-mortem (unverified):%' OR text LIKE 'Automatic synthesis of earlier lessons (unverified):%')`
      )
      .run().changes;
  }

  /** Forgets every lesson of every workspace; returns how many there were. */
  clear(): number {
    return this.db.prepare('DELETE FROM lessons').run().changes;
  }
}

/**
 * The store the server uses, from `PIPELINE_LESSONS_DB` (a file path; default `db/lessons.db`). `off`, `0`, `false` or `no`
 * keeps lessons in the process only.
 */
export function lessonStoreFromEnv(env: NodeJS.ProcessEnv = process.env): LessonStore {
  const setting = env.PIPELINE_LESSONS_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return new LessonStore(':memory:');
  return new LessonStore(setting || `${DB_DIR}/lessons.db`);
}

let active = new LessonStore(':memory:');

/** The store the pipeline's memory operations use. In the process until the server picks a file (`useLessonStore`). */
export const getLessonStore = (): LessonStore => active;

export function useLessonStore(store: LessonStore): void {
  active = store;
}
