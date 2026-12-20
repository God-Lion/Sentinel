/**
 * Claimable, bounded, TTL-aware Idempotency Ledger for channel ingress and outbound replies.
 *
 * - Default mode is a bounded in-memory LRU/TTL ledger (zero extra SQLite files).
 * - Optional `dbPath` enables SQLite-backed persistence across restarts when durable
 *   deduplication is required for webhooks or external channel adapters.
 */
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';

export type IdempotencyScope = 'inbound' | 'outbound' | 'webhook';
export type IdempotencyStatus = 'in_flight' | 'completed';

export interface IdempotencyRecord {
  readonly scope: IdempotencyScope;
  readonly key: string;
  readonly status: IdempotencyStatus;
  readonly claimedAt: number;
  readonly expiresAt: number;
  readonly receipt?: unknown;
}

export type IdempotencyClaimResult =
  | { readonly claimed: true }
  | { readonly claimed: false; readonly status: IdempotencyStatus; readonly receipt?: unknown };

export interface ChannelIdempotencyLedgerOptions {
  /** Max entries retained in memory (and pruned in SQLite). Defaults to 2,000. */
  maxEntries?: number;
  /** Default TTL in ms. Defaults to 10 minutes. */
  defaultTtlMs?: number;
  /** Optional SQLite path for durable claimable idempotency across restarts. */
  dbPath?: string;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

export class ChannelIdempotencyLedger {
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly clock: () => number;
  private readonly entries = new Map<string, IdempotencyRecord>();
  private db: Database.Database | null = null;

  constructor(options: ChannelIdempotencyLedgerOptions = {}) {
    this.maxEntries = Math.max(16, options.maxEntries ?? 2_000);
    this.defaultTtlMs = Math.max(1_000, options.defaultTtlMs ?? 10 * 60 * 1_000);
    this.clock = options.now ?? Date.now;

    if (options.dbPath) {
      this.db = openDatabase(options.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS channel_idempotency (
          composite_key TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          idem_key TEXT NOT NULL,
          status TEXT NOT NULL,
          claimed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          receipt_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_channel_idempotency_expires ON channel_idempotency(expires_at);
      `);
    }
  }

  private composite(scope: IdempotencyScope, key: string): string {
    return `${scope}:${key}`;
  }

  /** Atomically claims `(scope, key)` if not currently active. */
  claim(scope: IdempotencyScope, key: string, ttlMs: number = this.defaultTtlMs): IdempotencyClaimResult {
    const trimmed = key.trim();
    if (!trimmed) return { claimed: true };
    const now = this.clock();
    const compositeKey = this.composite(scope, trimmed);
    const expiresAt = now + Math.max(1_000, ttlMs);

    if (this.db) {
      this.db.prepare('DELETE FROM channel_idempotency WHERE expires_at <= ?').run(now);
      const existing = this.db
        .prepare('SELECT status, receipt_json FROM channel_idempotency WHERE composite_key = ?')
        .get(compositeKey) as { status: IdempotencyStatus; receipt_json: string | null } | undefined;
      if (existing) {
        let receipt: unknown;
        if (existing.receipt_json) {
          try {
            receipt = JSON.parse(existing.receipt_json);
          } catch {
            receipt = undefined;
          }
        }
        return { claimed: false, status: existing.status, receipt };
      }
      this.db
        .prepare(
          'INSERT INTO channel_idempotency (composite_key, scope, idem_key, status, claimed_at, expires_at, receipt_json) VALUES (?, ?, ?, ?, ?, ?, NULL)'
        )
        .run(compositeKey, scope, trimmed, 'in_flight', now, expiresAt);
      this.pruneDb();
      return { claimed: true };
    }

    const existing = this.entries.get(compositeKey);
    if (existing && existing.expiresAt > now) {
      return { claimed: false, status: existing.status, receipt: existing.receipt };
    }
    this.entries.set(compositeKey, {
      scope,
      key: trimmed,
      status: 'in_flight',
      claimedAt: now,
      expiresAt,
    });
    this.pruneMemory(now);
    return { claimed: true };
  }

  /** Marks a claimed key as completed, optionally storing a compact receipt. */
  complete(scope: IdempotencyScope, key: string, receipt?: unknown, ttlMs: number = this.defaultTtlMs): void {
    const trimmed = key.trim();
    if (!trimmed) return;
    const now = this.clock();
    const compositeKey = this.composite(scope, trimmed);
    const expiresAt = now + Math.max(1_000, ttlMs);

    if (this.db) {
      const receiptJson = receipt === undefined ? null : JSON.stringify(receipt);
      this.db
        .prepare(
          `INSERT INTO channel_idempotency (composite_key, scope, idem_key, status, claimed_at, expires_at, receipt_json)
           VALUES (?, ?, ?, 'completed', ?, ?, ?)
           ON CONFLICT(composite_key) DO UPDATE SET status = 'completed', expires_at = excluded.expires_at, receipt_json = excluded.receipt_json`
        )
        .run(compositeKey, scope, trimmed, now, expiresAt, receiptJson);
      return;
    }

    const prev = this.entries.get(compositeKey);
    this.entries.set(compositeKey, {
      scope,
      key: trimmed,
      status: 'completed',
      claimedAt: prev?.claimedAt ?? now,
      expiresAt,
      receipt,
    });
    this.pruneMemory(now);
  }

  /** Releases an in-flight claim (e.g., on transient error before delivery) so retries can proceed. */
  release(scope: IdempotencyScope, key: string): void {
    const trimmed = key.trim();
    if (!trimmed) return;
    const compositeKey = this.composite(scope, trimmed);
    if (this.db) {
      this.db.prepare('DELETE FROM channel_idempotency WHERE composite_key = ?').run(compositeKey);
      return;
    }
    this.entries.delete(compositeKey);
  }

  size(): number {
    if (this.db) {
      const row = this.db.prepare('SELECT COUNT(*) AS n FROM channel_idempotency WHERE expires_at > ?').get(this.clock()) as { n: number };
      return row.n;
    }
    this.pruneMemory(this.clock());
    return this.entries.size;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private pruneMemory(now: number): void {
    if (this.entries.size <= this.maxEntries) return;
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= now) this.entries.delete(k);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private pruneDb(): void {
    if (!this.db) return;
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM channel_idempotency').get() as { n: number };
    const excess = row.n - this.maxEntries;
    if (excess > 0) {
      this.db
        .prepare(
          'DELETE FROM channel_idempotency WHERE composite_key IN (SELECT composite_key FROM channel_idempotency ORDER BY claimed_at ASC LIMIT ?)'
        )
        .run(excess);
    }
  }
}
