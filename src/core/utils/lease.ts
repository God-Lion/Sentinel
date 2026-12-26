/**
 * Leader leases: which one of several servers sharing a database does a job (runs Autopilot, fires schedules).
 *
 * The lease lives in the SQLite file of the thing it protects (the board's, the schedule store's), so the servers that could fight
 * over it are exactly the ones sharing that file, nothing outside the process is needed, and a test with its own in-memory store
 * has its own lease. Time is passed in, so a lease expires by the same clock the caller (or a test) uses.
 *
 * Redis is an option for servers on different machines (`PIPELINE_LEASE=redis`, `REDIS_URL`); its keys carry an instance prefix,
 * so two checkouts on one Redis do not take each other's leases. It used to be the only choice, on one global key per job.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

export interface FencedLeaseResult {
  acquired: boolean;
  /** Monotonic fencing epoch; increments whenever a new owner takes over the lease. */
  epoch: number;
  /** Stable identifier combining lease name, epoch, and owner (`<name>:<epoch>:<owner>`). */
  leaseId: string;
}

export class StaleEpochError extends Error {
  readonly code = 'STALE_EPOCH';
  constructor(
    readonly leaseName: string,
    readonly expectedEpoch: number,
    readonly currentEpoch: number
  ) {
    super(`Stale epoch for '${leaseName}': expected ${expectedEpoch}, current is ${currentEpoch}`);
    this.name = 'StaleEpochError';
  }
}

export interface LeaseBackend {
  /**
   * Takes the lease, or renews it when `owner` already holds it. True when `owner` holds it after the call. A SQLite lease answers
   * at once (so a server that takes it over can act in the same tick, and a test needs no waiting); Redis answers with a promise.
   */
  acquire(name: string, owner: string, ttlMs: number, now: number): boolean | Promise<boolean>;
  /** Takes or renews the lease and returns a monotonic fencing epoch + leaseId. */
  acquireFenced?(name: string, owner: string, ttlMs: number, now: number): FencedLeaseResult | Promise<FencedLeaseResult>;
  /** Gives it up, if `owner` holds it. */
  release(name: string, owner: string): void | Promise<void>;
  /** Lets go of what the backend holds open (a connection). */
  close(): Promise<void>;
}

export const LEASE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS leases (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 1
  );
`;

const EPOCH_CHECKED_DBS = new WeakSet<Database.Database>();

function ensureLeaseEpochColumn(db: Database.Database): void {
  if (EPOCH_CHECKED_DBS.has(db)) return;
  const cols = db.prepare('PRAGMA table_info(leases)').all() as Array<{ name: string }>;
  if (cols.length > 0) {
    if (!cols.some((c) => c.name === 'epoch')) {
      db.exec('ALTER TABLE leases ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1');
    }
    EPOCH_CHECKED_DBS.add(db);
  }
}

/** One immediate transaction does the check, take, and epoch read so two servers cannot race. */
export function acquireSqlLeaseFenced(
  db: Database.Database,
  name: string,
  owner: string,
  ttlMs: number,
  now: number
): FencedLeaseResult {
  ensureLeaseEpochColumn(db);
  const tx = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO leases (name, owner, expires_at, epoch) VALUES (?, ?, ?, 1)
         ON CONFLICT (name) DO UPDATE SET
           epoch = CASE WHEN leases.owner = excluded.owner THEN leases.epoch ELSE leases.epoch + 1 END,
           owner = excluded.owner,
           expires_at = excluded.expires_at
         WHERE leases.owner = excluded.owner OR leases.expires_at <= ?`
      )
      .run(name, owner, now + ttlMs, now);
    const row = db.prepare('SELECT owner, epoch FROM leases WHERE name = ?').get(name) as
      | { owner: string; epoch: number }
      | undefined;
    const epoch = row?.epoch ?? 1;
    return {
      acquired: result.changes > 0,
      epoch,
      leaseId: `${name}:${epoch}:${row?.owner ?? owner}`,
    };
  });
  return tx.immediate();
}

/** Asserts that `expectedEpoch` has not been superseded by a newer owner on `name`. Throws `StaleEpochError` when fenced. */
export function assertSqlLeaseEpoch(db: Database.Database, name: string, expectedEpoch: number): void {
  ensureLeaseEpochColumn(db);
  const row = db.prepare('SELECT epoch FROM leases WHERE name = ?').get(name) as { epoch: number } | undefined;
  if (row && row.epoch > expectedEpoch) {
    throw new StaleEpochError(name, expectedEpoch, row.epoch);
  }
}

/** One statement does the check and the take, so two servers cannot both win. */
export function acquireSqlLease(db: Database.Database, name: string, owner: string, ttlMs: number, now: number): boolean {
  return acquireSqlLeaseFenced(db, name, owner, ttlMs, now).acquired;
}

export function releaseSqlLease(db: Database.Database, name: string, owner: string): void {
  db.prepare('DELETE FROM leases WHERE name = ? AND owner = ?').run(name, owner);
}

