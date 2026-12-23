/**
 * Append-Only SQLite Event Store with Transactional Outbox, Snapshots,
 * Projection Checkpoints, and Deferred Pre-Bus Backlog.
 *
 * Guarantees:
 *   - Strictly increasing global `seq` and hash-chained SHA-256 integrity (`prevHash` -> `hash`).
 *   - Mandatory CWE-532 scrubbing BEFORE canonical JSON serialization and hashing.
 *   - Strict `idempotencyKey` deduplication (returns existing row without duplicate outbox entries).
 *   - Optimistic concurrency control (`expectedVersion` per aggregate).
 *   - Write-first atomic transaction inserting `event_log` and `event_outbox` together.
 */
import type Database from 'better-sqlite3';
import { DB_DIR, openDatabase } from '../utils/sqlite_file.js';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import {
  EVENT_GENESIS_HASH,
  EventAppendInputSchema,
  OptimisticConcurrencyError,
  canonicalJson,
  computeEventHash,
  newEventId,
  type DeferredEventRecord,
  type DeferredStatus,
  type EventAppendInput,
  type OutboxRecord,
  type OutboxStatus,
  type PreBusRejectCode,
  type SentinelAggregateType,
  type SentinelEventRecord,
  type SnapshotRecord,
} from './types.js';

interface EventRow {
  seq: number;
  event_id: string;
  idempotency_key: string;
  aggregate_type: SentinelAggregateType;
  aggregate_id: string;
  event_type: string;
  version: number;
  correlation_id: string;
  causation_id: string | null;
  payload_json: string;
  untrusted: number;
  prev_hash: string;
  hash: string;
  created_at_ms: number;
}

interface OutboxRow {
  id: number;
  seq: number;
  event_id: string;
  channel: string;
  status: OutboxStatus;
  attempts: number;
  next_attempt_at_ms: number;
  last_error: string | null;
  published_at_ms: number | null;
  created_at_ms: number;
}

interface DeferredRow {
  id: number;
  idempotency_key: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  correlation_id: string;
  causation_id: string | null;
  untrusted: number;
  payload_json: string;
  reason_code: PreBusRejectCode;
  reason_detail: string;
  status: DeferredStatus;
  created_at_ms: number;
  updated_at_ms: number;
}

interface SnapshotRow {
  aggregate_type: SentinelAggregateType;
  aggregate_id: string;
  last_seq: number;
  version: number;
  state_json: string;
  created_at_ms: number;
}

const toEventRecord = (r: EventRow): SentinelEventRecord => ({
  seq: r.seq,
  eventId: r.event_id,
  idempotencyKey: r.idempotency_key,
  aggregateType: r.aggregate_type,
  aggregateId: r.aggregate_id,
  eventType: r.event_type,
  version: r.version,
  correlationId: r.correlation_id,
  causationId: r.causation_id ?? undefined,
  payloadJson: r.payload_json,
  untrusted: r.untrusted === 1,
  prevHash: r.prev_hash,
  hash: r.hash,
  createdAtMs: r.created_at_ms,
});

const toOutboxRecord = (r: OutboxRow): OutboxRecord => ({
  id: r.id,
  seq: r.seq,
  eventId: r.event_id,
  channel: r.channel,
  status: r.status,
  attempts: r.attempts,
  nextAttemptAtMs: r.next_attempt_at_ms,
  lastError: r.last_error ?? undefined,
  publishedAtMs: r.published_at_ms ?? undefined,
  createdAtMs: r.created_at_ms,
});

const toDeferredRecord = (r: DeferredRow): DeferredEventRecord => ({
  id: r.id,
  idempotencyKey: r.idempotency_key,
  aggregateType: r.aggregate_type,
  aggregateId: r.aggregate_id,
  eventType: r.event_type,
  correlationId: r.correlation_id,
  causationId: r.causation_id ?? undefined,
  untrusted: r.untrusted === 1,
  payloadJson: r.payload_json,
  reasonCode: r.reason_code,
  reasonDetail: r.reason_detail,
  status: r.status,
  createdAtMs: r.created_at_ms,
  updatedAtMs: r.updated_at_ms,
});

const toSnapshotRecord = (r: SnapshotRow): SnapshotRecord => ({
  aggregateType: r.aggregate_type,
  aggregateId: r.aggregate_id,
  lastSeq: r.last_seq,
  version: r.version,
  stateJson: r.state_json,
  createdAtMs: r.created_at_ms,
});

function createEventSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_log (
      seq INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      version INTEGER NOT NULL,
      correlation_id TEXT NOT NULL,
      causation_id TEXT,
      payload_json TEXT NOT NULL,
      untrusted INTEGER NOT NULL DEFAULT 0,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      UNIQUE(aggregate_type, aggregate_id, version)
    );
    CREATE INDEX IF NOT EXISTS idx_event_log_agg ON event_log (aggregate_type, aggregate_id, version);
    CREATE INDEX IF NOT EXISTS idx_event_log_corr ON event_log (correlation_id, seq);
    CREATE INDEX IF NOT EXISTS idx_event_log_type ON event_log (event_type, seq);

    CREATE TABLE IF NOT EXISTS event_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seq INTEGER NOT NULL UNIQUE,
      event_id TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at_ms INTEGER NOT NULL,
      last_error TEXT,
      published_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_event_outbox_pending ON event_outbox (status, next_attempt_at_ms, seq);

    CREATE TABLE IF NOT EXISTS event_deferred_backlog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key TEXT NOT NULL,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      causation_id TEXT,
      untrusted INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      reason_detail TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'deferred',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_event_deferred_status ON event_deferred_backlog (status, id);

    CREATE TABLE IF NOT EXISTS event_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      last_seq INTEGER NOT NULL,
      version INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      UNIQUE(aggregate_type, aggregate_id, version)
    );

    CREATE TABLE IF NOT EXISTS projection_checkpoints (
      projection_name TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);
}

export interface AppendOptions {
  enqueueOutbox?: boolean;
  channel?: string;
  eventId?: string;
}

export interface DeferredEntryInput {
  idempotencyKey: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  correlationId: string;
  causationId?: string;
  untrusted?: boolean;
  payload: Record<string, unknown>;
  reasonCode: PreBusRejectCode;
  reasonDetail: string;
}

export class EventStore {
  private conn: Database.Database | null = null;
  private readonly now: () => number;

