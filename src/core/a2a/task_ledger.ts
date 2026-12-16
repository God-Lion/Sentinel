/**
 * What the assistant has handed to other profiles and what became of it, kept in SQLite so it survives a restart: the task as it was
 * sent, where it stands, the reply when there is one, and whether the owner has been told.
 *
 *   queued       recorded, not started
 *   running      a profile is working on it
 *   waiting      the profile is parked at an approval gate or needs facts from the owner; the profile itself keeps that run
 *   succeeded    a result came back
 *   failed       an error came back
 *   interrupted  the process stopped while it was queued or running, and it could not safely be run again
 *   cancelled    the owner stopped it
 *
 * It also keeps one small archive per profile (`profile_state`): what the lifecycle manager saved when it released an idle profile,
 * so the next use starts from it. `:memory:` keeps everything in the process (tests, `PIPELINE_A2A_TASKS_DB=off`).
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { A2AMessageSchema, type A2AMessage, type A2ATaskMessage } from './types.js';

export type TaskState = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled';

export interface TaskRecord {
  task_id: string;
  trace_id: string;
  recipient: string;
  state: TaskState;
  task: A2ATaskMessage;
  reply?: A2AMessage;
  /** Runs started for it: a task recovered after a restart counts a second one. */
  attempts: number;
  created_at: number;
  updated_at: number;
  /** Whether the owner was told how it ended (only for tasks that left the foreground). */
  notified: boolean;
  /** True once the task left the foreground: the answer is not being waited for, so the owner is told when it is ready. */
  background: boolean;
}

/** What the lifecycle manager keeps of a released profile. */
export interface ProfileArchive {
  tasks_completed: number;
  tasks_failed: number;
  last_used_at: number;
  last_outcome?: string;
}

interface Row {
  task_id: string;
  trace_id: string;
  recipient: string;
  state: TaskState;
  task: string;
  reply: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
  notified: number;
  background: number;
}

const MAX_JSON_CHARS = 512_000;

const toRecord = (row: Row): TaskRecord => ({
  task_id: row.task_id,
  trace_id: row.trace_id,
  recipient: row.recipient,
  state: row.state,
  task: JSON.parse(row.task) as A2ATaskMessage,
  ...(row.reply && { reply: JSON.parse(row.reply) as A2AMessage }),
  attempts: row.attempts,
  created_at: row.created_at,
  updated_at: row.updated_at,
  notified: row.notified === 1,
  background: row.background === 1,
});

const stateOf = (reply: A2AMessage): TaskState =>
  reply.kind === 'result' ? 'succeeded' : reply.kind === 'clarification' ? 'waiting' : reply.kind === 'error' && reply.payload.code === 'cancelled' ? 'cancelled' : 'failed';

