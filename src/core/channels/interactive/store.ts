/**
 * SQLite persistence store for `chan:interactive` (polls, votes, and versioned canvases).
 *
 * Uses the shared `openDatabase` helper (WAL mode, pragmas, optional encryption) so
 * interactive polls and live canvases survive process restarts cleanly.
 */
import type Database from 'better-sqlite3';
import { openDatabase } from '../../utils/sqlite_file.js';
import type { CanvasBlock, CanvasDocument, PollOption, PollRecord } from './index.js';

interface PollRow {
  poll_id: string;
  question: string;
  options_json: string;
  multi_select: number;
  anonymous: number;
  status: 'open' | 'closed';
  created_at: number;
  expires_at: number | null;
  closed_at: number | null;
  channel: string | null;
  thread_id: string | null;
  created_by: string | null;
}

interface VoteRow {
  poll_id: string;
  user_id: string;
  option_ids_json: string;
}

interface CanvasRow {
  canvas_id: string;
  title: string;
  version: number;
  status: 'active' | 'archived';
  blocks_json: string;
  created_at: number;
  updated_at: number;
  channel: string | null;
  thread_id: string | null;
  created_by: string | null;
}

export class SqliteInteractiveStore {
  private readonly db: Database.Database;
  private closed = false;

  constructor(dbPath: string = ':memory:') {
    this.db = openDatabase(dbPath);
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS interactive_polls (
        poll_id TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL,
        multi_select INTEGER NOT NULL,
        anonymous INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        closed_at INTEGER,
        channel TEXT,
        thread_id TEXT,
        created_by TEXT
      );

      CREATE TABLE IF NOT EXISTS interactive_poll_votes (
        poll_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        option_ids_json TEXT NOT NULL,
        voted_at INTEGER NOT NULL,
        PRIMARY KEY (poll_id, user_id),
        FOREIGN KEY (poll_id) REFERENCES interactive_polls(poll_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS interactive_canvases (
        canvas_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        blocks_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        channel TEXT,
        thread_id TEXT,
        created_by TEXT
      );
    `);
  }

  savePoll(poll: PollRecord): void {
    this.db
      .prepare(
        `INSERT INTO interactive_polls (
          poll_id, question, options_json, multi_select, anonymous, status,
          created_at, expires_at, closed_at, channel, thread_id, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(poll_id) DO UPDATE SET
          question = excluded.question,
          options_json = excluded.options_json,
          multi_select = excluded.multi_select,
          anonymous = excluded.anonymous,
          status = excluded.status,
          expires_at = excluded.expires_at,
          closed_at = excluded.closed_at,
          channel = excluded.channel,
          thread_id = excluded.thread_id,
          created_by = excluded.created_by`
      )
      .run(
        poll.pollId,
        poll.question,
        JSON.stringify(poll.options),
        poll.multiSelect ? 1 : 0,
        poll.anonymous ? 1 : 0,
        poll.status,
        poll.createdAt,
        poll.expiresAt ?? null,
        poll.closedAt ?? null,
        poll.channel ?? null,
        poll.threadId ?? null,
        poll.createdBy ?? null
      );
  }

  saveVote(pollId: string, userId: string, optionIds: readonly string[], votedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO interactive_poll_votes (poll_id, user_id, option_ids_json, voted_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(poll_id, user_id) DO UPDATE SET
           option_ids_json = excluded.option_ids_json,
           voted_at = excluded.voted_at`
      )
      .run(pollId, userId, JSON.stringify(optionIds), votedAt);
  }

  updatePollStatus(pollId: string, status: 'open' | 'closed', closedAt?: number): void {
    this.db
      .prepare(`UPDATE interactive_polls SET status = ?, closed_at = ? WHERE poll_id = ?`)
      .run(status, closedAt ?? null, pollId);
  }

  deletePoll(pollId: string): void {
    this.db.prepare(`DELETE FROM interactive_polls WHERE poll_id = ?`).run(pollId);
  }

  loadAllPolls(): PollRecord[] {
    const pollRows = this.db
      .prepare(`SELECT * FROM interactive_polls ORDER BY created_at ASC`)
      .all() as PollRow[];
    const voteRows = this.db
      .prepare(`SELECT poll_id, user_id, option_ids_json FROM interactive_poll_votes`)
      .all() as VoteRow[];

    const votesByPoll = new Map<string, Map<string, Set<string>>>();
    for (const v of voteRows) {
      let map = votesByPoll.get(v.poll_id);
      if (!map) {
        map = new Map();
        votesByPoll.set(v.poll_id, map);
      }
      const ids = JSON.parse(v.option_ids_json) as string[];
      map.set(v.user_id, new Set(ids));
    }

    return pollRows.map((row) => ({
      pollId: row.poll_id,
      question: row.question,
      options: JSON.parse(row.options_json) as PollOption[],
      multiSelect: row.multi_select === 1,
      anonymous: row.anonymous === 1,
      status: row.status,
      createdAt: row.created_at,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      ...(row.closed_at !== null ? { closedAt: row.closed_at } : {}),
      ...(row.channel !== null ? { channel: row.channel } : {}),
      ...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
      ...(row.created_by !== null ? { createdBy: row.created_by } : {}),
      votes: votesByPoll.get(row.poll_id) ?? new Map(),
    }));
  }

  saveCanvas(doc: CanvasDocument): void {
    this.db
      .prepare(
        `INSERT INTO interactive_canvases (
          canvas_id, title, version, status, blocks_json,
          created_at, updated_at, channel, thread_id, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(canvas_id) DO UPDATE SET
          title = excluded.title,
          version = excluded.version,
          status = excluded.status,
          blocks_json = excluded.blocks_json,
          updated_at = excluded.updated_at,
          channel = excluded.channel,
          thread_id = excluded.thread_id,
          created_by = excluded.created_by`
      )
      .run(
        doc.canvasId,
        doc.title,
        doc.version,
        doc.status,
        JSON.stringify(doc.blocks),
        doc.createdAt,
        doc.updatedAt,
        doc.channel ?? null,
        doc.threadId ?? null,
        doc.createdBy ?? null
      );
  }

  deleteCanvas(canvasId: string): void {
    this.db.prepare(`DELETE FROM interactive_canvases WHERE canvas_id = ?`).run(canvasId);
  }

  loadAllCanvases(): CanvasDocument[] {
    const rows = this.db
      .prepare(`SELECT * FROM interactive_canvases ORDER BY created_at ASC`)
      .all() as CanvasRow[];

    return rows.map((row) => ({
      canvasId: row.canvas_id,
      title: row.title,
      version: row.version,
      status: row.status,
      blocks: JSON.parse(row.blocks_json) as CanvasBlock[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.channel !== null ? { channel: row.channel } : {}),
      ...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
      ...(row.created_by !== null ? { createdBy: row.created_by } : {}),
    }));
  }

  clearAll(): void {
    this.db.exec(`DELETE FROM interactive_poll_votes; DELETE FROM interactive_polls; DELETE FROM interactive_canvases;`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
