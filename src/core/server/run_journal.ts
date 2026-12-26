/**
 * Server-side record of what each initiative run has streamed so far.
 *
 * A run is owned by the server, not by the HTTP response that started it. The response is only one
 * subscriber of the journal: when it drops (page reload, dev-server restart, proxy hiccup) the run keeps
 * going, and any client can re-attach with `subscribe(res, lastSeq)` to get what it missed and then the
 * live tail, ending with the same `result` or `error` event the original stream would have carried.
 *
 * Hardened with `(runId, leaseEpoch)` fencing and optional durable `ReplayEventLedger` backing so
 * stale workers cannot corrupt a superseded run and re-attachments survive server respawns.
 */
import { randomUUID } from 'node:crypto';
import type * as http from 'node:http';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { announceRunEvent } from '../presence/announce.js';
import { StaleEpochError } from '../utils/lease.js';
import { isProtectedLedgerEvent, type LedgerRunStatus, type ReplayEventLedger } from './event_ledger.js';

export type RunStatus = LedgerRunStatus;

export interface JournalEntry {
  seq: number;
  event: string;
  /** When the event happened (epoch ms), so a client that replays the run can restore real start times and durations. */
  at: number;
  /** Monotonic fencing epoch that produced this event. */
  leaseEpoch: number;
  /** Sanitized JSON, serialized once so replays cost nothing. */
  payload: string;
}

const HEARTBEAT_MS = 15_000;

export interface OpenRunOptions {
  runId?: string;
  leaseEpoch?: number;
  ownerKey?: string;
  tenantId?: string;
  sessionKey?: string;
}

export class RunRecord {
  status: RunStatus = 'running';
  finishedAt?: number;
  fencedWrites = 0;
  private entries: JournalEntry[] = [];
  private nextSeq = 1;
  private readonly listeners = new Set<http.ServerResponse>();

  constructor(
    readonly initiativeId: string,
    private readonly maxEntries: number,
    readonly runId: string = randomUUID(),
    readonly leaseEpoch: number = 1,
    readonly ownerKey?: string,
    private readonly ledger?: ReplayEventLedger,
    private readonly getLatestEpoch?: () => number
  ) {}

  /** Throws `StaleEpochError` if `expectedEpoch` is older than this record or a newer epoch on the same initiative. */
  assertEpoch(expectedEpoch: number): void {
    const latest = Math.max(this.leaseEpoch, this.getLatestEpoch?.() ?? this.leaseEpoch);
    if (expectedEpoch < latest) {
      this.fencedWrites++;
      throw new StaleEpochError(this.initiativeId, expectedEpoch, latest);
    }
  }

  /** Records an event and forwards it to everyone attached. Ignored once the run has finished. */
  push(event: string, data: unknown, expectedEpoch?: number): boolean {
    if (expectedEpoch !== undefined) {
      this.assertEpoch(expectedEpoch);
    } else if (this.getLatestEpoch && this.leaseEpoch < this.getLatestEpoch()) {
      this.fencedWrites++;
      return false;
    }
    if (this.status !== 'running' && this.status !== 'checkpoint' && this.status !== 'suspended') return false;

    const at = Date.now();
    const payload = JSON.stringify(sanitizeLogValue(data));
    const entry: JournalEntry = { seq: this.nextSeq++, event, at, leaseEpoch: this.leaseEpoch, payload };
    this.entries.push(entry);
    announceRunEvent(this.initiativeId, event, data);

    // Deterministic retention: never evict protected (terminal/error/checkpoint) events when trimming.
    if (this.entries.length > this.maxEntries) {
      const idx = this.entries.findIndex((e) => !isProtectedLedgerEvent(e.event));
      if (idx !== -1) this.entries.splice(idx, 1);
    }

    if (this.ledger) {
      try {
        this.ledger.appendEvent({
          runId: this.runId,
          seq: entry.seq,
          event: entry.event,
          payload: entry.payload,
          at: entry.at,
          leaseEpoch: this.leaseEpoch,
        });
      } catch (err) {
        if (err instanceof StaleEpochError) {
          this.fencedWrites++;
          throw err;
        }
      }
    }

    for (const res of this.listeners) write(res, entry);
    return true;
  }

