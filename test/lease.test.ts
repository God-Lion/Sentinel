import { afterEach, describe, expect, it } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { ScheduleStore } from '../src/core/scheduler/index.js';
import { instanceId, leaseFromEnv, redisLease, sqlLease, type RedisLike } from '../src/core/utils/lease.js';

describe('a lease kept in the store', () => {
  const stores: Array<{ close(): void }> = [];
  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
  });
  const board = () => {
    const s = new BoardStore(':memory:');
    stores.push(s);
    return s;
  };

  it('is held by one owner at a time, renewed by the holder, and taken over once it has run out', () => {
    const lease = board().leases();
    expect(lease.acquire('job', 'a', 1000, 0)).toBe(true);
    expect(lease.acquire('job', 'b', 1000, 500)).toBe(false);
    // the holder renews, which moves the expiry
    expect(lease.acquire('job', 'a', 1000, 900)).toBe(true);
    expect(lease.acquire('job', 'b', 1000, 1800)).toBe(false);
    // it has run out (at 1900): another takes over, and the old holder is then locked out
    expect(lease.acquire('job', 'b', 1000, 1900)).toBe(true);
    expect(lease.acquire('job', 'a', 1000, 2000)).toBe(false);
  });

  it('answers at once for SQLite, so a server that takes over can act in the same tick', () => {
    const answer = board().leases().acquire('job', 'a', 1000, 0);
    expect(typeof answer).toBe('boolean');
  });

  it('is given up only by its owner', () => {
    const lease = board().leases();
    lease.acquire('job', 'a', 10_000, 0);
    lease.release('job', 'b');
    expect(lease.acquire('job', 'b', 10_000, 1)).toBe(false);
    lease.release('job', 'a');
    expect(lease.acquire('job', 'b', 10_000, 2)).toBe(true);
  });

  it('keeps different jobs apart', () => {
    const lease = board().leases();
    expect(lease.acquire('autopilot', 'a', 1000, 0)).toBe(true);
    expect(lease.acquire('scheduler', 'b', 1000, 0)).toBe(true);
  });

  it('belongs to its own store: two boards in one process (two tests, two checkouts) never meet', () => {
    const one = board();
    const two = board();
    expect(one.acquireLease('server-1', 0, 60_000)).toBe(true);
    // this used to be one global Redis key, so the second board found it taken
    expect(two.acquireLease('server-2', 0, 60_000)).toBe(true);
    expect(one.acquireLease('server-2', 1, 60_000)).toBe(false);
  });

  it('is shared by servers that open the same file', async () => {
    const dir = await (await import('node:fs/promises')).mkdtemp((await import('node:path')).join((await import('node:os')).tmpdir(), 'lease-'));
    const file = (await import('node:path')).join(dir, 'board.db');
    const first = new BoardStore(file);
    const second = new BoardStore(file);
    try {
      expect(first.acquireLease('server-1', 0, 60_000)).toBe(true);
      expect(second.acquireLease('server-2', 1000, 60_000)).toBe(false);
      first.releaseLease('server-1');
      expect(second.acquireLease('server-2', 1000, 60_000)).toBe(true);
    } finally {
      first.close();
      second.close();
      await (await import('node:fs/promises')).rm(dir, { recursive: true, force: true });
    }
  });

  it('is also kept by the schedule store, apart from the board\'s', () => {
    const schedules = new ScheduleStore(':memory:');
    const b = board();
    try {
      expect(schedules.acquireLease('a', 0, 1000)).toBe(true);
      expect(schedules.acquireLease('b', 1, 1000)).toBe(false);
      expect(b.acquireLease('b', 1, 1000)).toBe(true);
    } finally {
      schedules.close();
    }
  });

  it('is what sqlLease wraps, looked up on each call', () => {
    let calls = 0;
    const s = board();
    const lease = sqlLease(() => {
      calls++;
      return (s as any).db;
    });
    lease.acquire('x', 'a', 10, 0);
    lease.release('x', 'a');
    expect(calls).toBe(2);
  });
});