/** A lease kept in a SQLite database (`db` is looked up on every call, so a store that opens its file lazily works). */
export function sqlLease(db: () => Database.Database): LeaseBackend {
  return {
    acquire(name, owner, ttlMs, now) {
      return acquireSqlLease(db(), name, owner, ttlMs, now);
    },
    acquireFenced(name, owner, ttlMs, now) {
      return acquireSqlLeaseFenced(db(), name, owner, ttlMs, now);
    },
    release(name, owner) {
      releaseSqlLease(db(), name, owner);
    },
    async close() {},
  };
}

/** The part of ioredis the lease uses, so it can be faked. */
export interface RedisLike {
  set(key: string, value: string, mode: 'PX', ttl: number, flag: 'NX'): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
  pexpire(key: string, ttl: number): Promise<number>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
}

/** Deletes the key only when this owner still holds it: a plain DEL could remove a lease another server has since taken. */
const RELEASE_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const RENEW_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

const ACQUIRE_FENCED_SCRIPT = `
local cur = redis.call('get', KEYS[1])
if not cur then
  redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2])
  local epoch = redis.call('incr', KEYS[2])
  return {1, epoch, ARGV[1]}
elseif cur == ARGV[1] then
  redis.call('pexpire', KEYS[1], ARGV[2])
  local epoch = tonumber(redis.call('get', KEYS[2]) or '1')
  return {1, epoch, ARGV[1]}
else
  local epoch = tonumber(redis.call('get', KEYS[2]) or '1')
  return {0, epoch, cur}
end
`;

/** Names this checkout, so leases of two projects on one Redis do not meet. */
export const instanceId = (cwd: string = process.cwd()): string => createHash('sha1').update(cwd).digest('hex').slice(0, 8);

export function redisLease(connect: () => Promise<RedisLike> | RedisLike, prefix: string = `pipeline:${instanceId()}:lease`): LeaseBackend {
  let client: RedisLike | null = null;
  const redis = async () => (client ??= await connect());
  return {
    async acquire(name, owner, ttlMs) {
      const key = `${prefix}:${name}`;
      const r = await redis();
      if ((await r.set(key, owner, 'PX', ttlMs, 'NX')) === 'OK') return true;
      const renewed = await r.eval(RENEW_SCRIPT, 1, key, owner, String(ttlMs));
      return renewed === 1;
    },
    async acquireFenced(name, owner, ttlMs) {
      const key = `${prefix}:${name}`;
      const r = await redis();
      const raw = (await r.eval(ACQUIRE_FENCED_SCRIPT, 2, key, `${key}:epoch`, owner, String(ttlMs))) as [number, number, string];
      const acquired = Number(raw?.[0]) === 1;
      const epoch = Number(raw?.[1]) || 1;
      const holder = String(raw?.[2] ?? owner);
      return { acquired, epoch, leaseId: `${name}:${epoch}:${holder}` };
    },
    async release(name, owner) {
      await (await redis()).eval(RELEASE_SCRIPT, 1, `${prefix}:${name}`, owner);
    },
    async close() {
      const c = client;
      client = null;
      await c?.quit().catch(() => undefined);
    },
  };
}

/**
 * Where a store's lease is kept: its own file unless `PIPELINE_LEASE=redis`. Redis is only loaded when asked for, so a setup without
 * it never opens a connection to a server that is not there.
 * Fails closed on Redis outage by default; set `PIPELINE_LEASE_FALLBACK=1` to opt in to local SQLite fallback.
 */
export function leaseFromEnv(local: LeaseBackend, env: NodeJS.ProcessEnv = process.env): LeaseBackend {
  if (env.PIPELINE_LEASE?.trim().toLowerCase() !== 'redis') return local;
  const allowFallback = /^(1|true|yes|on)$/i.test(env.PIPELINE_LEASE_FALLBACK?.trim() ?? '');
  let lastErrorAt = 0;
  const logRedisErr = (err: unknown) => {
    const now = Date.now();
    if (now - lastErrorAt >= 30_000) {
      lastErrorAt = now;
      console.warn(`[lease:redis] connection error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const remote = redisLease(async () => {
    const { default: Redis } = await import('ioredis');
    const client = new Redis(env.REDIS_URL || 'redis://localhost:6379');
    client.on('error', logRedisErr);
    return client as unknown as RedisLike;
  }, env.PIPELINE_LEASE_PREFIX?.trim() || undefined);
  if (!allowFallback) return remote;
  return {
    async acquire(name, owner, ttlMs, now) {
      try {
        return await remote.acquire(name, owner, ttlMs, now);
      } catch (err) {
        logRedisErr(err);
        return local.acquire(name, owner, ttlMs, now);
      }
    },
    async acquireFenced(name, owner, ttlMs, now) {
      try {
        return await remote.acquireFenced!(name, owner, ttlMs, now);
      } catch (err) {
        logRedisErr(err);
        return local.acquireFenced
          ? local.acquireFenced(name, owner, ttlMs, now)
          : { acquired: await local.acquire(name, owner, ttlMs, now), epoch: 1, leaseId: `${name}:1:${owner}` };
      }
    },
    async release(name, owner) {
      try {
        await remote.release(name, owner);
      } catch (err) {
        logRedisErr(err);
        await local.release(name, owner);
      }
    },
    close: () => remote.close(),
  };
}
