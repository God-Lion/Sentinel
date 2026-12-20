/**
 * The web chat's conversations, kept in SQLite so they survive a refresh, a new browser and a restart: the list the sidebar shows
 * (title, pinned, archived) and every message in it, including the answer that is still being written.
 *
 * A turn is two rows: the person's message (`complete`) and the assistant's (`pending` from the moment the question is accepted, then
 * `complete` or `error`). A restart finds `pending` rows that no process is writing any more and marks them `interrupted`.
 *
 * Messages form a tree: a message's `parentId` is the one it answers or follows, and a conversation points at its active `leaf`. The
 * messages shown (and the model's context) are the path from the root to that leaf. Editing a question or regenerating an answer adds a
 * sibling next to the original; the original stays and can be switched back to (`update(id, { activeMessageId })`).
 *
 * Chats from other channels (Telegram, Slack) are kept the same way, one conversation per channel thread (`ensureExternal`).
 *
 * `userId` partitions the owner's chats from any other sender id a client names; it is not a login (the server's own API
 * authentication is what lets a caller in). `:memory:` keeps everything in the process (tests, `PIPELINE_CHAT_DB=off`).
 */
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import {
  PAYLOAD_BOUNDS,
  PayloadBoundsError,
  assertPayloadWithinBounds,
  assertReferenceArtifactBounds,
  type WriteProvenance,
} from '../security/provenance.js';

export type ChatRole = 'user' | 'assistant';
/** `pending`: the answer is being written; `interrupted`: the process stopped before it finished. */
export type ChatMessageStatus = 'complete' | 'pending' | 'error' | 'interrupted';

export const DEFAULT_TITLE = 'New chat';
export const DEFAULT_USER = 'web-user';

const MAX_CONTENT_CHARS = 100_000;
const MAX_TITLE_CHARS = 120;
const AUTO_TITLE_CHARS = 60;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** A request the store or a turn refuses; `status` is the HTTP status it maps to. */
export class ChatError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
    this.name = 'ChatError';
  }
}

export interface Conversation {
  id: string;
  userId: string;
  title: string;
  /** Whether a person named it (an automatic title is the start of the first question). */
  titleEdited: boolean;
  pinned: boolean;
  archived: boolean;
  /** Where the chat happens: `web` (this app) or the channel it came from (`telegram`, `slack`, ...), which the web page can read but not answer. */
  channel: string;
  /** The last message of the branch being shown. */
  leafId?: string;
  /** Monotonic incarnation revision, incremented on reset/clear to fence out stale commits across restarts. */
  lifecycleRevision: number;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** The start of the last message, for the list. */
  preview?: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  /** Position in the conversation: grows with every message and is never reused. */
  seq: number;
  role: ChatRole;
  content: string;
  markdown?: string;
  /** An approval card the assistant attached to its answer. */
  card?: unknown;
  /** Which model answered. */
  model?: string;
  status: ChatMessageStatus;
  /** The message this one answers or follows; none for the first of a branch. */
  parentId?: string;
  /** Who wrote it, on channels with several people. */
  author?: string;
  /** Present when other versions of this message exist (an edited question, a regenerated answer). */
  branch?: { index: number; count: number; prevId?: string; nextId?: string };
  /** Mnemory artifacts attached as context on a user message (the model sees them; regenerating the answer reuses the same ones). */
  referenceArtifactIds?: string[];
  /** Origin and verification metadata for this state write. */
  provenance?: WriteProvenance;
  createdAt: number;
  updatedAt: number;
}

export interface MessagePage {
  messages: ChatMessage[];
  /** Whether there are older messages than the first one returned. */
  hasMore: boolean;
}

interface ConversationRow {
  id: string;
  user_id: string;
  title: string;
  title_edited: number;
  pinned: number;
  archived: number;
  leaf_id: string | null;
  channel: string;
  lifecycle_revision?: number;
  created_at: number;
  updated_at: number;
  cleared_seq: number;
  message_count?: number;
  preview?: string | null;
}

