/**
 * Server-side record of what each initiative run has streamed so far.
 *
 * A run is owned by the server, not by the HTTP response that started it. The response is only one
 * subscriber of the journal: when it drops (page reload, dev-server restart, proxy hiccup) the run keeps
 * going, and any client can re-attach with `subscribe(res, lastSeq)` to get what it missed and then the
 * live tail, ending with the same `result` or `error` event the original stream would have carried.
 */
import type * as http from 'node:http';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { announceRunEvent } from '../presence/announce.js';

export type RunStatus = 'running' | 'done' | 'error';

interface JournalEntry {
  seq: number;
  event: string;
  /** When the event happened (epoch ms), so a client that replays the run can restore real start times and durations. */
  at: number;
  /** Sanitized JSON, serialized once so replays cost nothing. */
  payload: string;
}

const HEARTBEAT_MS = 15_000;

export class RunRecord {
  status: RunStatus = 'running';
  finishedAt?: number;
  private entries: JournalEntry[] = [];
  private nextSeq = 1;
  private readonly listeners = new Set<http.ServerResponse>();

  constructor(
    readonly initiativeId: string,
    private readonly maxEntries: number
  ) {}

  /** Records an event and forwards it to everyone attached. Ignored once the run has finished. */
  push(event: string, data: unknown): void {
    if (this.status !== 'running') return;
    const entry: JournalEntry = { seq: this.nextSeq++, event, at: Date.now(), payload: JSON.stringify(sanitizeLogValue(data)) };
    this.entries.push(entry);
    announceRunEvent(this.initiativeId, event, data);
    // A very chatty run must not grow without bound; the terminal event is pushed last, so it survives.
    if (this.entries.length > this.maxEntries) this.entries.shift();
    for (const res of this.listeners) write(res, entry);
  }

  /** Records the terminal `result` or `error` event, then closes every attached stream. */
  finish(event: 'result' | 'error', data: unknown): void {
    this.push(event, data);
    this.status = event === 'result' ? 'done' : 'error';
    this.finishedAt = Date.now();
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
    if (this.status !== 'running') return void res.end();

    this.listeners.add(res);
    // Comment frames keep idle proxies from closing the connection during a long model call.
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    heartbeat.unref();
    res.on('close', () => {
      clearInterval(heartbeat);
      this.listeners.delete(res);
    });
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
  res.write(`id: ${entry.seq}\nevent: ${entry.event}\nat: ${entry.at}\n${replay ? 'replay: 1\n' : ''}data: ${entry.payload}\n\n`);
};

export interface JournalOptions {
  /** How long a finished run stays available for re-attaching. */
  retainMs?: number;
  /** Most events kept per run. */
  maxEntries?: number;
  /** Most runs kept at once; the oldest finished ones go first. */
  maxRuns?: number;
}

export class RunJournal {
  private readonly runs = new Map<string, RunRecord>();
  private readonly retainMs: number;
  private readonly maxEntries: number;
  private readonly maxRuns: number;

  constructor(options: JournalOptions = {}) {
    this.retainMs = options.retainMs ?? 30 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 5000;
    this.maxRuns = options.maxRuns ?? 50;
  }

  /** Starts recording a new run of `initiativeId`, replacing any earlier record of it. */
  open(initiativeId: string): RunRecord {
    this.prune();
    const record = new RunRecord(initiativeId, this.maxEntries);
    this.runs.delete(initiativeId);
    this.runs.set(initiativeId, record);
    return record;
  }

  get(initiativeId: string): RunRecord | undefined {
    this.prune();
    return this.runs.get(initiativeId);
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
  }
}