  /** Explicit fenced push helper that always validates `(runId, leaseEpoch)`. */
  pushFenced(event: string, data: unknown, expectedEpoch: number): boolean {
    return this.push(event, data, expectedEpoch);
  }

  /** Records a non-terminal lifecycle checkpoint (`checkpoint` or `suspended`). */
  transition(status: 'checkpoint' | 'suspended', data?: unknown, expectedEpoch?: number): void {
    if (expectedEpoch !== undefined) this.assertEpoch(expectedEpoch);
    this.push(status, data ?? { status }, expectedEpoch);
    this.status = status;
    this.ledger?.transitionStatus(this.runId, status, this.leaseEpoch);
  }

  /** Records a terminal event (`result`, `error`, `blocked_by_env`, or `rolled_back`), then closes every attached stream. */
  finish(event: 'result' | 'error' | 'blocked_by_env' | 'rolled_back', data: unknown, expectedEpoch?: number): void {
    if (expectedEpoch !== undefined) this.assertEpoch(expectedEpoch);
    this.push(event, data, expectedEpoch);
    this.status = event === 'result' ? 'done' : event;
    this.finishedAt = Date.now();
    this.ledger?.transitionStatus(this.runId, this.status, this.leaseEpoch);
    for (const res of this.listeners) res.end();
    this.listeners.clear();
  }

  /**
   * Streams everything after `after` (0 for the whole run), then follows the run live until it finishes.
   * The response must not have been started yet.
   */
  subscribe(res: http.ServerResponse, after = 0): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    for (const entry of this.entries) if (entry.seq > after) write(res, entry, true);
    if (this.status !== 'running' && this.status !== 'checkpoint' && this.status !== 'suspended') {
      return void res.end();
    }

    this.listeners.add(res);
    // Comment frames keep idle proxies from closing the connection during a long model call.
    const cleanup = () => {
      clearInterval(heartbeat);
      this.listeners.delete(res);
    };
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
    res.once('close', cleanup);
    res.once('finish', cleanup);
    res.once('error', cleanup);
  }

  /** Snapshot of retained entries (for inspection/tests). */
  snapshot(after = 0): JournalEntry[] {
    return this.entries.filter((e) => e.seq > after);
  }

  /** Number of clients currently attached. */
  get attached(): number {
    return this.listeners.size;
  }
}

/**
 * `at` and `replay` are extra SSE fields (a standard parser ignores them): when the event happened, and whether it is
 * history being replayed to a late subscriber rather than something that is happening now.
 */
const write = (res: http.ServerResponse, entry: JournalEntry, replay = false) => {
  res.write(
    `id: ${entry.seq}\nevent: ${entry.event}\nat: ${entry.at}\nepoch: ${entry.leaseEpoch}\n${replay ? 'replay: 1\n' : ''}data: ${entry.payload}\n\n`
  );
};

export interface JournalOptions {
  /** How long a finished run stays available for re-attaching. */
  retainMs?: number;
  /** Most events kept per run. */
  maxEntries?: number;
  /** Most runs kept at once; the oldest finished ones go first. */
  maxRuns?: number;
  /** Optional durable SQLite replay ledger for cross-restart event replay and lease fencing. */
  ledger?: ReplayEventLedger;
}

export class RunJournal {
  private readonly runs = new Map<string, RunRecord>();
  private readonly latestEpochs = new Map<string, number>();
  private readonly retainMs: number;
  private readonly maxEntries: number;
  private readonly maxRuns: number;
  readonly ledger?: ReplayEventLedger;

  constructor(options: JournalOptions = {}) {
    this.retainMs = options.retainMs ?? 30 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 5000;
    this.maxRuns = options.maxRuns ?? 50;
    this.ledger = options.ledger;
  }

