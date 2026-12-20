/**
 * The semantic cache: a profile's validated result is kept so that a later request that means the same thing (not necessarily the same
 * words) gets that result back without running the whole workflow again. It is meant for expensive, repeatable work, such as a research
 * summary asked for twice in a week, and is off unless a registry entry asks for it (`cache: { ttl_seconds }`).
 *
 * A result is stored only when it is worth reusing and safe to:
 *   - the run succeeded (and so passed the profile's own checks and gates),
 *   - the profile is not `sensitive`, and the task was not `confidential` (money, access and code are never served from a cache),
 *   - nothing in the task or the result was flagged by the input screen.
 * A stored result is served only when the new request is the same kind of task: same profile, same target (workflow or agent), the same
 * facts the owner gave (`variables`) and input, and similar enough in meaning (`similarity` at or above the scorer's threshold). Anything
 * else runs for real. The owner can always ask for a fresh run (`fresh`), and entries expire after their time to live.
 *
 * Similarity comes from the router's scorer: embeddings (LM Studio) when configured, word overlap otherwise, each with its own threshold.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';
import type { RouteScorer } from './scorer.js';
import type { A2ATaskMessage } from './types.js';

export interface CacheThresholds {
  /** Minimum similarity, by the name of the scorer that produced it. */
  [scorer: string]: number;
}

export const DEFAULT_CACHE_THRESHOLDS: CacheThresholds = { lexical: 0.85, embedding: 0.92 };
const FALLBACK_THRESHOLD = 0.9;
const MAX_ENTRIES_PER_PROFILE = 300;
const MAX_OUTPUT_CHARS = 200_000;

export interface CachedResult {
  output: unknown;
  summary?: string;
  /** How alike the new request and the stored one were, 0 to 1. */
  similarity: number;
  /** How old the stored result is, in ms. */
  ageMs: number;
  /** The request the stored result answered. */
  original: string;
  scorer: string;
}

export interface CacheStats {
  entries: number;
  hits: number;
  misses: number;
  evictions: number;
  lastEvictedAt: number | null;
}

/** What makes two tasks the same kind of task: everything but the wording of the instruction. */
export function contextFingerprint(task: A2ATaskMessage): string {
  const stable = (value: unknown): unknown =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]))
      : Array.isArray(value)
        ? value.map(stable)
        : value;
  return createHash('sha256')
    .update(
      JSON.stringify(
        stable({
          tenant: task.context.tenant_id ?? '',
          target: task.payload.target,
          input: task.payload.input,
          variables: task.context.variables,
          expected: task.payload.expected_output ?? '',
        })
      )
    )
    .digest('hex')
    .slice(0, 24);
}

export interface SemanticCacheOptions {
  thresholds?: CacheThresholds;
  clock?: () => number;
  maxEntriesPerProfile?: number;
}

export class SemanticCache {
  private conn: Database.Database | null = null;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private lastEvictedAt: number | null = null;
  private readonly thresholds: CacheThresholds;
  private readonly clock: () => number;
  private readonly maxEntriesPerProfile: number;

  constructor(
    private readonly dbPath: string,
    private readonly scorer: RouteScorer,
    options: SemanticCacheOptions = {},
  ) {
    this.thresholds = { ...DEFAULT_CACHE_THRESHOLDS, ...options.thresholds };
    this.clock = options.clock ?? Date.now;
    this.maxEntriesPerProfile = options.maxEntriesPerProfile ?? MAX_ENTRIES_PER_PROFILE;
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS a2a_cache (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          profile TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          request TEXT NOT NULL,
          output TEXT NOT NULL,
          summary TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          hits INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS a2a_cache_lookup ON a2a_cache (profile, fingerprint, expires_at);
        CREATE INDEX IF NOT EXISTS a2a_cache_eviction ON a2a_cache (profile, hits DESC, id DESC);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /** A stored result for a task that means the same as this one, or undefined. Never throws: a cache that fails is a cache that misses. */
  async lookup(task: A2ATaskMessage): Promise<CachedResult | undefined> {
    try {
      const now = this.clock();
      const rows = this.db
        .prepare('SELECT id, request, output, summary, created_at FROM a2a_cache WHERE profile = ? AND fingerprint = ? AND expires_at > ? ORDER BY hits DESC, created_at DESC LIMIT ?')
        .all(task.recipient, contextFingerprint(task), now, this.maxEntriesPerProfile) as Array<{ id: number; request: string; output: string; summary: string | null; created_at: number }>;
      if (rows.length === 0) return this.miss();

      const { scores, scorer } = await this.scorer.score(task.payload.instruction, rows.map((r) => r.request));
      const threshold = this.thresholds[scorer] ?? FALLBACK_THRESHOLD;
      let best = -1;
      scores.forEach((score, i) => {
        if (score >= threshold && (best < 0 || score > scores[best])) best = i;
      });
      if (best < 0) return this.miss();

      const row = rows[best];
      this.db.prepare('UPDATE a2a_cache SET hits = hits + 1 WHERE id = ?').run(row.id);
      this.hits++;
      return { output: JSON.parse(row.output), ...(row.summary && { summary: row.summary }), similarity: scores[best], ageMs: now - row.created_at, original: row.request, scorer };
    } catch {
      return this.miss();
    }
  }

  /** Keeps a result for `ttlSeconds`. Returns whether it was stored (an oversized output is not). Never throws. */
  store(task: A2ATaskMessage, output: unknown, summary: string | undefined, ttlSeconds: number): boolean {
    try {
      const json = JSON.stringify(output ?? null);
      if (json.length > MAX_OUTPUT_CHARS) return false;
      const now = this.clock();
      this.db
        .prepare('INSERT INTO a2a_cache (profile, fingerprint, request, output, summary, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(task.recipient, contextFingerprint(task), task.payload.instruction, json, summary ?? null, now, now + ttlSeconds * 1000);
      const evicted = this.db
        .prepare('DELETE FROM a2a_cache WHERE profile = ? AND id NOT IN (SELECT id FROM a2a_cache WHERE profile = ? ORDER BY hits DESC, id DESC LIMIT ?)')
        .run(task.recipient, task.recipient, this.maxEntriesPerProfile).changes;
      if (evicted > 0) {
        this.evictions += evicted;
        this.lastEvictedAt = now;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Drops expired entries, and with `profile` every entry of that profile (its behaviour changed, so old results are suspect). */
  invalidate(profile?: string): number {
    const now = this.clock();
    const removed = profile
      ? this.db.prepare('DELETE FROM a2a_cache WHERE profile = ?').run(profile).changes
      : this.db.prepare('DELETE FROM a2a_cache WHERE expires_at <= ?').run(now).changes;
    if (removed > 0) {
      this.evictions += removed;
      this.lastEvictedAt = now;
    }
    return removed;
  }

  stats(): CacheStats {
    return {
      entries: (this.db.prepare('SELECT COUNT(*) AS n FROM a2a_cache').get() as { n: number }).n,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      lastEvictedAt: this.lastEvictedAt,
    };
  }

  private miss(): undefined {
    this.misses++;
    return undefined;
  }
}
