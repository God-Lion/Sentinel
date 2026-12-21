/**
 * Atomic server PID + instance lease management (`<dbDir>/server.lease.json`).
 *
 * Replaces fragile `pkill -f` process reaping with deterministic single-owner
 * lease files verified by PID liveness and instanceId ownership.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { getDbDir } from '../utils/sqlite_file.js';

const LOCK_STALE_MS = 30_000;

function isLockStale(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { pid?: number; createdAtMs?: number };
      if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) return true;
      if (typeof parsed.createdAtMs === 'number' && Date.now() - parsed.createdAtMs > LOCK_STALE_MS) return true;
      return false;
    }
  } catch {
    // Unparseable or partially written lockfile; fall back to mtime check
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

function acquireLockFile(lockPath: string, force?: boolean): number | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${JSON.stringify({ pid: process.pid, createdAtMs: Date.now() })}\n`, 'utf8');
      return fd;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      if (attempt === 0 && (force || isLockStale(lockPath))) {
        try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
        continue;
      }
      if (force) return undefined;
      throw new Error(`Concurrent lease acquisition in progress (${lockPath})`);
    }
  }
  return undefined;
}

export interface ServerLease {
  pid: number;
  port: number;
  instanceId: string;
  startedAt: string;
  processStartMs?: number;
  hostname?: string;
  dbDir: string;
  command?: string;
  /** Optional lease TTL in ms; when expired, startup sweeps treat the lease as stale even if PID was recycled. */
  ttlMs?: number;
  expiresAtMs?: number;
  /** Persistent drain state written before SIGTERM / self-upgrade reload to avoid racing lease teardown. */
  state?: 'active' | 'draining';
  drainingSince?: string;
  drainReason?: string;
  handoffToPid?: number;
}

export interface LeaseInspection {
  leasePath: string;
  lease: ServerLease | null;
  alive: boolean;
  stale: boolean;
}

export function resolveLeaseFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIPELINE_LEASE_FILE?.trim() || join(getDbDir(env), 'server.lease.json');
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but belongs to another user/privilege level
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function readServerLease(env: NodeJS.ProcessEnv = process.env): LeaseInspection {
  const leasePath = resolveLeaseFile(env);
  if (!existsSync(leasePath)) {
    return { leasePath, lease: null, alive: false, stale: false };
  }
  try {
    const parsed = JSON.parse(readFileSync(leasePath, 'utf8')) as Partial<ServerLease>;
    if (typeof parsed.pid !== 'number' || typeof parsed.port !== 'number' || typeof parsed.instanceId !== 'string') {
      return { leasePath, lease: null, alive: false, stale: true };
    }
    const lease: ServerLease = {
      pid: parsed.pid,
      port: parsed.port,
      instanceId: parsed.instanceId,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date(0).toISOString(),
      dbDir: typeof parsed.dbDir === 'string' ? parsed.dbDir : getDbDir(env),
      ...(typeof parsed.command === 'string' ? { command: parsed.command } : {}),
      ...(typeof parsed.ttlMs === 'number' ? { ttlMs: parsed.ttlMs } : {}),
      ...(typeof parsed.expiresAtMs === 'number' ? { expiresAtMs: parsed.expiresAtMs } : {}),
      ...(parsed.state === 'active' || parsed.state === 'draining' ? { state: parsed.state } : {}),
      ...(typeof parsed.drainingSince === 'string' ? { drainingSince: parsed.drainingSince } : {}),
      ...(typeof parsed.drainReason === 'string' ? { drainReason: parsed.drainReason } : {}),
      ...(typeof parsed.handoffToPid === 'number' ? { handoffToPid: parsed.handoffToPid } : {}),
    };
    const expired = typeof lease.expiresAtMs === 'number' && Date.now() >= lease.expiresAtMs;
    const alive = !expired && isProcessAlive(lease.pid);
    return { leasePath, lease, alive, stale: !alive };
  } catch {
    return { leasePath, lease: null, alive: false, stale: true };
  }
}