  /** Current highest fencing epoch known for `initiativeId`. */
  currentEpoch(initiativeId: string): number {
    const mem = this.latestEpochs.get(initiativeId) ?? 0;
    const durable = this.ledger?.latestEpoch(initiativeId) ?? 0;
    return Math.max(mem, durable);
  }

  /** True when `epoch` has been superseded by a newer run on `initiativeId`. */
  isStaleEpoch(initiativeId: string, epoch: number): boolean {
    return epoch < this.currentEpoch(initiativeId);
  }

  /** Starts recording a new fenced run of `initiativeId`, replacing any earlier record of it. */
  open(initiativeId: string, options: OpenRunOptions = {}): RunRecord {
    this.prune();
    const prevEpoch = this.currentEpoch(initiativeId);
    const leaseEpoch = options.leaseEpoch ?? prevEpoch + 1;
    if (leaseEpoch < prevEpoch) {
      throw new StaleEpochError(initiativeId, leaseEpoch, prevEpoch);
    }
    const runId = options.runId ?? randomUUID();
    this.latestEpochs.set(initiativeId, leaseEpoch);

    if (this.ledger) {
      this.ledger.openRun({
        runId,
        initiativeId,
        tenantId: options.tenantId,
        sessionKey: options.sessionKey,
        leaseEpoch,
        ownerKey: options.ownerKey,
      });
    }

    const record = new RunRecord(
      initiativeId,
      this.maxEntries,
      runId,
      leaseEpoch,
      options.ownerKey,
      this.ledger,
      () => this.currentEpoch(initiativeId)
    );
    this.runs.delete(initiativeId);
    this.runs.set(initiativeId, record);
    return record;
  }

  /**
   * Returns the in-memory `RunRecord`, or hydrates a replayable `RunRecord` from the durable
   * `ReplayEventLedger` if the server restarted after the run was persisted.
   */
  get(initiativeId: string): RunRecord | undefined {
    this.prune();
    const existing = this.runs.get(initiativeId);
    if (existing) return existing;
    if (!this.ledger) return undefined;

    const stored = this.ledger.latestRunForInitiative(initiativeId);
    if (!stored) return undefined;

    const hydrated = new RunRecord(
      stored.initiativeId,
      this.maxEntries,
      stored.runId,
      stored.leaseEpoch,
      stored.ownerKey,
      this.ledger,
      () => this.currentEpoch(initiativeId)
    );
    const events = this.ledger.replay(stored.runId, 0);
    // Populate hydrated entries without re-persisting to the ledger
    for (const ev of events) {
      (hydrated as any).entries.push({
        seq: ev.seq,
        event: ev.event,
        at: ev.at,
        leaseEpoch: ev.leaseEpoch,
        payload: ev.payload,
      });
      (hydrated as any).nextSeq = Math.max((hydrated as any).nextSeq, ev.seq + 1);
    }
    hydrated.status = stored.status;
    hydrated.finishedAt = stored.finishedAt;
    this.latestEpochs.set(initiativeId, Math.max(this.currentEpoch(initiativeId), stored.leaseEpoch));
    this.runs.set(initiativeId, hydrated);
    return hydrated;
  }

  private prune(): void {
    const cutoff = Date.now() - this.retainMs;
    for (const [id, run] of this.runs) {
      if (run.finishedAt !== undefined && run.finishedAt < cutoff) this.runs.delete(id);
    }
    // Insertion order is oldest first; never evict a run that is still going.
    for (const [id, run] of this.runs) {
      if (this.runs.size <= this.maxRuns) break;
      if (run.status !== 'running') this.runs.delete(id);
    }
    const maxEpochs = Math.max(this.maxRuns * 4, 200);
    if (this.latestEpochs.size > maxEpochs) {
      for (const id of this.latestEpochs.keys()) {
        if (this.latestEpochs.size <= maxEpochs) break;
        if (!this.runs.has(id)) this.latestEpochs.delete(id);
      }
    }
  }
}