  constructor(
    private readonly dbPath: string = ':memory:',
    options: { now?: () => number } = {}
  ) {
    this.now = options.now ?? Date.now;
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      createEventSchema(this.conn);
    }
    return this.conn;
  }

  /** Exposed strictly for integrity/tamper diagnostics inside tests and reconcilers. */
  get rawDb(): Database.Database {
    return this.db;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /**
   * Atomically appends an event to `event_log` and (by default) `event_outbox`.
   * Applies CWE-532 secret redaction before canonical JSON serialization and SHA-256 hashing.
   */
  append(
    input: EventAppendInput,
    options: AppendOptions = {}
  ): { record: SentinelEventRecord; deduplicated: boolean } {
    const parsed = EventAppendInputSchema.parse(input);
    const sanitizedPayload = redactCwe532Secrets(parsed.payload);
    const payloadJson = canonicalJson(sanitizedPayload);
    const enqueueOutbox = options.enqueueOutbox !== false;
    const channel = options.channel ?? 'sentinel_events';
    const createdAtMs = this.now();

    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM event_log WHERE idempotency_key = ?')
        .get(parsed.idempotencyKey) as EventRow | undefined;
      if (existing) {
        return { record: toEventRecord(existing), deduplicated: true };
      }

      const verRow = this.db
        .prepare(
          'SELECT COALESCE(MAX(version), 0) AS v FROM event_log WHERE aggregate_type = ? AND aggregate_id = ?'
        )
        .get(parsed.aggregateType, parsed.aggregateId) as { v: number };
      const currentVersion = verRow.v;
      if (parsed.expectedVersion !== undefined && currentVersion !== parsed.expectedVersion) {
        throw new OptimisticConcurrencyError(
          parsed.aggregateType,
          parsed.aggregateId,
          parsed.expectedVersion,
          currentVersion
        );
      }

      const last = this.db
        .prepare('SELECT seq, hash FROM event_log ORDER BY seq DESC LIMIT 1')
        .get() as { seq: number; hash: string } | undefined;
      const seq = (last?.seq ?? 0) + 1;
      const prevHash = last?.hash ?? EVENT_GENESIS_HASH;
      const eventId = options.eventId ?? newEventId(createdAtMs);
      const version = currentVersion + 1;
      const hash = computeEventHash({ seq, eventId, payloadJson, prevHash });

      this.db
        .prepare(
          `INSERT INTO event_log (
             seq, event_id, idempotency_key, aggregate_type, aggregate_id, event_type,
             version, correlation_id, causation_id, payload_json, untrusted, prev_hash, hash, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          seq,
          eventId,
          parsed.idempotencyKey,
          parsed.aggregateType,
          parsed.aggregateId,
          parsed.eventType,
          version,
          parsed.correlationId,
          parsed.causationId ?? null,
          payloadJson,
          parsed.untrusted ? 1 : 0,
          prevHash,
          hash,
          createdAtMs
        );

      if (enqueueOutbox) {
        this.db
          .prepare(
            `INSERT INTO event_outbox (seq, event_id, channel, status, attempts, next_attempt_at_ms, created_at_ms)
             VALUES (?, ?, ?, 'pending', 0, ?, ?)`
          )
          .run(seq, eventId, channel, createdAtMs, createdAtMs);
      }

      const record: SentinelEventRecord = {
        seq,
        eventId,
        idempotencyKey: parsed.idempotencyKey,
        aggregateType: parsed.aggregateType,
        aggregateId: parsed.aggregateId,
        eventType: parsed.eventType,
        version,
        correlationId: parsed.correlationId,
        causationId: parsed.causationId,
        payloadJson,
        untrusted: parsed.untrusted === true,
        prevHash,
        hash,
        createdAtMs,
      };
      return { record, deduplicated: false };
    });

    return tx.immediate();
  }

  // ---- Event Log Reads ----

  getBySeq(seq: number): SentinelEventRecord | undefined {
    const row = this.db.prepare('SELECT * FROM event_log WHERE seq = ?').get(seq) as EventRow | undefined;
    return row && toEventRecord(row);
  }

  getByIdempotencyKey(key: string): SentinelEventRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM event_log WHERE idempotency_key = ?')
      .get(key) as EventRow | undefined;
    return row && toEventRecord(row);
  }

  latestSeq(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM event_log')
      .get() as { s: number };
    return row.s;
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM event_log').get() as { n: number };
    return row.n;
  }

  readAfter(afterSeq: number, limit = 500): SentinelEventRecord[] {
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 5000);
    const rows = this.db
      .prepare('SELECT * FROM event_log WHERE seq > ? ORDER BY seq ASC LIMIT ?')
      .all(afterSeq, bounded) as EventRow[];
    return rows.map(toEventRecord);
  }

  readAggregate(
    aggregateType: SentinelAggregateType,
    aggregateId: string,
    afterVersion = 0
  ): SentinelEventRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM event_log WHERE aggregate_type = ? AND aggregate_id = ? AND version > ? ORDER BY version ASC'
      )
      .all(aggregateType, aggregateId, afterVersion) as EventRow[];
    return rows.map(toEventRecord);
  }

  readByCorrelation(correlationId: string): SentinelEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM event_log WHERE correlation_id = ? ORDER BY seq ASC')
      .all(correlationId) as EventRow[];
    return rows.map(toEventRecord);
  }

  // ---- Transactional Outbox ----

  listPendingOutbox(nowMs: number = this.now(), limit = 100): OutboxRecord[] {
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 1000);
    const rows = this.db
      .prepare(
        `SELECT * FROM event_outbox
         WHERE status = 'pending' AND next_attempt_at_ms <= ?
         ORDER BY seq ASC LIMIT ?`
      )
      .all(nowMs, bounded) as OutboxRow[];
    return rows.map(toOutboxRecord);
  }

  markOutboxPublished(id: number, nowMs: number = this.now()): void {
    this.db
      .prepare(
        `UPDATE event_outbox SET status = 'published', published_at_ms = ?, last_error = NULL WHERE id = ?`
      )
      .run(nowMs, id);
  }

  markOutboxRetry(
    id: number,
    error: string,
    nextAttemptAtMs: number,
    maxAttempts: number
  ): OutboxStatus {
    const current = this.db
      .prepare('SELECT attempts FROM event_outbox WHERE id = ?')
      .get(id) as { attempts: number } | undefined;
    const attempts = (current?.attempts ?? 0) + 1;
    const status: OutboxStatus = attempts >= maxAttempts ? 'dead_letter' : 'pending';
    const cleanError = String(redactCwe532Secrets(error)).slice(0, 500);
    this.db
      .prepare(
        `UPDATE event_outbox SET status = ?, attempts = ?, next_attempt_at_ms = ?, last_error = ? WHERE id = ?`
      )
      .run(status, attempts, nextAttemptAtMs, cleanError, id);
    return status;
  }

  outboxStats(): { pending: number; published: number; deadLetter: number } {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS n FROM event_outbox GROUP BY status')
      .all() as Array<{ status: OutboxStatus; n: number }>;
    const stats = { pending: 0, published: 0, deadLetter: 0 };
    for (const r of rows) {
      if (r.status === 'pending') stats.pending = r.n;
      else if (r.status === 'published') stats.published = r.n;
      else if (r.status === 'dead_letter') stats.deadLetter = r.n;
    }
    return stats;
  }

  // ---- Deferred Pre-Bus Backlog ----

  enqueueDeferred(entry: DeferredEntryInput): DeferredEventRecord {
    const nowMs = this.now();
    const payloadJson = canonicalJson(redactCwe532Secrets(entry.payload ?? {}));
    const reasonDetail = String(redactCwe532Secrets(entry.reasonDetail)).slice(0, 500);
    const info = this.db
      .prepare(
        `INSERT INTO event_deferred_backlog (
           idempotency_key, aggregate_type, aggregate_id, event_type, correlation_id,
           causation_id, untrusted, payload_json, reason_code, reason_detail, status, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'deferred', ?, ?)`
      )
      .run(
        entry.idempotencyKey,
        entry.aggregateType,
        entry.aggregateId,
        entry.eventType,
        entry.correlationId,
        entry.causationId ?? null,
        entry.untrusted ? 1 : 0,
        payloadJson,
        entry.reasonCode,
        reasonDetail,
        nowMs,
        nowMs
      );
    return this.getDeferred(Number(info.lastInsertRowid))!;
  }

  getDeferred(id: number): DeferredEventRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM event_deferred_backlog WHERE id = ?')
      .get(id) as DeferredRow | undefined;
    return row && toDeferredRecord(row);
  }

  listDeferred(status: DeferredStatus = 'deferred', limit = 100): DeferredEventRecord[] {
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 1000);
    const rows = this.db
      .prepare('SELECT * FROM event_deferred_backlog WHERE status = ? ORDER BY id ASC LIMIT ?')
      .all(status, bounded) as DeferredRow[];
    return rows.map(toDeferredRecord);
  }

  markDeferredStatus(id: number, status: DeferredStatus): boolean {
    const res = this.db
      .prepare('UPDATE event_deferred_backlog SET status = ?, updated_at_ms = ? WHERE id = ?')
      .run(status, this.now(), id);
    return res.changes > 0;
  }

  deferredCount(status: DeferredStatus = 'deferred'): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM event_deferred_backlog WHERE status = ?')
      .get(status) as { n: number };
    return row.n;
  }

  // ---- Snapshots & Projection Checkpoints ----

  saveSnapshot(
    snapshot: Omit<SnapshotRecord, 'createdAtMs'> & { createdAtMs?: number }
  ): SnapshotRecord {
    const createdAtMs = snapshot.createdAtMs ?? this.now();
    this.db
      .prepare(
        `INSERT INTO event_snapshots (aggregate_type, aggregate_id, last_seq, version, state_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(aggregate_type, aggregate_id, version) DO UPDATE SET
           last_seq = excluded.last_seq,
           state_json = excluded.state_json,
           created_at_ms = excluded.created_at_ms`
      )
      .run(
        snapshot.aggregateType,
        snapshot.aggregateId,
        snapshot.lastSeq,
        snapshot.version,
        snapshot.stateJson,
        createdAtMs
      );
    return { ...snapshot, createdAtMs };
  }

  getLatestSnapshot(
    aggregateType: SentinelAggregateType,
    aggregateId: string
  ): SnapshotRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT aggregate_type, aggregate_id, last_seq, version, state_json, created_at_ms
         FROM event_snapshots
         WHERE aggregate_type = ? AND aggregate_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .get(aggregateType, aggregateId) as SnapshotRow | undefined;
    return row && toSnapshotRecord(row);
  }

  getCheckpoint(projectionName: string): number {
    const row = this.db
      .prepare('SELECT last_seq FROM projection_checkpoints WHERE projection_name = ?')
      .get(projectionName) as { last_seq: number } | undefined;
    return row?.last_seq ?? 0;
  }

  setCheckpoint(projectionName: string, lastSeq: number, nowMs: number = this.now()): void {
    this.db
      .prepare(
        `INSERT INTO projection_checkpoints (projection_name, last_seq, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(projection_name) DO UPDATE SET
           last_seq = excluded.last_seq,
           updated_at_ms = excluded.updated_at_ms`
      )
      .run(projectionName, lastSeq, nowMs);
  }
}

/** Opens the configured event store (`PIPELINE_EVENTS_DB`, default `db/events.db`). `off` disables it. */
export function eventStoreFromEnv(env: NodeJS.ProcessEnv = process.env): EventStore | undefined {
  const setting = env.PIPELINE_EVENTS_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  return new EventStore(setting || `${DB_DIR}/events.db`);
}
