/**
 * Slim Durable ACP (Agent Control Protocol) Hash-Chained Event Replay Ledger.
 *
 * Every turn, tool call, approval decision, and state delta receives a monotonic
 * sequence ID (`seq`) and a SHA-256 chain hash (`eventHash = SHA256(prevHash | ...)`).
 * Provides deterministic replay, crash recovery, tamper detection, and time-travel
 * state reconstruction in ~150 lines.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';

export type AcpEventKind =
  | 'turn.started'
  | 'turn.completed'
  | 'tool.called'
  | 'tool.result'
  | 'approval.requested'
  | 'approval.decided'
  | 'state.delta'
  | 'error';

export interface AcpLedgerEntry {
  runId: string;
  seq: number;
  kind: AcpEventKind;
  actor: string;
  timestamp: number;
  payload: Record<string, unknown>;
  prevHash: string;
  eventHash: string;
}

export interface AcpChainVerification {
  ok: boolean;
  checkedCount: number;
  brokenAtSeq?: number;
  reason?: string;
}

const GENESIS_HASH = '0'.repeat(64);

function computeEventHash(
  prevHash: string,
  runId: string,
  seq: number,
  kind: AcpEventKind,
  actor: string,
  timestamp: number,
  payloadJson: string
): string {
  return createHash('sha256')
    .update(`${prevHash}|${runId}|${seq}|${kind}|${actor}|${timestamp}|${payloadJson}`)
    .digest('hex');
}

export class AcpReplayLedger {
  private conn: Database.Database | null = null;

  constructor(private readonly dbPath: string = ':memory:') {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS acp_events (
          run_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          actor TEXT NOT NULL,
          ts INTEGER NOT NULL,
          payload TEXT NOT NULL,
          prev_hash TEXT NOT NULL,
          event_hash TEXT NOT NULL,
          PRIMARY KEY (run_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_acp_events_run_ts ON acp_events (run_id, ts);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /** Appends an event atomically with monotonic `seq` and SHA-256 `prevHash` chaining. */
  append(input: {
    runId: string;
    kind: AcpEventKind;
    actor: string;
    payload: Record<string, unknown>;
    timestamp?: number;
  }): AcpLedgerEntry {
    const ts = input.timestamp ?? Date.now();
    const payloadJson = JSON.stringify(input.payload ?? {});

    const tx = this.db.transaction((): AcpLedgerEntry => {
      const last = this.db
        .prepare('SELECT seq, event_hash FROM acp_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1')
        .get(input.runId) as { seq: number; event_hash: string } | undefined;

      const seq = (last?.seq ?? 0) + 1;
      const prevHash = last?.event_hash ?? GENESIS_HASH;
      const eventHash = computeEventHash(prevHash, input.runId, seq, input.kind, input.actor, ts, payloadJson);

      this.db
        .prepare(
          `INSERT INTO acp_events (run_id, seq, kind, actor, ts, payload, prev_hash, event_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(input.runId, seq, input.kind, input.actor, ts, payloadJson, prevHash, eventHash);

      return {
        runId: input.runId,
        seq,
        kind: input.kind,
        actor: input.actor,
        timestamp: ts,
        payload: input.payload ?? {},
        prevHash,
        eventHash,
      };
    });

    return tx();
  }

  /** Replays events for a run in sequence order with explicit `afterSeq` and `limit` bounds. */
  replay(runId: string, options: { afterSeq?: number; upToSeq?: number; limit?: number } = {}): AcpLedgerEntry[] {
    const afterSeq = options.afterSeq ?? 0;
    const upToSeq = options.upToSeq ?? Number.MAX_SAFE_INTEGER;
    const limit = Math.max(1, Math.min(options.limit ?? 500, 5000));

    const rows = this.db
      .prepare(
        `SELECT run_id, seq, kind, actor, ts, payload, prev_hash, event_hash
         FROM acp_events
         WHERE run_id = ? AND seq > ? AND seq <= ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .all(runId, afterSeq, upToSeq, limit) as Array<{
      run_id: string;
      seq: number;
      kind: AcpEventKind;
      actor: string;
      ts: number;
      payload: string;
      prev_hash: string;
      event_hash: string;
    }>;

    return rows.map((r) => ({
      runId: r.run_id,
      seq: r.seq,
      kind: r.kind,
      actor: r.actor,
      timestamp: r.ts,
      payload: JSON.parse(r.payload),
      prevHash: r.prev_hash,
      eventHash: r.event_hash,
    }));
  }

  /** Verifies cryptographic hash-chain integrity across all recorded events for a run. */
  verifyChain(runId: string): AcpChainVerification {
    const rows = this.db
      .prepare(
        `SELECT seq, kind, actor, ts, payload, prev_hash, event_hash
         FROM acp_events
         WHERE run_id = ?
         ORDER BY seq ASC`
      )
      .all(runId) as Array<{
      seq: number;
      kind: AcpEventKind;
      actor: string;
      ts: number;
      payload: string;
      prev_hash: string;
      event_hash: string;
    }>;

    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 1;
    for (const r of rows) {
      if (r.seq !== expectedSeq) {
        return { ok: false, checkedCount: expectedSeq - 1, brokenAtSeq: r.seq, reason: `Sequence gap: expected ${expectedSeq}, got ${r.seq}` };
      }
      if (r.prev_hash !== expectedPrev) {
        return { ok: false, checkedCount: expectedSeq - 1, brokenAtSeq: r.seq, reason: 'prev_hash mismatch' };
      }
      const recomputed = computeEventHash(r.prev_hash, runId, r.seq, r.kind, r.actor, r.ts, r.payload);
      if (recomputed !== r.event_hash) {
        return { ok: false, checkedCount: expectedSeq - 1, brokenAtSeq: r.seq, reason: 'event_hash tampered' };
      }
      expectedPrev = r.event_hash;
      expectedSeq++;
    }
    return { ok: true, checkedCount: rows.length };
  }

  /** Reconstructs deterministic key-value state up to `upToSeq` by folding `state.delta` events. */
  timeTravelState(runId: string, upToSeq?: number): Record<string, unknown> {
    const events = this.replay(runId, { upToSeq, limit: 5000 });
    const state: Record<string, unknown> = {};
    for (const ev of events) {
      if (ev.kind === 'state.delta' && ev.payload && typeof ev.payload === 'object') {
        Object.assign(state, ev.payload);
      }
    }
    return state;
  }
}
