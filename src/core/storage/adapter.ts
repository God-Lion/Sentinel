/**
 * Narrow Storage Portability Layer (`StorageAdapter`).
 *
 * Keeps business logic decoupled from storage engines: runs zero-dependency
 * SQLite locally today (`SqliteStorageAdapter`) and swaps cleanly to PostgreSQL 16
 * with Row-Level Security (`PostgresRlsStorageAdapter`) for multi-device/team scale-out.
 */
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';

export interface StorageRecord<T = unknown> {
  tenantId: string;
  namespace: string;
  key: string;
  value: T;
  updatedAt: number;
}

export interface StorageListOptions {
  prefix?: string;
  limit?: number;
}

export interface StorageAdapter {
  readonly backend: 'sqlite' | 'postgres-rls';
  get<T = unknown>(tenantId: string, namespace: string, key: string): Promise<StorageRecord<T> | null>;
  put<T = unknown>(tenantId: string, namespace: string, key: string, value: T): Promise<StorageRecord<T>>;
  delete(tenantId: string, namespace: string, key: string): Promise<boolean>;
  list<T = unknown>(tenantId: string, namespace: string, options?: StorageListOptions): Promise<StorageRecord<T>[]>;
  close(): Promise<void>;
}

/** Zero-dependency local SQLite implementation with strict `(tenant_id, namespace, key)` isolation. */
export class SqliteStorageAdapter implements StorageAdapter {
  readonly backend = 'sqlite' as const;
  private conn: Database.Database | null = null;

  constructor(private readonly dbPath: string = ':memory:') {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS kv_records (
          tenant_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, namespace, key)
        );
        CREATE INDEX IF NOT EXISTS idx_kv_tenant_ns ON kv_records (tenant_id, namespace, updated_at DESC);
      `);
    }
    return this.conn;
  }

  async get<T = unknown>(tenantId: string, namespace: string, key: string): Promise<StorageRecord<T> | null> {
    const row = this.db
      .prepare('SELECT value_json, updated_at FROM kv_records WHERE tenant_id = ? AND namespace = ? AND key = ?')
      .get(tenantId, namespace, key) as { value_json: string; updated_at: number } | undefined;
    if (!row) return null;
    return { tenantId, namespace, key, value: JSON.parse(row.value_json) as T, updatedAt: row.updated_at };
  }

  async put<T = unknown>(tenantId: string, namespace: string, key: string, value: T): Promise<StorageRecord<T>> {
    const updatedAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO kv_records (tenant_id, namespace, key, value_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, namespace, key)
         DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(tenantId, namespace, key, JSON.stringify(value), updatedAt);
    return { tenantId, namespace, key, value, updatedAt };
  }

  async delete(tenantId: string, namespace: string, key: string): Promise<boolean> {
    const res = this.db
      .prepare('DELETE FROM kv_records WHERE tenant_id = ? AND namespace = ? AND key = ?')
      .run(tenantId, namespace, key);
    return res.changes > 0;
  }

  async list<T = unknown>(
    tenantId: string,
    namespace: string,
    options: StorageListOptions = {}
  ): Promise<StorageRecord<T>[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));
    const rows = options.prefix
      ? (this.db
          .prepare(
            `SELECT key, value_json, updated_at FROM kv_records
             WHERE tenant_id = ? AND namespace = ? AND key LIKE ?
             ORDER BY updated_at DESC LIMIT ?`
          )
          .all(tenantId, namespace, `${options.prefix}%`, limit) as Array<{ key: string; value_json: string; updated_at: number }>)
      : (this.db
          .prepare(
            `SELECT key, value_json, updated_at FROM kv_records
             WHERE tenant_id = ? AND namespace = ?
             ORDER BY updated_at DESC LIMIT ?`
          )
          .all(tenantId, namespace, limit) as Array<{ key: string; value_json: string; updated_at: number }>);

    return rows.map((r) => ({
      tenantId,
      namespace,
      key: r.key,
      value: JSON.parse(r.value_json) as T,
      updatedAt: r.updated_at,
    }));
  }

  async close(): Promise<void> {
    this.conn?.close();
    this.conn = null;
  }
}

/** Minimal `pg`-compatible client interface so Postgres 16 RLS works without a hard driver dependency. */
export interface PgClientLike {
  query<R = Record<string, any>>(sql: string, params?: unknown[]): Promise<{ rows: R[]; rowCount?: number | null }>;
  release?: () => void;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end?: () => Promise<void>;
}

/** DDL for PostgreSQL 16 with mandatory Row-Level Security (`FORCE ROW LEVEL SECURITY`). */
export const POSTGRES_RLS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kv_records (
  tenant_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json JSONB NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, namespace, key)
);
ALTER TABLE kv_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE kv_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON kv_records;
CREATE POLICY tenant_isolation ON kv_records
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
`.trim();

/**
 * PostgreSQL 16 RLS StorageAdapter: wraps every operation in a tenant-scoped transaction
 * setting `app.current_tenant_id` locally (`set_config(..., true)`) so cross-tenant reads
 * or writes are impossible even if a query predicate is omitted.
 */
export class PostgresRlsStorageAdapter implements StorageAdapter {
  readonly backend = 'postgres-rls' as const;