export function acquireServerLease(
  opts: { port: number; pid?: number; instanceId?: string; command?: string; force?: boolean; ttlMs?: number },
  env: NodeJS.ProcessEnv = process.env
): ServerLease {
  const inspection = readServerLease(env);
  if (inspection.lease && inspection.alive && inspection.lease.pid !== (opts.pid ?? process.pid) && !opts.force) {
    throw new Error(
      `Server lease already held by live PID ${inspection.lease.pid} on port ${inspection.lease.port} (${inspection.leasePath})`
    );
  }

  const now = Date.now();
  const lease: ServerLease = {
    pid: opts.pid ?? process.pid,
    port: opts.port,
    instanceId: opts.instanceId ?? randomUUID(),
    startedAt: new Date(now).toISOString(),
    processStartMs: now - Math.floor(process.uptime() * 1000),
    hostname: hostname(),
    dbDir: getDbDir(env),
    ...(opts.command ? { command: opts.command } : {}),
    ...(typeof opts.ttlMs === 'number' && opts.ttlMs > 0 ? { ttlMs: opts.ttlMs, expiresAtMs: now + opts.ttlMs } : {}),
  };

  mkdirSync(dirname(inspection.leasePath), { recursive: true });
  const lockPath = `${inspection.leasePath}.lock`;
  const lockFd = acquireLockFile(lockPath, opts.force);
  try {
    const tmpPath = `${inspection.leasePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(lease, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, inspection.leasePath);
    return lease;
  } finally {
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch { /* ignore */ }
      try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

export function releaseServerLease(instanceId?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const inspection = readServerLease(env);
  if (!existsSync(inspection.leasePath)) return false;
  if (instanceId && inspection.lease && inspection.lease.instanceId !== instanceId) {
    return false;
  }
  try {
    rmSync(inspection.leasePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomically marks the current server lease as `draining` before SIGTERM/exit so
 * supervisors pause new assignments instead of racing a teardown or self-upgrade reload.
 * Returns `null` if no lease exists or if `instanceId` does not match the current owner.
 */
export function markServerLeaseDraining(
  opts: { instanceId?: string; reason?: string; handoffToPid?: number; graceMs?: number } = {},
  env: NodeJS.ProcessEnv = process.env
): ServerLease | null {
  const inspection = readServerLease(env);
  if (!inspection.lease) return null;
  if (opts.instanceId && inspection.lease.instanceId !== opts.instanceId) {
    return null;
  }

  const now = Date.now();
  const updated: ServerLease = {
    ...inspection.lease,
    state: 'draining',
    drainingSince: inspection.lease.drainingSince ?? new Date(now).toISOString(),
    ...(opts.reason ? { drainReason: opts.reason } : {}),
    ...(typeof opts.handoffToPid === 'number' ? { handoffToPid: opts.handoffToPid } : {}),
    ...(typeof opts.graceMs === 'number' && opts.graceMs > 0
      ? { expiresAtMs: Math.max(inspection.lease.expiresAtMs ?? 0, now + opts.graceMs) }
      : {}),
  };

  mkdirSync(dirname(inspection.leasePath), { recursive: true });
  const lockPath = `${inspection.leasePath}.lock`;
  const lockFd = acquireLockFile(lockPath);
  try {
    const tmpPath = `${inspection.leasePath}.${process.pid}.${now}.drain.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, inspection.leasePath);
    return updated;
  } finally {
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch { /* ignore */ }
      try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

/** Startup sweep: removes a stale or expired server lease file so crashed Colab/daemon runs never block respawn. */
export function sweepStaleServerLease(env: NodeJS.ProcessEnv = process.env): { swept: boolean; leasePath: string } {
  const inspection = readServerLease(env);
  if (!inspection.stale || !existsSync(inspection.leasePath)) {
    return { swept: false, leasePath: inspection.leasePath };
  }
  try {
    rmSync(inspection.leasePath, { force: true });
    return { swept: true, leasePath: inspection.leasePath };
  } catch {
    return { swept: false, leasePath: inspection.leasePath };
  }
}
