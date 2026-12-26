import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import '../config/load_env.js';
import { getHardwareProfile } from '../config/hardware.js';
import { applyDatabaseEncryption, resolveOutOfRepoDataDir } from './encrypted_storage.js';

/** Resolves the SQLite directory from `PIPELINE_DB_DIR` (or OS app-data dir when `PIPELINE_DATA_DIR_MODE=appdata`, else `db`). */
export function getDbDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PIPELINE_DB_DIR?.trim()) return env.PIPELINE_DB_DIR.trim();
  if (env.PIPELINE_DATA_DIR_MODE?.trim().toLowerCase() === 'appdata') {
    return resolveOutOfRepoDataDir(env);
  }
  return 'db';
}

/** Where the pipeline keeps its SQLite files unless a `PIPELINE_*_DB` setting says otherwise. */
export const DB_DIR = getDbDir();

/**
 * Distinct SQL texts kept compiled per connection. The stores have a few hundred fixed statements; the cap only matters for
 * SQL assembled at run time (`UPDATE ... SET <whichever columns changed>`), whose variants are few but not fixed.
 * Sized generously on 32 GB RAM hosts so runtime-shaped queries stay compiled in memory.
 */
const STATEMENT_CACHE_LIMIT = 2048;

function applyPragma(db: Database.Database, pragma: string): void {
  try {
    db.pragma(pragma);
  } catch {
    // Special or read-only connections ignore unsupported pragmas gracefully
  }
}

export const DEFAULT_PER_DB_CACHE_KB = 16_384;
export const DEFAULT_PER_DB_MMAP_BYTES = 33_554_432;

function positiveIntEnv(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/**
 * Tunes SQLite per connection while bounding total memory across 15–20 open DB handles.
 * Explicit `PIPELINE_SQLITE_CACHE_KB` / `PIPELINE_SQLITE_MMAP_BYTES` env overrides win.
 */
function tuneDatabase(db: Database.Database, file: string): void {
  const hw = getHardwareProfile();
  const isMemory = file === ':memory:' || file.startsWith('file::memory:');
  const cacheKb = positiveIntEnv(process.env.PIPELINE_SQLITE_CACHE_KB) ?? Math.min(hw.sqliteCacheKb, DEFAULT_PER_DB_CACHE_KB);
  const mmapBytes = positiveIntEnv(process.env.PIPELINE_SQLITE_MMAP_BYTES) ?? Math.min(hw.sqliteMmapBytes, DEFAULT_PER_DB_MMAP_BYTES);

  applyPragma(db, 'temp_store = MEMORY');
  applyPragma(db, `cache_size = -${cacheKb}`);

  if (!isMemory) {
    applyPragma(db, 'journal_mode = WAL');
    applyPragma(db, 'synchronous = NORMAL');
    applyPragma(db, `mmap_size = ${mmapBytes}`);
    applyPragma(db, 'journal_size_limit = 67108864');
    applyPragma(db, 'busy_timeout = 5000');
  }
}

/**
 * Makes `db.prepare(sql)` compile each distinct SQL text once per connection and hand the same statement back afterwards.
 * Every store calls `prepare` inline on each query, which makes SQLite parse and plan the same text again each time.
 * A statement keeps no state between calls (parameters are bound by each `get`/`all`/`run`), so sharing one is safe as long
 * as nobody changes how it returns rows (`pluck`, `raw`, `safeIntegers`) or runs it re-entrantly from inside its own `iterate`.
 */
function memoizePrepare(db: Database.Database): void {
  const prepare = db.prepare.bind(db) as (sql: string) => Database.Statement;
  const close = db.close.bind(db);
  const cache = new Map<string, Database.Statement>();

  db.prepare = ((sql: string) => {
    const hit = cache.get(sql);
    if (hit) {
      // Re-insert so the map's order is least-recently-used first
      cache.delete(sql);
      cache.set(sql, hit);
      return hit;
    }
    const statement = prepare(sql);
    cache.set(sql, statement);
    if (cache.size > STATEMENT_CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
    return statement;
  }) as typeof db.prepare;

  db.close = () => {
    cache.clear();
    return close();
  };
}

/** Opens a SQLite file, creating the folder it lives in first (SQLite will not). `:memory:` needs no folder. */
export function openDatabase(file: string): Database.Database {
  if (file !== ':memory:' && !file.startsWith('file:')) mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  applyDatabaseEncryption(db, file);
  tuneDatabase(db, file);
  memoizePrepare(db);
  return db;
}

export const SQLITE_BUSY_TIMEOUT_MS = 5000;

export type WalCheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

/**
 * Runs a WAL checkpoint against an open `Database` handle or a SQLite file path.
 * Uses `busy_timeout = 5000` and never throws on read-only/in-memory handles, returning null if skipped.
 */
export function checkpointDatabase(
  target: Database.Database | string,
  mode: WalCheckpointMode = 'PASSIVE'
): WalCheckpointResult | null {
  if (typeof target === 'string') {
    if (target === ':memory:' || target.startsWith('file::memory:')) return null;
    let conn: Database.Database | null = null;
    try {
      conn = new Database(target);
      applyPragma(conn, 'busy_timeout = 5000');
      const rows = conn.pragma(`wal_checkpoint(${mode})`) as Array<{ busy: number; log: number; checkpointed: number }>;
      return rows[0] ?? null;
    } catch {
      return null;
    } finally {
      conn?.close();
    }
  }
  try {
    applyPragma(target, 'busy_timeout = 5000');
    const rows = target.pragma(`wal_checkpoint(${mode})`) as Array<{ busy: number; log: number; checkpointed: number }>;
    return rows[0] ?? null;
  } catch {
    return null;
  }
}
