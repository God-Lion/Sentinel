/**
 * Compact persisted decision receipts (`decision_receipts` table inside `audit.db` by default).
 *
 * Records lightweight `(run_id, run_epoch, profile, model, trust_tier, gate_result, artifact_hash, duration_ms)`
 * tuples for fast post-mortem queries and Colab-vs-local comparisons without cryptographic ceremony.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDbDir, openDatabase } from '../utils/sqlite_file.js';
import type { TrustTier } from '../security/trust_tiers.js';

export interface DecisionReceiptInput {
  runId: string;
  runEpoch?: number | null;
  profile: string;
  model: string;
  trustTier?: TrustTier | string | null;
  gateResult: string;
  artifactSummary?: string | Record<string, unknown> | null;
  artifactHash?: string | null;
  durationMs?: number;
  createdAt?: string;
}

export interface DecisionReceipt {
  id: number;
  runId: string;
  runEpoch: number | null;
  profile: string;
  model: string;
  trustTier: string | null;
  gateResult: string;
  artifactHash: string;
  durationMs: number;
  createdAt: string;
}

interface ReceiptRow {
  id: number;
  run_id: string;
  run_epoch: number | null;
  profile: string;
  model: string;
  trust_tier: string | null;
  gate_result: string;
  artifact_hash: string;
  duration_ms: number;
  created_at: string;
}

export const DEFAULT_MAX_RECEIPTS = 50_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function hashArtifactSummary(summary: string | Record<string, unknown> | null | undefined): string {
  const payload = typeof summary === 'string' ? summary : JSON.stringify(summary ?? '');
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32);
}

const toReceipt = (r: ReceiptRow): DecisionReceipt => ({
  id: r.id,
  runId: r.run_id,
  runEpoch: r.run_epoch,
  profile: r.profile,
  model: r.model,
  trustTier: r.trust_tier,
  gateResult: r.gate_result,
  artifactHash: r.artifact_hash,
  durationMs: r.duration_ms,
  createdAt: r.created_at,
});

export class DecisionReceiptStore {
  private conn: Database.Database | null = null;
  private cachedCount: number | null = null;
  private sincePrune = 0;

  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly maxRows: number = DEFAULT_MAX_RECEIPTS,
    private readonly maxAgeDays: number = 90
  ) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS decision_receipts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          run_epoch INTEGER,
          profile TEXT NOT NULL,
          model TEXT NOT NULL,
          trust_tier TEXT,
          gate_result TEXT NOT NULL,
          artifact_hash TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS decision_receipts_by_run ON decision_receipts (run_id);
        CREATE INDEX IF NOT EXISTS decision_receipts_by_profile ON decision_receipts (profile, id);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
    this.invalidateCaches();
  }

  invalidateCaches(): void {
    this.cachedCount = null;
    this.sincePrune = 0;
  }

  count(): number {
    if (this.cachedCount !== null) return this.cachedCount;
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM decision_receipts').get() as { n: number }).n;
    this.cachedCount = n;
    return n;
  }

  record(input: DecisionReceiptInput): DecisionReceipt {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const artifactHash = input.artifactHash?.trim() || hashArtifactSummary(input.artifactSummary);
    const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));
    const tx = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO decision_receipts (run_id, run_epoch, profile, model, trust_tier, gate_result, artifact_hash, duration_ms, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.runId,
          input.runEpoch ?? null,
          input.profile,
          input.model,
          input.trustTier ?? null,
          input.gateResult,
          artifactHash,
          durationMs,
          createdAt
        );
      return {
        id: Number(info.lastInsertRowid),
        runId: input.runId,
        runEpoch: input.runEpoch ?? null,
        profile: input.profile,
        model: input.model,
        trustTier: input.trustTier ?? null,
        gateResult: input.gateResult,
        artifactHash,
        durationMs,
        createdAt,
      };
    });
    let receipt: DecisionReceipt;
    try {
      receipt = tx();
    } catch (err) {
      this.invalidateCaches();
      throw err;
    }
    if (this.cachedCount !== null) this.cachedCount += 1;
    if (++this.sincePrune >= 250) {
      this.sincePrune = 0;
      this.prune();
    }
    return receipt;
  }

  recent(options: { runId?: string; profile?: string; limit?: number } = {}): DecisionReceipt[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const where: string[] = [];
    const args: unknown[] = [];
    if (options.runId) {
      where.push('run_id = ?');
      args.push(options.runId);
    }
    if (options.profile) {
      where.push('profile = ?');
      args.push(options.profile);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM decision_receipts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`
      )
      .all(...args, limit) as ReceiptRow[];
    return rows.map(toReceipt);
  }

  prune(nowMs: number = Date.now()): number {
    const tx = this.db.transaction(() => {
      let deleted = 0;
      const cutoff = this.db
        .prepare('SELECT id FROM decision_receipts ORDER BY id DESC LIMIT 1 OFFSET ?')
        .get(this.maxRows) as { id: number } | undefined;
      if (cutoff) {
        deleted += this.db.prepare('DELETE FROM decision_receipts WHERE id <= ?').run(cutoff.id).changes;
      }
      if (this.maxAgeDays > 0) {
        const cutoffIso = new Date(nowMs - this.maxAgeDays * DAY_MS).toISOString();
        deleted += this.db.prepare('DELETE FROM decision_receipts WHERE created_at < ?').run(cutoffIso).changes;
      }
      return deleted;
    });
    let deleted: number;
    try {
      deleted = tx();
    } catch (err) {
      this.invalidateCaches();
      throw err;
    }
    if (deleted > 0) {
      this.cachedCount = this.cachedCount !== null ? Math.max(0, this.cachedCount - deleted) : null;
    }
    return deleted;
  }
}

function resolveReceiptDbPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const setting = env.PIPELINE_AUDIT_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  if (setting) return setting;
  if (env.VITEST) return ':memory:';
  return `${getDbDir(env)}/audit.db`;
}

export function decisionReceiptStoreFromEnv(env: NodeJS.ProcessEnv = process.env): DecisionReceiptStore | undefined {
  const target = resolveReceiptDbPath(env);
  return target ? new DecisionReceiptStore(target) : undefined;
}

let sharedReceiptStore: DecisionReceiptStore | null = null;
let sharedReceiptPath: string | undefined;

export function getDecisionReceiptStore(env: NodeJS.ProcessEnv = process.env): DecisionReceiptStore | undefined {
  const target = resolveReceiptDbPath(env);
  if (!target) {
    closeDecisionReceiptStore();
    return undefined;
  }
  if (!sharedReceiptStore || sharedReceiptPath !== target) {
    closeDecisionReceiptStore();
    sharedReceiptStore = new DecisionReceiptStore(target);
    sharedReceiptPath = target;
  }
  return sharedReceiptStore;
}

export function closeDecisionReceiptStore(): void {
  sharedReceiptStore?.close();
  sharedReceiptStore = null;
  sharedReceiptPath = undefined;
}