  constructor(private readonly pool: PgPoolLike) {}

  private async withTenantTx<R>(tenantId: string, fn: (client: PgClientLike) => Promise<R>): Promise<R> {
    if (!tenantId.trim()) throw new Error('PostgresRlsStorageAdapter requires a non-empty tenantId');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      throw err;
    } finally {
      client.release?.();
    }
  }

  async get<T = unknown>(tenantId: string, namespace: string, key: string): Promise<StorageRecord<T> | null> {
    return this.withTenantTx(tenantId, async (client) => {
      const res = await client.query<{ value_json: T; updated_at: string | number }>(
        'SELECT value_json, updated_at FROM kv_records WHERE tenant_id = $1 AND namespace = $2 AND key = $3',
        [tenantId, namespace, key]
      );
      const row = res.rows[0];
      if (!row) return null;
      return { tenantId, namespace, key, value: row.value_json, updatedAt: Number(row.updated_at) };
    });
  }

  async put<T = unknown>(tenantId: string, namespace: string, key: string, value: T): Promise<StorageRecord<T>> {
    const updatedAt = Date.now();
    return this.withTenantTx(tenantId, async (client) => {
      await client.query(
        `INSERT INTO kv_records (tenant_id, namespace, key, value_json, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (tenant_id, namespace, key)
         DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
        [tenantId, namespace, key, JSON.stringify(value), updatedAt]
      );
      return { tenantId, namespace, key, value, updatedAt };
    });
  }

  async delete(tenantId: string, namespace: string, key: string): Promise<boolean> {
    return this.withTenantTx(tenantId, async (client) => {
      const res = await client.query(
        'DELETE FROM kv_records WHERE tenant_id = $1 AND namespace = $2 AND key = $3',
        [tenantId, namespace, key]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async list<T = unknown>(
    tenantId: string,
    namespace: string,
    options: StorageListOptions = {}
  ): Promise<StorageRecord<T>[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));
    return this.withTenantTx(tenantId, async (client) => {
      const res = options.prefix
        ? await client.query<{ key: string; value_json: T; updated_at: string | number }>(
            `SELECT key, value_json, updated_at FROM kv_records
             WHERE tenant_id = $1 AND namespace = $2 AND key LIKE $3
             ORDER BY updated_at DESC LIMIT $4`,
            [tenantId, namespace, `${options.prefix}%`, limit]
          )
        : await client.query<{ key: string; value_json: T; updated_at: string | number }>(
            `SELECT key, value_json, updated_at FROM kv_records
             WHERE tenant_id = $1 AND namespace = $2
             ORDER BY updated_at DESC LIMIT $3`,
            [tenantId, namespace, limit]
          );
      return res.rows.map((r) => ({
        tenantId,
        namespace,
        key: r.key,
        value: r.value_json,
        updatedAt: Number(r.updated_at),
      }));
    });
  }

  async close(): Promise<void> {
    await this.pool.end?.();
  }
}
