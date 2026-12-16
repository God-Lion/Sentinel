/**
 * The A2A audit log: every routing decision, handoff, clarification and failure, keyed by trace id, so "who did what and why"
 * can be answered for one owner request across every profile it touched. It is also what a later judge reads to grade routing.
 *
 * Append-only by construction: the store offers `record` and reads, never update or delete. SQLite, like the idle store;
 * `:memory:` keeps it in the process, which is what tests and `PIPELINE_A2A_AUDIT_DB=off` get.
 *
 * Logging never stops the work: `record` swallows its own failures (reporting them through `onError`), because an audit that can
 * fail a handoff would make the owner's request depend on a disk.
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';

export type AuditEventKind =
  | 'request_received' // an owner request entered the assistant
  | 'routing_decision' // which profile(s) were chosen, with the confidence and the reason
  | 'handoff' // a task was sent to a profile or agent
  | 'handoff_result' // the reply: success, failure or pending_input
  | 'clarification' // the owner was asked something on a profile's behalf, or answered
  | 'negotiation_failure' // a message was malformed, a retry was needed or a fallback was taken
  | 'guard_block' // authorization or the input screen refused something
  | 'hitl' // the workflow was paused for a human
  | 'arbitration' // two profiles disagreed and the assistant settled it, or sent it to a person
  | 'background' // a task was moved to the background, finished there, or was recovered after a restart
  | 'lifecycle' // a profile changed state (idle, busy, suspended, released)
  | 'device_action' // Seraph acted on the house, or was refused, or asked the owner first (home/actuator.ts)
  | 'error';

export interface AuditEvent {
  trace_id: string;
  kind: AuditEventKind;
  /** Who acted: the assistant, a profile id or an agent. */
  actor: string;
  task_id?: string;
  /** The other party, for a handoff. */
  target?: string;
  /** One line of why, in words. */
  reason?: string;
  /** Structured facts (confidence, candidates, retry count, status). Kept small: never put whole payloads or secrets here. */
  detail?: Record<string, unknown>;
}

export interface AuditRecord extends AuditEvent {
  seq: number;
  at: number;
}

export interface AuditQuery {
  kind?: AuditEventKind;
  actor?: string;
  target?: string;
  since?: number;
  limit?: number;
}

/** What the assistant needs of an audit log. */
export interface AuditSink {
  record(event: AuditEvent): void;
}

interface Row {
  seq: number;
  at: number;
  trace_id: string;
  task_id: string | null;
  kind: AuditEventKind;
  actor: string;
  target: string | null;
  reason: string | null;
  detail: string | null;
}

const toRecord = (row: Row): AuditRecord => ({
  seq: row.seq,
  at: row.at,
  trace_id: row.trace_id,
  kind: row.kind,
  actor: row.actor,
  ...(row.task_id && { task_id: row.task_id }),
  ...(row.target && { target: row.target }),
  ...(row.reason && { reason: row.reason }),
  ...(row.detail && { detail: JSON.parse(row.detail) as Record<string, unknown> }),
});

/** `detail` is bounded so one careless caller cannot fill the disk with a pasted document. */
const MAX_DETAIL_CHARS = 4000;
const MAX_REASON_CHARS = 500;

export class A2AAuditLog implements AuditSink {
  private conn: Database.Database | null = null;

  /** The file is opened on first use, so importing this module creates nothing. */
  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly clock: () => number = Date.now,
    private readonly onError: (err: unknown) => void = () => {},
  ) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS a2a_audit (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          trace_id TEXT NOT NULL,
          task_id TEXT,
          kind TEXT NOT NULL,
          actor TEXT NOT NULL,
          target TEXT,
          reason TEXT,
          detail TEXT
        );
        CREATE INDEX IF NOT EXISTS a2a_audit_by_trace ON a2a_audit (trace_id, seq);
        CREATE INDEX IF NOT EXISTS a2a_audit_by_time ON a2a_audit (at);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  record(event: AuditEvent): void {
    try {
      let detail = event.detail ? JSON.stringify(event.detail) : null;
      if (detail && detail.length > MAX_DETAIL_CHARS) detail = JSON.stringify({ truncated: true, preview: detail.slice(0, MAX_DETAIL_CHARS) });
      this.db
        .prepare('INSERT INTO a2a_audit (at, trace_id, task_id, kind, actor, target, reason, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(this.clock(), event.trace_id, event.task_id ?? null, event.kind, event.actor, event.target ?? null, event.reason?.slice(0, MAX_REASON_CHARS) ?? null, detail);
    } catch (err) {
      this.onError(err);
    }
  }

  /** Everything that happened under one trace, in order. */
  trace(traceId: string): AuditRecord[] {
    return (this.db.prepare('SELECT * FROM a2a_audit WHERE trace_id = ? ORDER BY seq').all(traceId) as Row[]).map(toRecord);
  }

  /** The newest records first, optionally filtered. */
  recent(query: AuditQuery = {}): AuditRecord[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (query.kind) (where.push('kind = ?'), args.push(query.kind));
    if (query.actor) (where.push('actor = ?'), args.push(query.actor));
    if (query.target) (where.push('target = ?'), args.push(query.target));
    if (query.since !== undefined) (where.push('at >= ?'), args.push(query.since));
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 1000);
    const sql = `SELECT * FROM a2a_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, limit) as Row[]).map(toRecord);
  }

  /** The trace ids with activity since `since`, newest first (for a "what has the assistant been doing" view). */
  recentTraces(since: number, limit = 50): string[] {
    const rows = this.db
      .prepare('SELECT trace_id, MAX(seq) AS last FROM a2a_audit WHERE at >= ? GROUP BY trace_id ORDER BY last DESC LIMIT ?')
      .all(since, Math.min(Math.max(limit, 1), 500)) as Array<{ trace_id: string }>;
    return rows.map((r) => r.trace_id);
  }
}

/** `PIPELINE_A2A_AUDIT_DB`: a file path, or `off` to keep it in the process. Default `db/a2a_audit.db`. */
export function a2aAuditFromEnv(env: NodeJS.ProcessEnv = process.env, onError?: (err: unknown) => void): A2AAuditLog {
  const setting = env.PIPELINE_A2A_AUDIT_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return new A2AAuditLog(':memory:', Date.now, onError);
  return new A2AAuditLog(setting || `${DB_DIR}/a2a_audit.db`, Date.now, onError);
}