/** An in-memory stand-in for the parts of Redis the lease uses, with a clock the test moves. */
function fakeRedis(clock: { now: number }): RedisLike & { keys: Map<string, { value: string; expires: number }>; quit: () => Promise<void>; quits: number } {
  const keys = new Map<string, { value: string; expires: number }>();
  const live = (key: string) => {
    const e = keys.get(key);
    if (e && e.expires <= clock.now) keys.delete(key);
    return keys.get(key);
  };
  const fake: any = {
    keys,
    quits: 0,
    async set(key: string, value: string, _px: 'PX', ttl: number, _nx: 'NX') {
      if (live(key)) return null;
      keys.set(key, { value, expires: clock.now + ttl });
      return 'OK';
    },
    async get(key: string) {
      return live(key)?.value ?? null;
    },
    async pexpire(key: string, ttl: number) {
      const e = live(key);
      if (!e) return 0;
      e.expires = clock.now + ttl;
      return 1;
    },
    async eval(script: string, _n: number, key: string, owner: string, ttl?: string) {
      const e = live(key);
      if (e?.value !== owner) return 0;
      if (script.includes('pexpire')) {
        e.expires = clock.now + Number(ttl ?? 0);
        return 1;
      }
      keys.delete(key);
      return 1;
    },
    async quit() {
      fake.quits++;
    },
  };
  return fake;
}

describe('a lease kept in Redis (servers on different machines)', () => {
  it('is held by one owner, renewed by the holder, and free once it expires', async () => {
    const clock = { now: 0 };
    const redis = fakeRedis(clock);
    const lease = redisLease(() => redis, 'test');
    expect(await lease.acquire('job', 'a', 1000, 0)).toBe(true);
    expect(await lease.acquire('job', 'b', 1000, 0)).toBe(false);
    clock.now = 900;
    expect(await lease.acquire('job', 'a', 1000, 0)).toBe(true); // renewed to 1900
    clock.now = 1800;
    expect(await lease.acquire('job', 'b', 1000, 0)).toBe(false);
    clock.now = 1900;
    expect(await lease.acquire('job', 'b', 1000, 0)).toBe(true);
  });

  it('is released only by its owner: a late release must not remove another server\'s lease', async () => {
    const redis = fakeRedis({ now: 0 });
    const lease = redisLease(() => redis, 'test');
    await lease.acquire('job', 'a', 1000, 0);
    await lease.release('job', 'b');
    expect(redis.keys.size).toBe(1);
    await lease.release('job', 'a');
    expect(redis.keys.size).toBe(0);
  });

  it('puts every key under a prefix naming the checkout, so two projects on one Redis do not meet', async () => {
    const redis = fakeRedis({ now: 0 });
    await redisLease(() => redis).acquire('job', 'a', 1000, 0);
    expect([...redis.keys.keys()][0]).toBe(`pipeline:${instanceId()}:lease:job`);
    expect(instanceId('/a/project')).not.toBe(instanceId('/b/project'));
    expect(instanceId('/a/project')).toBe(instanceId('/a/project'));
  });

  it('connects only when first used, and lets go of the connection on close', async () => {
    const redis = fakeRedis({ now: 0 });
    let connected = 0;
    const lease = redisLease(() => (connected++, redis), 'test');
    expect(connected).toBe(0);
    await lease.acquire('job', 'a', 1000, 0);
    await lease.acquire('job', 'a', 1000, 0);
    expect(connected).toBe(1);
    await lease.close();
    expect(redis.quits).toBe(1);
  });

  it('is chosen by PIPELINE_LEASE=redis, and never otherwise', () => {
    const local = sqlLease(() => { throw new Error('unused'); });
    expect(leaseFromEnv(local, {})).toBe(local);
    expect(leaseFromEnv(local, { PIPELINE_LEASE: 'sqlite' } as any)).toBe(local);
    expect(leaseFromEnv(local, { PIPELINE_LEASE: 'redis' } as any)).not.toBe(local);
  });
});

describe('Autopilot and the scheduler without Redis', () => {
  it('lead from the store\'s own lease: two of them on separate stores both lead, on one store only one does', async () => {
    const { Autopilot } = await import('../src/core/board/autopilot.js');
    const { BoardService } = await import('../src/core/board/service.js');
    const make = (store: BoardStore) => {
      const board = new BoardService({ store, launcher: { launch: async () => ({ events: [] }) } as any });
      return new Autopilot({ board, store, launcher: {} as any, tickMs: 1e9, followUpMs: 1e9, log: () => undefined, now: () => 1000 });
    };
    const s1 = new BoardStore(':memory:');
    const s2 = new BoardStore(':memory:');
    try {
      const a = make(s1);
      const b = make(s2);
      await a.tick();
      await b.tick();
      expect(a.status().active).toBe(true);
      expect(b.status().active).toBe(true);

      const c = make(s1);
      await c.tick();
      expect(c.status().active).toBe(false);
      a.stop();
      b.stop();
      c.stop();
    } finally {
      s1.close();
      s2.close();
    }
  });
});