export class TaskLedger {
  private conn: Database.Database | null = null;
  private readonly listeners = new Set<(task: TaskRecord) => void>();

  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly clock: () => number = Date.now,
  ) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS a2a_tasks (
          task_id TEXT PRIMARY KEY,
          trace_id TEXT NOT NULL,
          recipient TEXT NOT NULL,
          state TEXT NOT NULL,
          task TEXT NOT NULL,
          reply TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          notified INTEGER NOT NULL DEFAULT 0,
          background INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS a2a_tasks_by_state ON a2a_tasks (state, updated_at);
        CREATE INDEX IF NOT EXISTS a2a_tasks_by_trace ON a2a_tasks (trace_id, created_at);
        CREATE TABLE IF NOT EXISTS a2a_profile_state (
          profile TEXT PRIMARY KEY,
          state TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /** Called with the task after it was created or its state changed. Returns the function that stops listening. */
  onChange(listener: (task: TaskRecord) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private changed(taskId: string): void {
    if (this.listeners.size === 0) return;
    const task = this.get(taskId);
    if (!task) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(task);
      } catch {
        // the ledger is a record of the work, not a condition of it
      }
    }
  }

  // ---- tasks ----

  /** Records a task as queued. A task id already recorded is left as it is (a retry of the same task, or a recovery). */
  create(task: A2ATaskMessage, background = false): TaskRecord {
    const now = this.clock();
    this.db
      .prepare('INSERT OR IGNORE INTO a2a_tasks (task_id, trace_id, recipient, state, task, attempts, created_at, updated_at, background) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)')
      .run(task.task_id, task.trace_id, task.recipient, 'queued', JSON.stringify(task), now, now, background ? 1 : 0);
    this.changed(task.task_id);
    return this.get(task.task_id) as TaskRecord;
  }

  get(taskId: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM a2a_tasks WHERE task_id = ?').get(taskId) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  markRunning(taskId: string): void {
    this.db.prepare("UPDATE a2a_tasks SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE task_id = ?").run(this.clock(), taskId);
    this.changed(taskId);
  }

  /** Stores the reply and moves the task to the state it implies. An oversized reply is cut to its summary rather than refused. */
  complete(taskId: string, reply: A2AMessage): TaskState {
    let json = JSON.stringify(reply);
    if (json.length > MAX_JSON_CHARS) {
      const summary = reply.kind === 'result' ? (reply.payload.summary ?? '') : '';
      json = JSON.stringify({ ...reply, payload: reply.kind === 'result' ? { output: { truncated: true, summary }, summary } : reply.payload });
    }
    const state = stateOf(reply);
    this.db.prepare('UPDATE a2a_tasks SET state = ?, reply = ?, updated_at = ? WHERE task_id = ?').run(state, json, this.clock(), taskId);
    this.changed(taskId);
    return state;
  }

  setState(taskId: string, state: TaskState): void {
    this.db.prepare('UPDATE a2a_tasks SET state = ?, updated_at = ? WHERE task_id = ?').run(state, this.clock(), taskId);
    this.changed(taskId);
  }

  /** The task left the foreground: its answer is no longer being waited for. */
  markBackground(taskId: string): void {
    this.db.prepare('UPDATE a2a_tasks SET background = 1 WHERE task_id = ?').run(taskId);
  }

  markNotified(taskId: string): void {
    this.db.prepare('UPDATE a2a_tasks SET notified = 1 WHERE task_id = ?').run(taskId);
  }

  /** Tasks that were queued or running: what a restart finds half done. */
  open(): TaskRecord[] {
    return (this.db.prepare("SELECT * FROM a2a_tasks WHERE state IN ('queued', 'running') ORDER BY created_at").all() as Row[]).map(toRecord);
  }

  /** Tasks parked at a profile's approval gate or waiting for facts from the owner. */
  waiting(): TaskRecord[] {
    return (this.db.prepare("SELECT * FROM a2a_tasks WHERE state = 'waiting' ORDER BY created_at").all() as Row[]).map(toRecord);
  }

  /** Background tasks that ended (or were interrupted) without the owner being told. */
  unnotified(): TaskRecord[] {
    return (this.db.prepare("SELECT * FROM a2a_tasks WHERE background = 1 AND notified = 0 AND state IN ('succeeded', 'failed', 'waiting', 'interrupted') ORDER BY updated_at").all() as Row[]).map(toRecord);
  }

  byTrace(traceId: string): TaskRecord[] {
    return (this.db.prepare('SELECT * FROM a2a_tasks WHERE trace_id = ? ORDER BY created_at').all(traceId) as Row[]).map(toRecord);
  }

  recent(limit = 50): TaskRecord[] {
    return (this.db.prepare('SELECT * FROM a2a_tasks ORDER BY updated_at DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 500)) as Row[]).map(toRecord);
  }

  /** Forgets finished tasks last touched before `before`. Returns how many. */
  prune(before: number): number {
    return this.db.prepare("DELETE FROM a2a_tasks WHERE state IN ('succeeded', 'failed', 'interrupted', 'cancelled') AND updated_at < ?").run(before).changes;
  }

  // ---- profile archive ----

  archiveProfile(profile: string, archive: ProfileArchive): void {
    this.db
      .prepare('INSERT INTO a2a_profile_state (profile, state, updated_at) VALUES (?, ?, ?) ON CONFLICT(profile) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at')
      .run(profile, JSON.stringify(archive), this.clock());
  }

  archiveOf(profile: string): ProfileArchive | undefined {
    const row = this.db.prepare('SELECT state FROM a2a_profile_state WHERE profile = ?').get(profile) as { state: string } | undefined;
    return row ? (JSON.parse(row.state) as ProfileArchive) : undefined;
  }
}

/** A stored task must still be a valid message: a row from an older version, or a damaged one, is not run. */
export function isRunnable(record: TaskRecord): boolean {
  return A2AMessageSchema.safeParse(record.task).success;
}

/** `PIPELINE_A2A_TASKS_DB`: a file path, or `off` to keep it in the process. Default `db/a2a_tasks.db`. */
export function taskLedgerFromEnv(env: NodeJS.ProcessEnv = process.env): TaskLedger {
  const setting = env.PIPELINE_A2A_TASKS_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return new TaskLedger(':memory:');
  return new TaskLedger(setting || `${DB_DIR}/a2a_tasks.db`);
}