interface MessageRow {
  seq: number;
  id: string;
  conversation_id: string;
  role: ChatRole;
  content: string;
  markdown: string | null;
  card: string | null;
  model: string | null;
  status: ChatMessageStatus;
  parent_id: string | null;
  author: string | null;
  reference_ids: string | null;
  provenance: string | null;
  created_at: number;
  updated_at: number;
}

const toConversation = (row: ConversationRow): Conversation => ({
  id: row.id,
  userId: row.user_id,
  title: row.title,
  titleEdited: row.title_edited === 1,
  pinned: row.pinned === 1,
  archived: row.archived === 1,
  channel: row.channel,
  ...(row.leaf_id && { leafId: row.leaf_id }),
  lifecycleRevision: typeof row.lifecycle_revision === 'number' && row.lifecycle_revision > 0 ? row.lifecycle_revision : 1,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  messageCount: row.message_count ?? 0,
  ...(row.preview && { preview: row.preview }),
});

const toMessage = (row: MessageRow): ChatMessage => {
  let card: unknown;
  if (row.card) {
    try {
      card = JSON.parse(row.card);
    } catch {
      // A card that cannot be read is dropped; the text still stands
    }
  }
  let referenceArtifactIds: string[] | undefined;
  if (row.reference_ids) {
    try {
      referenceArtifactIds = JSON.parse(row.reference_ids);
    } catch {
      // Unreadable reference ids are dropped; the message still stands
    }
  }
  let provenance: WriteProvenance | undefined;
  if (row.provenance) {
    try {
      provenance = JSON.parse(row.provenance) as WriteProvenance;
    } catch {
      // Unreadable provenance is dropped; the message still stands
    }
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: row.seq,
    role: row.role,
    content: row.content,
    ...(row.markdown && { markdown: row.markdown }),
    ...(card !== undefined && { card }),
    ...(row.model && { model: row.model }),
    status: row.status,
    ...(row.parent_id && { parentId: row.parent_id }),
    ...(row.author && { author: row.author }),
    ...(referenceArtifactIds?.length && { referenceArtifactIds }),
    ...(provenance && { provenance }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const WAKE_WORD = /^\s*(?:(?:uh+|um+|so|well|hi|hello|hey)[,!.\s]+)*(?:seraph|sarah|siraf|s\.e\.r\.a\.p\.h\.?|sir)\s*[?!.]*\s*$/i;

/** The start of a question as a title: one line, no command prefix noise, cut on a word. */
export function titleFrom(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (!oneLine || WAKE_WORD.test(oneLine)) return DEFAULT_TITLE;
  if (oneLine.length <= AUTO_TITLE_CHARS) return oneLine;
  const cut = oneLine.slice(0, AUTO_TITLE_CHARS);
  const space = cut.lastIndexOf(' ');
  return `${(space > 20 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const cleanTitle = (title: string): string => title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
const clip = (text: string): string => (text.length > MAX_CONTENT_CHARS ? `${text.slice(0, MAX_CONTENT_CHARS)}\n…[cut]` : text);
const likePattern = (q: string): string => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export interface ListOptions {
  userId?: string;
  /** Matches the title or any message. */
  q?: string;
  /** Archived chats instead of the live ones. */
  archived?: boolean;
  limit?: number;
  offset?: number;
}

export class ChatStore {
  private conn: Database.Database | null = null;
  private readonly turnEpochs = new Map<string, number>();

  /** Returns the current monotonic turn epoch for `conversationId` (0 if never bumped). */
  currentEpoch(conversationId: string): number {
    return this.turnEpochs.get(conversationId) ?? 0;
  }

  /** Increments and returns the turn epoch for `conversationId`, fencing out stale late-settling turns. */
  bumpEpoch(conversationId: string): number {
    const next = (this.turnEpochs.get(conversationId) ?? 0) + 1;
    this.turnEpochs.set(conversationId, next);
    return next;
  }

  constructor(
    private readonly dbPath: string = ':memory:',
    private readonly clock: () => number = Date.now,
  ) {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS chat_conversations (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          title TEXT NOT NULL,
          title_edited INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          cleared_seq INTEGER NOT NULL DEFAULT 0,
          leaf_id TEXT,
          channel TEXT NOT NULL DEFAULT 'web',
          external_id TEXT,
          lifecycle_revision INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS chat_messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          conversation_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          markdown TEXT,
          card TEXT,
          model TEXT,
          status TEXT NOT NULL DEFAULT 'complete',
          parent_id TEXT,
          author TEXT,
          reference_ids TEXT,
          provenance TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_intake_drafts (
          draft_key TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      this.migrate(this.conn);
      this.conn.exec(`
        CREATE INDEX IF NOT EXISTS chat_conversations_by_user ON chat_conversations (user_id, archived, updated_at);
        CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_external ON chat_conversations (channel, external_id) WHERE external_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS chat_messages_by_conversation ON chat_messages (conversation_id, seq);
        CREATE INDEX IF NOT EXISTS chat_messages_by_parent ON chat_messages (conversation_id, parent_id);
      `);
    }
    return this.conn;
  }

  /** Adds what a file written before messages formed a tree lacks: every message follows the one before it, and the last one is the leaf. */
  private migrate(db: Database.Database): void {
    const has = (table: string, column: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
    if (!has('chat_messages', 'parent_id')) {
      db.exec('ALTER TABLE chat_messages ADD COLUMN parent_id TEXT; ALTER TABLE chat_messages ADD COLUMN author TEXT;');
      db.exec(`UPDATE chat_messages SET parent_id = (SELECT p.id FROM chat_messages p WHERE p.conversation_id = chat_messages.conversation_id AND p.seq < chat_messages.seq ORDER BY p.seq DESC LIMIT 1)`);
    }
    if (!has('chat_conversations', 'leaf_id')) {
      db.exec("ALTER TABLE chat_conversations ADD COLUMN leaf_id TEXT; ALTER TABLE chat_conversations ADD COLUMN channel TEXT NOT NULL DEFAULT 'web'; ALTER TABLE chat_conversations ADD COLUMN external_id TEXT;");
      db.exec('UPDATE chat_conversations SET leaf_id = (SELECT m.id FROM chat_messages m WHERE m.conversation_id = chat_conversations.id ORDER BY m.seq DESC LIMIT 1)');
    }
    if (!has('chat_messages', 'reference_ids')) db.exec('ALTER TABLE chat_messages ADD COLUMN reference_ids TEXT;');
    if (!has('chat_messages', 'provenance')) db.exec('ALTER TABLE chat_messages ADD COLUMN provenance TEXT;');
    if (!has('chat_conversations', 'lifecycle_revision')) {
      db.exec('ALTER TABLE chat_conversations ADD COLUMN lifecycle_revision INTEGER NOT NULL DEFAULT 1;');
    }
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  // ---- conversations ----

  /** A client-chosen id is kept when it is well formed (the old `sessionId` of a chat); anything else gets a fresh one. */
  static validId(id: unknown): id is string {
    return typeof id === 'string' && ID_PATTERN.test(id);
  }

  create(options: { id?: string; userId?: string; title?: string } = {}): Conversation {
    const now = this.clock();
    const userId = options.userId ?? DEFAULT_USER;
    let id = ChatStore.validId(options.id) ? options.id : randomUUID();
    const existing = this.get(id);
    if (existing) {
      // The same chat asked for again is that chat; an id another user holds is not theirs to take
      if (existing.userId === userId) return existing;
      id = randomUUID();
    }
    const title = options.title ? cleanTitle(options.title) : '';
    this.db
      .prepare('INSERT INTO chat_conversations (id, user_id, title, title_edited, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, userId, title || DEFAULT_TITLE, title ? 1 : 0, now, now);
    return this.get(id) as Conversation;
  }

  /** The conversation, or undefined when there is none with that id (or it belongs to another user). */
  get(id: string, userId?: string): Conversation | undefined {
    const row = this.db.prepare(`${SELECT_CONVERSATION} WHERE c.id = ?${userId ? ' AND c.user_id = ?' : ''}`).get(...(userId ? [id, userId] : [id])) as ConversationRow | undefined;
    return row ? toConversation(row) : undefined;
  }

  /** Pinned first, then the most recently touched. */
  list(options: ListOptions = {}): Conversation[] {
    const where = ['c.user_id = @userId', 'c.archived = @archived'];
    const params: Record<string, unknown> = {
      userId: options.userId ?? DEFAULT_USER,
      archived: options.archived ? 1 : 0,
      limit: Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200),
      offset: Math.max(Math.trunc(options.offset ?? 0), 0),
    };
    const q = options.q?.trim();
    if (q) {
      params.like = likePattern(q.slice(0, 200));
      where.push("(c.title LIKE @like ESCAPE '\\' OR EXISTS (SELECT 1 FROM chat_messages s WHERE s.conversation_id = c.id AND s.content LIKE @like ESCAPE '\\'))");
    }
    const rows = this.db
      .prepare(`${SELECT_CONVERSATION} WHERE ${where.join(' AND ')} ORDER BY c.pinned DESC, c.updated_at DESC LIMIT @limit OFFSET @offset`)
      .all(params) as ConversationRow[];
    return rows.map(toConversation);
  }

  /**
   * Renames, pins or archives. A rename is the person's, so the first question no longer retitles it. `activeMessageId` switches to the
   * branch holding that message (it shows that branch down to its newest message; a ChatError when no message of this chat has that id).
   * Returns the result, or undefined if there is no such chat.
   */
  update(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; activeMessageId?: string }, userId?: string): Conversation | undefined {
    const current = this.get(id, userId);
    if (!current) return undefined;
    if (patch.activeMessageId !== undefined) this.switchBranch(id, patch.activeMessageId);
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    if (patch.title !== undefined) {
      const title = cleanTitle(patch.title);
      sets.push('title = @title', 'title_edited = @edited');
      params.title = title || DEFAULT_TITLE;
      params.edited = title ? 1 : 0;
    }
    if (patch.pinned !== undefined) {
      sets.push('pinned = @pinned');
      params.pinned = patch.pinned ? 1 : 0;
    }
    if (patch.archived !== undefined) {
      sets.push('archived = @archived');
      params.archived = patch.archived ? 1 : 0;
    }
    // Pinning, archiving and renaming organise the list; they do not make the conversation "recent", so updated_at stays
    if (sets.length > 0) this.db.prepare(`UPDATE chat_conversations SET ${sets.join(', ')} WHERE id = @id`).run(params);
    return this.get(id);
  }

  /** Deletes the conversation and its messages. Returns whether there was one. */
  delete(id: string, userId?: string): boolean {
    if (!this.get(id, userId)) return false;
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM chat_messages WHERE conversation_id = ?').run(id);
      this.db.prepare('DELETE FROM chat_conversations WHERE id = ?').run(id);
    })();
    return true;
  }

  /** Deletes every conversation of a user. Returns how many. */
  deleteAll(userId: string = DEFAULT_USER): number {
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM chat_conversations WHERE user_id = ?)').run(userId);
      return this.db.prepare('DELETE FROM chat_conversations WHERE user_id = ?').run(userId).changes;
    })();
  }

  // ---- messages ----

  /** Adds a message. The first question of an untitled conversation becomes its title. Throws when the conversation does not exist. */
  append(
    conversationId: string,
    message: { role: ChatRole; content: string; status?: ChatMessageStatus; id?: string; markdown?: string; card?: unknown; model?: string; author?: string; parentId?: string | null; referenceArtifactIds?: string[]; provenance?: WriteProvenance },
  ): ChatMessage {
    const conversation = this.get(conversationId);
    if (!conversation) throw new ChatError(`No conversation "${conversationId}"`, 404);
    let cardJson: string | null = null;
    let provenanceJson: string | null = null;
    try {
      if (message.card !== undefined) {
        cardJson = assertPayloadWithinBounds('card', message.card, PAYLOAD_BOUNDS.maxCardBytes);
      }
      if (message.provenance !== undefined) {
        provenanceJson = assertPayloadWithinBounds('provenance', message.provenance, PAYLOAD_BOUNDS.maxProvenanceBytes);
      }
      assertReferenceArtifactBounds(message.referenceArtifactIds);
    } catch (err) {
      if (err instanceof PayloadBoundsError) throw new ChatError(err.message, err.status);
      throw err;
    }
    const now = this.clock();
    const id = ChatStore.validId(message.id) ? message.id : randomUUID();
    const content = clip(message.content);
    // Unless told where it goes, a message follows the one being shown last; `null` starts a new branch from the very first message
    const parentId = message.parentId === undefined ? (conversation.leafId ?? null) : message.parentId;
    const result = this.db
      .prepare('INSERT INTO chat_messages (id, conversation_id, role, content, markdown, card, model, status, parent_id, author, reference_ids, provenance, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        conversationId,
        message.role,
        content,
        message.markdown ? clip(message.markdown) : null,
        cardJson,
        message.model ?? null,
        message.status ?? 'complete',
        parentId,
        message.author ?? null,
        message.referenceArtifactIds?.length ? JSON.stringify(message.referenceArtifactIds) : null,
        provenanceJson,
        now,
        now,
      );
    const retitle = message.role === 'user' && !conversation.titleEdited && conversation.title === DEFAULT_TITLE;
    this.db
      .prepare('UPDATE chat_conversations SET leaf_id = ?, updated_at = ?, title = ? WHERE id = ?')
      .run(id, now, retitle ? titleFrom(content) : conversation.title, conversationId);
    return toMessage(this.db.prepare('SELECT * FROM chat_messages WHERE seq = ?').get(result.lastInsertRowid) as MessageRow);
  }

  /** A message of this conversation, or undefined (an id from another conversation is not found here). */
  getMessageIn(conversationId: string, id: string): ChatMessage | undefined {
    const row = this.db.prepare('SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?').get(id, conversationId) as MessageRow | undefined;
    return row ? toMessage(row) : undefined;
  }

  /** Shows the branch holding `messageId`, down to its newest message. */
  private switchBranch(conversationId: string, messageId: string): void {
    if (!this.getMessageIn(conversationId, messageId)) throw new ChatError('No such message in this conversation', 404);
    const newestChild = this.db.prepare('SELECT id FROM chat_messages WHERE parent_id = ? ORDER BY seq DESC LIMIT 1');
    let leaf = messageId;
    for (let child = newestChild.get(leaf) as { id: string } | undefined; child; child = newestChild.get(leaf) as { id: string } | undefined) leaf = child.id;
    this.db.prepare('UPDATE chat_conversations SET leaf_id = ? WHERE id = ?').run(leaf, conversationId);
  }

  /**
   * The conversation a channel thread is kept in, created on first use. Chats from other channels belong to the owner like any other,
   * but the web page can only read them: the answer goes out through the channel it came from.
   */
  ensureExternal(options: { channel: string; threadId: string; title: string; userId?: string }): Conversation {
    const channel = options.channel.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'channel';
    const id = `ext-${channel}-${createHash('sha1').update(`${channel}:${options.threadId}`).digest('hex').slice(0, 20)}`;
    const existing = this.get(id);
    if (existing) return existing;
    const now = this.clock();
    this.db
      .prepare('INSERT OR IGNORE INTO chat_conversations (id, user_id, title, title_edited, created_at, updated_at, channel, external_id) VALUES (?, ?, ?, 1, ?, ?, ?, ?)')
      .run(id, options.userId ?? DEFAULT_USER, cleanTitle(options.title) || DEFAULT_TITLE, now, now, channel, options.threadId);
    return this.get(id) as Conversation;
  }

  /** Returns the durable `lifecycleRevision` of `conversationId` (0 if conversation does not exist). */
  currentLifecycleRevision(conversationId: string): number {
    const row = this.db.prepare('SELECT lifecycle_revision FROM chat_conversations WHERE id = ?').get(conversationId) as
      | { lifecycle_revision?: number }
      | undefined;
    return row ? (row.lifecycle_revision ?? 1) : 0;
  }

  /** Atomically increments the durable `lifecycleRevision` for `conversationId`, fencing out stale commits across restarts. */
  bumpLifecycleRevision(conversationId: string): number {
    this.db
      .prepare('UPDATE chat_conversations SET lifecycle_revision = lifecycle_revision + 1 WHERE id = ?')
      .run(conversationId);
    this.bumpEpoch(conversationId);
    return this.currentLifecycleRevision(conversationId);
  }

  /**
   * The text of a `pending` answer so far, kept so a reload or a restart still has what was written.
   * Atomically validates `expectedLifecycleRevision` inside `BEGIN IMMEDIATE` SQL so concurrent workers
   * or processes cannot race past a pre-check. Returns true if the write landed.
   */
  setPartial(id: string, content: string, expectedEpoch?: number, expectedLifecycleRevision?: number): boolean {
    if (expectedEpoch !== undefined) {
      const existing = this.getMessage(id);
      if (existing && expectedEpoch < this.currentEpoch(existing.conversationId)) return false;
    }
    const rev = expectedLifecycleRevision ?? null;
    const tx = this.db.transaction(() => {
      return this.db
        .prepare(
          `UPDATE chat_messages
           SET content = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'
             AND (? IS NULL OR EXISTS (
               SELECT 1 FROM chat_conversations c
               WHERE c.id = chat_messages.conversation_id AND c.lifecycle_revision = ?
             ))`
        )
        .run(clip(content), this.clock(), id, rev, rev).changes;
    });
    return tx.immediate() === 1;
  }

  getMessage(id: string): ChatMessage | undefined {
    const row = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? toMessage(row) : undefined;
  }

  /**
   * Settles a `pending` message with its answer. A message that is no longer pending (already answered, or interrupted by a
   * restart) or whose `expectedEpoch` has been superseded is left as it is, so a late or repeated settle cannot write ghost replies.
   */
  settle(
    id: string,
    result: { content: string; status?: Exclude<ChatMessageStatus, 'pending'>; markdown?: string; card?: unknown; model?: string; expectedEpoch?: number; expectedLifecycleRevision?: number; provenance?: WriteProvenance }
  ): ChatMessage | undefined {
    if (result.expectedEpoch !== undefined) {
      const existing = this.getMessage(id);
      if (existing && result.expectedEpoch < this.currentEpoch(existing.conversationId)) return undefined;
    }
    let cardJson: string | null = null;
    let provenanceJson: string | null = null;
    try {
      if (result.card !== undefined) {
        cardJson = assertPayloadWithinBounds('card', result.card, PAYLOAD_BOUNDS.maxCardBytes);
      }
      if (result.provenance !== undefined) {
        provenanceJson = assertPayloadWithinBounds('provenance', result.provenance, PAYLOAD_BOUNDS.maxProvenanceBytes);
      }
    } catch (err) {
      if (err instanceof PayloadBoundsError) throw new ChatError(err.message, err.status);
      throw err;
    }
    const rev = result.expectedLifecycleRevision ?? null;
    const now = this.clock();
    const tx = this.db.transaction(() => {
      const changed = this.db
        .prepare(
          `UPDATE chat_messages
           SET content = ?, markdown = ?, card = ?, model = ?, status = ?, provenance = COALESCE(?, provenance), updated_at = ?
           WHERE id = ? AND status = 'pending'
             AND (? IS NULL OR EXISTS (
               SELECT 1 FROM chat_conversations c
               WHERE c.id = chat_messages.conversation_id AND c.lifecycle_revision = ?
             ))`
        )
        .run(
          clip(result.content),
          result.markdown ? clip(result.markdown) : null,
          cardJson,
          result.model ?? null,
          result.status ?? 'complete',
          provenanceJson,
          now,
          id,
          rev,
          rev
        ).changes;
      if (changed === 0) return undefined;
      const message = this.getMessage(id);
      if (message) this.db.prepare('UPDATE chat_conversations SET updated_at = ? WHERE id = ?').run(now, message.conversationId);
      return message;
    });
    return tx.immediate();
  }

  /**
   * The messages of the branch being shown, oldest first: the latest `limit` before `beforeSeq` (or the latest overall). `hasMore` says
   * whether older ones exist. A message that has other versions carries `branch` (which one this is and the ids of its neighbours).
   */
  messages(conversationId: string, options: { limit?: number; beforeSeq?: number } = {}): MessagePage {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 200), 1), 1000);
    const before = options.beforeSeq !== undefined && Number.isFinite(options.beforeSeq) ? options.beforeSeq : Number.MAX_SAFE_INTEGER;
    const leaf = this.get(conversationId)?.leafId;
    if (!leaf) return { messages: [], hasMore: false };
    const rows = this.db
      .prepare(`${PATH_OF} SELECT m.* FROM chat_messages m JOIN path p ON p.id = m.id WHERE m.seq < @before ORDER BY m.seq DESC LIMIT @limit`)
      .all({ from: leaf, before, limit: limit + 1 }) as MessageRow[];
    return { messages: this.withBranches(conversationId, rows.slice(0, limit).reverse()), hasMore: rows.length > limit };
  }

  /** Every message of every branch, oldest first (for a full export). */
  allMessages(conversationId: string): ChatMessage[] {
    return (this.db.prepare('SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY seq').all(conversationId) as MessageRow[]).map(toMessage);
  }

  private withBranches(conversationId: string, page: MessageRow[]): ChatMessage[] {
    const parents = [...new Set(page.map((r) => r.parent_id).filter((p): p is string => p !== null))];
    const siblings = this.db
      .prepare('SELECT id, parent_id FROM chat_messages WHERE conversation_id = @c AND (parent_id IN (SELECT value FROM json_each(@parents)) OR (@root = 1 AND parent_id IS NULL)) ORDER BY seq')
      .all({ c: conversationId, parents: JSON.stringify(parents), root: page.some((r) => r.parent_id === null) ? 1 : 0 }) as Array<{ id: string; parent_id: string | null }>;
    const byParent = new Map<string | null, string[]>();
    for (const row of siblings) byParent.set(row.parent_id, [...(byParent.get(row.parent_id) ?? []), row.id]);
    return page.map((row) => {
      const message = toMessage(row);
      const group = byParent.get(row.parent_id) ?? [];
      const index = group.indexOf(row.id);
      if (group.length > 1 && index >= 0) {
        message.branch = { index, count: group.length, ...(index > 0 && { prevId: group[index - 1] }), ...(index < group.length - 1 && { nextId: group[index + 1] }) };
      }
      return message;
    });
  }

  /**
   * The finished turns the model should see as context, oldest first: the branch that ends at `fromId` (default: the one being shown),
   * nothing before a `/clear`, nothing unanswered. Editing a question asks for the branch up to what came before it.
   */
  recentTurns(conversationId: string, limit = 20, fromId?: string | null): Array<{ role: ChatRole; content: string; timestamp: number }> {
    const from = fromId === undefined ? this.get(conversationId)?.leafId : fromId;
    if (!from) return [];
    const rows = this.db
      .prepare(
        `${PATH_OF} SELECT m.role, m.content, m.created_at FROM chat_messages m JOIN path p ON p.id = m.id JOIN chat_conversations c ON c.id = m.conversation_id
         WHERE m.conversation_id = @conversation AND m.seq > c.cleared_seq AND m.status = 'complete' AND m.content <> '' ORDER BY m.seq DESC LIMIT @limit`,
      )
      .all({ from, conversation: conversationId, limit: Math.max(Math.trunc(limit), 1) }) as Array<{ role: ChatRole; content: string; created_at: number }>;
    return rows.reverse().map((r) => ({ role: r.role, content: r.content, timestamp: r.created_at }));
  }

  /** Everything up to now is no longer context for the model (the person sent `/clear`); the messages stay readable. Also advances `lifecycleRevision` so pre-clear turns cannot settle afterwards. */
  markCleared(conversationId: string): void {
    this.db
      .prepare('UPDATE chat_conversations SET cleared_seq = COALESCE((SELECT MAX(seq) FROM chat_messages WHERE conversation_id = ?), 0), lifecycle_revision = lifecycle_revision + 1 WHERE id = ?')
      .run(conversationId, conversationId);
    this.bumpEpoch(conversationId);
  }

  /** Marks answers that were being written when the process stopped. Run once at start-up. Returns how many. */
  interruptPending(): number {
    return this.db
      .prepare("UPDATE chat_messages SET status = 'interrupted', updated_at = ?, content = CASE WHEN content = '' THEN 'The server restarted before this answer was finished. Ask again to retry.' ELSE content END WHERE status = 'pending'")
      .run(this.clock()).changes;
  }

  // ---- pending intake drafts ----

  /** Returns a persisted intake draft by key, or undefined if absent. */
  getIntakeDraft(draftKey: string): { payload: string; createdAt: number; updatedAt: number } | undefined {
    const row = this.db
      .prepare('SELECT payload, created_at, updated_at FROM chat_intake_drafts WHERE draft_key = ?')
      .get(draftKey) as { payload: string; created_at: number; updated_at: number } | undefined;
    return row ? { payload: row.payload, createdAt: row.created_at, updatedAt: row.updated_at } : undefined;
  }

  /** Inserts or updates a pending intake draft keyed by conversation/thread. */
  upsertIntakeDraft(draftKey: string, payload: string, createdAt: number, updatedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO chat_intake_drafts (draft_key, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(draft_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
      )
      .run(draftKey, payload, createdAt, updatedAt);
  }

  /** Removes a pending intake draft once promoted, cancelled, or cleared. */
  deleteIntakeDraft(draftKey: string): void {
    this.db.prepare('DELETE FROM chat_intake_drafts WHERE draft_key = ?').run(draftKey);
  }

  /** Deletes stale intake drafts older than `olderThanMs` relative to the store clock. */
  pruneIntakeDrafts(olderThanMs: number): number {
    const cutoff = this.clock() - Math.max(0, olderThanMs);
    return this.db.prepare('DELETE FROM chat_intake_drafts WHERE updated_at < ?').run(cutoff).changes;
  }
}

/** A message and its ancestors, from `@from` up to the first message of its branch. */
const PATH_OF = `WITH RECURSIVE path(id, parent_id) AS (
  SELECT id, parent_id FROM chat_messages WHERE id = @from
  UNION ALL SELECT m.id, m.parent_id FROM chat_messages m JOIN path ON m.id = path.parent_id
)`;

const SELECT_CONVERSATION = `
  SELECT c.*,
    (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS message_count,
    (SELECT substr(m.content, 1, 140) FROM chat_messages m WHERE m.conversation_id = c.id AND m.status <> 'pending' ORDER BY m.seq DESC LIMIT 1) AS preview
  FROM chat_conversations c`;

let shared: ChatStore | undefined;

/** The store the chat routes write to; set once at start-up. Undefined (the default) keeps chat in the process only, as before. */
export function useChatStore(store?: ChatStore): void {
  shared = store;
}

export function getChatStore(): ChatStore | undefined {
  return shared;
}

/**
 * The store the server uses, from `PIPELINE_CHAT_DB` (a file path; default `db/chat.db`). `off`, `0`, `false` or `no` turns it
 * off, and chats then live only as long as the process. Answers a previous run left unfinished are marked interrupted.
 */
export function chatStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ChatStore | undefined {
  const setting = env.PIPELINE_CHAT_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  const store = new ChatStore(setting || `${DB_DIR}/chat.db`);
  store.interruptPending();
  return store;
}
