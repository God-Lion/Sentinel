/**
 * Session storage backends for persistent session state.
 *
 * Supports three backends:
 * - Memory: In-memory only (no persistence, for tests/dev)
 * - SQLite: Local file-based persistence via better-sqlite3 (default for single-node)
 * - Redis: Distributed persistence via ioredis (for clustered deployments)
 */

import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { Redis } from 'ioredis';
import type { MemoryConfig } from '../config.js';
import { recordMnemoryStorageError } from './error_counters.js';
import type { MemorySessionData, SessionSummary } from '../types.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

export interface SessionBackend {
  save(sessionData: MemorySessionData): Promise<void> | void;
  load(sessionId: string): Promise<MemorySessionData | null> | MemorySessionData | null;
  delete(sessionId: string): Promise<void> | void;
  sweepExpired(): Promise<number> | number;
  countActive(): Promise<number> | number;
  listSessions?(limit?: number): Promise<SessionSummary[]> | SessionSummary[];
  close(): Promise<void> | void;
}

export class MemoryBackend implements SessionBackend {
  private store = new Map<string, MemorySessionData>();

  save(sessionData: MemorySessionData): void {
    this.store.set(sessionData.session_id, { ...sessionData });
  }

  load(sessionId: string): MemorySessionData | null {
    const data = this.store.get(sessionId);
    return data ? { ...data } : null;
  }

  delete(sessionId: string): void {
    this.store.delete(sessionId);
  }

  sweepExpired(): number {
    const now = Date.now();
    let count = 0;
    for (const [id, s] of this.store.entries()) {
      const accessed = new Date(s.last_accessed).getTime();
      if (now - accessed > s.ttl_seconds * 1000) {
        this.store.delete(id);
        count++;
      }
    }
    return count;
  }

  countActive(): number {
    const now = Date.now();
    let count = 0;
    for (const s of this.store.values()) {
      const accessed = new Date(s.last_accessed).getTime();
      if (now - accessed <= s.ttl_seconds * 1000) {
        count++;
      }
    }
    return count;
  }

  listSessions(limit = 100): SessionSummary[] {
    const now = Date.now();
    const active: SessionSummary[] = [];
    for (const s of this.store.values()) {
      const accessed = new Date(s.last_accessed).getTime();
      if (now - accessed <= s.ttl_seconds * 1000) {
        active.push({
          session_id: s.session_id,
          user_id: s.user_id,
          agent_id: s.agent_id,
          created_at: s.created_at,
          last_accessed: s.last_accessed,
          memory_count: s.known_memory_ids?.length || 0,
          extracted_count: s.extracted_memories?.length || 0,
          summary_preview: s.conversation_summary?.slice(0, 100) || '',
        });
      }
    }
    return active
      .sort((a, b) => new Date(b.last_accessed).getTime() - new Date(a.last_accessed).getTime())
      .slice(0, limit);
  }

  close(): void {
    this.store.clear();
  }
}

export class SQLiteBackend implements SessionBackend {
  private db: DatabaseSyncType;

  constructor(dbPath: string) {
    const parentDir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(parentDir, { recursive: true });

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        agent_id TEXT,
        created_at TEXT NOT NULL,
        last_accessed TEXT NOT NULL,
        ttl_seconds INTEGER NOT NULL,
        known_memory_ids TEXT NOT NULL DEFAULT '[]',
        extracted_memories TEXT NOT NULL DEFAULT '[]',
        conversation_summary TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_last_accessed
        ON sessions(last_accessed);
    `);
  }

  save(sessionData: MemorySessionData): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO sessions
        (session_id, user_id, agent_id, created_at, last_accessed,
         ttl_seconds, known_memory_ids, extracted_memories,
         conversation_summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      sessionData.session_id,
      sessionData.user_id,
      sessionData.agent_id ?? null,
      sessionData.created_at,
      sessionData.last_accessed,
      sessionData.ttl_seconds,
      JSON.stringify(sessionData.known_memory_ids || []),
      JSON.stringify(sessionData.extracted_memories || []),
      sessionData.conversation_summary || ''
    );
  }

  load(sessionId: string): MemorySessionData | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE session_id = ?')
      .get(sessionId) as any;
    if (!row) return null;

    let knownIds: string[] = [];
    try {
      knownIds = JSON.parse(row.known_memory_ids);
    } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }

    let extracted: string[] = [];
    try {
      extracted = JSON.parse(row.extracted_memories);
    } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }

    return {
      session_id: row.session_id,
      user_id: row.user_id,
      agent_id: row.agent_id ?? null,
      created_at: row.created_at,
      last_accessed: row.last_accessed,
      ttl_seconds: Number(row.ttl_seconds),
      known_memory_ids: knownIds,
      extracted_memories: extracted,
      conversation_summary: row.conversation_summary || '',
    };
  }

  delete(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
  }

  sweepExpired(): number {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(`
        DELETE FROM sessions
        WHERE (julianday(?) - julianday(last_accessed)) * 86400 > ttl_seconds
      `)
      .run(now);
    return Number(result.changes);
  }

  countActive(): number {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(`
        SELECT COUNT(*) as cnt FROM sessions
        WHERE (julianday(?) - julianday(last_accessed)) * 86400 <= ttl_seconds
      `)
      .get(now) as any;
    return row ? row.cnt : 0;
  }

  listSessions(limit = 100): SessionSummary[] {
    const now = new Date().toISOString();
    const rows = this.db
      .prepare(`
        SELECT session_id, user_id, agent_id, created_at, last_accessed,
               known_memory_ids, extracted_memories, conversation_summary
        FROM sessions
        WHERE (julianday(?) - julianday(last_accessed)) * 86400 <= ttl_seconds
        ORDER BY last_accessed DESC
        LIMIT ?
      `)
      .all(now, limit) as any[];

    return rows.map((r) => {
      let kLen = 0;
      let eLen = 0;
      try {
        kLen = JSON.parse(r.known_memory_ids).length;
      } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }
      try {
        eLen = JSON.parse(r.extracted_memories).length;
      } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }

      return {
        session_id: r.session_id,
        user_id: r.user_id,
        agent_id: r.agent_id ?? null,
        created_at: r.created_at,
        last_accessed: r.last_accessed,
        memory_count: kLen,
        extracted_count: eLen,
        summary_preview: r.conversation_summary?.slice(0, 100) || '',
      };
    });
  }

  close(): void {
    try {
      this.db.close();
    } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }
  }
}

export class RedisBackend implements SessionBackend {
  private redis: Redis;
  private prefix = 'mnemory:session:';

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, {
      connectTimeout: 5000,
      lazyConnect: false,
    });
  }

  private key(sessionId: string): string {
    return `${this.prefix}${sessionId}`;
  }

  async save(sessionData: MemorySessionData): Promise<void> {
    const key = this.key(sessionData.session_id);
    const ttlSeconds = sessionData.ttl_seconds || 86400;

    const hashData: Record<string, string> = {
      session_id: sessionData.session_id,
      user_id: sessionData.user_id,
      agent_id: sessionData.agent_id || '',
      created_at: sessionData.created_at,
      last_accessed: sessionData.last_accessed,
      ttl_seconds: String(ttlSeconds),
      known_memory_ids: JSON.stringify(sessionData.known_memory_ids || []),
      extracted_memories: JSON.stringify(sessionData.extracted_memories || []),
      conversation_summary: sessionData.conversation_summary || '',
    };

    const redisTtl = Math.floor(ttlSeconds * 1.1) + 60;
    const pipe = this.redis.pipeline();
    pipe.hset(key, hashData);
    pipe.expire(key, redisTtl);
    await pipe.exec();
  }

  async load(sessionId: string): Promise<MemorySessionData | null> {
    const data = await this.redis.hgetall(this.key(sessionId));
    if (!data || Object.keys(data).length === 0) {
      return null;
    }

    let knownIds: string[] = [];
    try {
      knownIds = JSON.parse(data.known_memory_ids || '[]');
    } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }

    let extracted: string[] = [];
    try {
      extracted = JSON.parse(data.extracted_memories || '[]');
    } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }

    return {
      session_id: data.session_id,
      user_id: data.user_id,
      agent_id: data.agent_id ? data.agent_id : null,
      created_at: data.created_at,
      last_accessed: data.last_accessed,
      ttl_seconds: parseInt(data.ttl_seconds, 10) || 86400,
      known_memory_ids: knownIds,
      extracted_memories: extracted,
      conversation_summary: data.conversation_summary || '',
    };
  }

  async delete(sessionId: string): Promise<void> {
    await this.redis.del(this.key(sessionId));
  }

  sweepExpired(): number {
    return 0;
  }

  async countActive(): Promise<number> {
    let cursor = '0';
    let count = 0;
    do {
      const [nextCursor, keys] = await this.redis.scan(cursor, 'MATCH', `${this.prefix}*`, 'COUNT', 100);
      cursor = nextCursor;
      count += keys.length;
    } while (cursor !== '0');
    return count;
  }

  close(): void {
    try {
      this.redis.disconnect();
    } catch (err) { recordMnemoryStorageError('session', 'storage_op', err); }
  }
}

export class SessionStore {
  private backend: SessionBackend;
  private cache = new Map<string, MemorySessionData>();
  private defaultTtl: number;

  constructor(config: MemoryConfig) {
    this.defaultTtl = config.memory_session_ttl || 86400;

    if (config.session_backend === 'redis') {
      this.backend = new RedisBackend(config.redis_url);
    } else if (config.session_backend === 'sqlite') {
      this.backend = new SQLiteBackend(config.session_path);
    } else {
      this.backend = new MemoryBackend();
    }
  }

  async get(sessionId: string): Promise<MemorySessionData | null> {
    const cached = this.cache.get(sessionId);
    if (cached) {
      const accessed = new Date(cached.last_accessed).getTime();
      if (Date.now() - accessed > cached.ttl_seconds * 1000) {
        this.cache.delete(sessionId);
        await this.backend.delete(sessionId);
        return null;
      }
      return cached;
    }

    const loaded = await this.backend.load(sessionId);
    if (!loaded) return null;

    const accessed = new Date(loaded.last_accessed).getTime();
    if (Date.now() - accessed > loaded.ttl_seconds * 1000) {
      await this.backend.delete(sessionId);
      return null;
    }

    this.cache.set(sessionId, loaded);
    return loaded;
  }

  async getOrCreate(
    sessionId: string,
    userId: string,
    agentId?: string | null
  ): Promise<MemorySessionData> {
    let session = await this.get(sessionId);
    if (session) {
      return session;
    }

    const now = new Date().toISOString();
    session = {
      session_id: sessionId,
      user_id: userId,
      agent_id: agentId ?? null,
      created_at: now,
      last_accessed: now,
      ttl_seconds: this.defaultTtl,
      known_memory_ids: [],
      extracted_memories: [],
      conversation_summary: '',
    };

    await this.set(session);
    return session;
  }

  async set(session: MemorySessionData): Promise<void> {
    this.cache.set(session.session_id, session);
    await this.backend.save(session);
  }

  async touch(sessionId: string): Promise<void> {
    const session = await this.get(sessionId);
    if (session) {
      session.last_accessed = new Date().toISOString();
      await this.set(session);
    }
  }

  async delete(sessionId: string): Promise<void> {
    this.cache.delete(sessionId);
    await this.backend.delete(sessionId);
  }

  async sweep(): Promise<number> {
    const now = Date.now();
    for (const [id, s] of this.cache.entries()) {
      const accessed = new Date(s.last_accessed).getTime();
      if (now - accessed > s.ttl_seconds * 1000) {
        this.cache.delete(id);
      }
    }
    return await this.backend.sweepExpired();
  }

  async count(): Promise<number> {
    return await this.backend.countActive();
  }

  async countActive(): Promise<number> {
    return this.count();
  }

  async list(limit = 100): Promise<SessionSummary[]> {
    if (this.backend.listSessions) {
      return await this.backend.listSessions(limit);
    }
    return [];
  }

  close(): void {
    this.cache.clear();
    this.backend.close();
  }
}
