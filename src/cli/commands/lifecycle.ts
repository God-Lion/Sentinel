/**
 * Lease-safe server lifecycle & diagnostics commands:
 *   agentp up | down | reload | status | doctor
 */
import { spawn } from 'node:child_process';
import { existsSync, openSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import {
  isProcessAlive,
  readServerLease,
  releaseServerLease,
  type LeaseInspection,
} from '../../core/server/lease.js';
import { getDbDir } from '../../core/utils/sqlite_file.js';
import { SESSION_DATABASE_ALLOWLIST } from '../../core/utils/session_export.js';
import { verifyBundleChecksum } from '../../core/deploy/canary_verify.js';
import { inspectSqliteStorageDirectory } from '../../core/utils/storage_gate.js';
import { CliApiClient, resolveApiBaseUrl } from '../client.js';
import { CliError, EXIT_CODE, type CommandHandler } from '../contracts.js';

function readNumericFlag(args: readonly string[], name: string, fallback: number): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === name && args[i + 1]) {
      const n = Number(args[i + 1]);
      if (!Number.isFinite(n) || n <= 0) {
        throw new CliError(EXIT_CODE.USAGE_ERROR, 'INVALID_FLAG', `${name} must be a positive number`);
      }
      return n;
    }
    if (a.startsWith(`${name}=`)) {
      const n = Number(a.slice(name.length + 1));
      if (!Number.isFinite(n) || n <= 0) {
        throw new CliError(EXIT_CODE.USAGE_ERROR, 'INVALID_FLAG', `${name} must be a positive number`);
      }
      return n;
    }
  }
  return fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(client: CliApiClient, timeoutMs: number, signal: AbortSignal): Promise<{ ok: boolean; status?: number; body?: unknown }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted) break;
    try {
      const res = await client.request('/api/health', { timeoutMs: 2_000, maxDrainRetries: 0, signal });
      if (res.ok) return { ok: true, status: res.status, body: res.data };
    } catch {
      // Keep polling until ready or timeout
    }
    await sleep(300);
  }
  return { ok: false };
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(150);
  }
  return !isProcessAlive(pid);
}

export const cmdStatus: CommandHandler = async (ctx) => {
  const leaseInfo: LeaseInspection = readServerLease(ctx.io.env);
  const baseUrl = resolveApiBaseUrl(ctx.flags.url, ctx.io.env);
  let apiHealth: { reachable: boolean; status?: number; data?: unknown; error?: string } = { reachable: false };

  if (!ctx.flags.local) {
    const client = new CliApiClient({
      baseUrl,
      tokenFile: ctx.flags.tokenFile,
      env: ctx.io.env,
      timeoutMs: 3_000,
      maxDrainRetries: 0,
    });
    try {
      const res = await client.request('/api/health', { signal: ctx.signal, timeoutMs: 3_000, maxDrainRetries: 0 });
      apiHealth = { reachable: res.ok, status: res.status, data: res.data };
    } catch (err) {
      apiHealth = { reachable: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const data = {
    baseUrl,
    lease: leaseInfo,
    apiHealth,
  };

  const statusLine = apiHealth.reachable
    ? `✔ API healthy at ${baseUrl}`
    : `⚠ API unreachable at ${baseUrl}${apiHealth.error ? ` (${apiHealth.error})` : ''}`;
  const leaseLine = leaseInfo.lease
    ? `  Lease: pid=${leaseInfo.lease.pid} port=${leaseInfo.lease.port} alive=${leaseInfo.alive}${leaseInfo.stale ? ' (stale)' : ''}`
    : `  Lease: none (${leaseInfo.leasePath})`;

  return {
    data,
    mode: ctx.flags.local ? 'local' : 'client',
    exitCode: apiHealth.reachable || ctx.flags.local ? EXIT_CODE.OK : EXIT_CODE.UPSTREAM_TIMEOUT,
    human: `${statusLine}\n${leaseLine}`,
  };
};

export const cmdUp: CommandHandler = async (ctx) => {
  const port = readNumericFlag(ctx.args, '--port', Number(ctx.io.env.SERVER_PORT || 8787));
  const timeoutMs = readNumericFlag(ctx.args, '--timeout-ms', 30_000);
  const isDaemon = ctx.args.includes('--daemon');
  const baseUrl = ctx.flags.url || `http://127.0.0.1:${port}`;

  const existing = readServerLease(ctx.io.env);
  if (existing.lease && existing.alive && existing.lease.port === port) {
    return {
      data: { alreadyRunning: true, pid: existing.lease.pid, port, baseUrl },
      mode: 'local',
      human: `✔ Server already running (pid=${existing.lease.pid}, port=${port})`,
    };
  }
  if (existing.stale) {
    releaseServerLease(undefined, ctx.io.env);
  }

  const entry = isDaemon ? resolve(ctx.io.cwd, 'src/core/daemon/run.ts') : resolve(ctx.io.cwd, 'src/server/index.ts');
  const tsxBin = resolve(ctx.io.cwd, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const cmd = existsSync(tsxBin) ? tsxBin : 'tsx';

  const logDir = resolve(ctx.io.cwd, 'logs');
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, 'agentp-server.log');
  const outFd = openSync(logPath, 'a');

  const child = spawn(cmd, [entry], {
    cwd: ctx.io.cwd,
    env: { ...ctx.io.env, SERVER_PORT: String(port) },
    detached: true,
    stdio: ['ignore', outFd, outFd],
    shell: process.platform === 'win32',
  });
  child.unref();

  const client = new CliApiClient({ baseUrl, tokenFile: ctx.flags.tokenFile, env: ctx.io.env });
  const health = await waitForHealth(client, timeoutMs, ctx.signal);
  if (!health.ok) {
    throw new CliError(
      EXIT_CODE.UPSTREAM_TIMEOUT,
      'START_TIMEOUT',
      `Server failed to become healthy at ${baseUrl}/api/health within ${timeoutMs}ms (see ${logPath})`
    );
  }

  const leaseAfter = readServerLease(ctx.io.env);
  return {
    data: {
      started: true,
      pid: leaseAfter.lease?.pid ?? child.pid,
      port,
      baseUrl,
      logPath,
    },
    mode: 'local',
    human: `✔ Server started and healthy at ${baseUrl} (pid=${leaseAfter.lease?.pid ?? child.pid})`,
  };
};

export const cmdDown: CommandHandler = async (ctx) => {
  const drainMs = readNumericFlag(ctx.args, '--drain-ms', 5_000);
  const force = ctx.args.includes('--force');
  const leaseInfo = readServerLease(ctx.io.env);

  if (!leaseInfo.lease) {
    return {
      data: { stopped: false, reason: 'no_lease' },
      mode: 'local',
      human: 'ℹ No active server lease found.',
    };
  }

  if (!leaseInfo.alive) {
    releaseServerLease(leaseInfo.lease.instanceId, ctx.io.env);
    return {
      data: { stopped: true, cleanedStaleLease: true, pid: leaseInfo.lease.pid },
      mode: 'local',
      human: `✔ Cleaned stale server lease (pid=${leaseInfo.lease.pid} was not running).`,
    };
  }

  const baseUrl = ctx.flags.url || `http://127.0.0.1:${leaseInfo.lease.port}`;
  let drainedViaApi = false;

  if (!force && !ctx.flags.local) {
    const client = new CliApiClient({
      baseUrl,
      tokenFile: ctx.flags.tokenFile,
      env: ctx.io.env,
      timeoutMs: 3_000,
      maxDrainRetries: 0,
    });
    try {
      const res = await client.request('/api/admin/drain', {
        method: 'POST',
        body: { drainMs },
        signal: ctx.signal,
        timeoutMs: 3_000,
        maxDrainRetries: 0,
      });
      drainedViaApi = res.ok || res.status === 202;
    } catch {
      // Fall back to direct PID SIGTERM below
    }
  }

  let exited = await waitForPidExit(leaseInfo.lease.pid, drainedViaApi ? drainMs + 1_000 : 500);
  if (!exited) {
    try {
      process.kill(leaseInfo.lease.pid, 'SIGTERM');
    } catch {
      // Process may have exited between check and signal
    }
    exited = await waitForPidExit(leaseInfo.lease.pid, drainMs);
  }
  if (!exited && force) {
    try {
      process.kill(leaseInfo.lease.pid, 'SIGKILL');
    } catch {
      // ignore
    }
    exited = await waitForPidExit(leaseInfo.lease.pid, 2_000);
  }

  if (!exited) {
    throw new CliError(
      EXIT_CODE.UPSTREAM_TIMEOUT,
      'STOP_TIMEOUT',
      `Leased server pid=${leaseInfo.lease.pid} did not exit within ${drainMs}ms (retry with --force)`
    );
  }

  releaseServerLease(leaseInfo.lease.instanceId, ctx.io.env);
  return {
    data: { stopped: true, pid: leaseInfo.lease.pid, drainedViaApi },
    mode: 'local',
    human: `✔ Stopped server pid=${leaseInfo.lease.pid}${drainedViaApi ? ' (graceful drain)' : ''}`,
  };
};

export const cmdReload: CommandHandler = async (ctx) => {
  const stopRes = await cmdDown(ctx);
  const startRes = await cmdUp(ctx);
  return {
    data: { stop: stopRes.data, start: startRes.data },
    mode: 'local',
    human: `${stopRes.human ?? ''}\n${startRes.human ?? ''}`.trim(),
  };
};

export interface DoctorCheck {
  id: string;
  ok: boolean;
  severity: 'ok' | 'warn' | 'fail';
  detail: string;
  meta?: Record<string, unknown>;
}

function readStringFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function runDeepStorageCheck(dbDir: string): DoctorCheck {
  const verdict = inspectSqliteStorageDirectory(dbDir);
  return {
    id: 'sqlite_wal_health',
    ok: true,
    severity: verdict.decision === 'keep_sqlite' ? 'ok' : 'warn',
    detail: `${verdict.decision}: ${verdict.snapshot.dbCount} db(s), maxWal=${verdict.snapshot.maxWalSizeMb}MB`,
    meta: {
      engine: verdict.engine,
      decision: verdict.decision,
      triggeredGates: verdict.triggeredGates,
      dbCount: verdict.snapshot.dbCount,
      maxWalSizeMb: verdict.snapshot.maxWalSizeMb,
    },
  };
}

function runBundleChecksumCheck(bundlePath: string, expectedSha?: string): DoctorCheck {
  const result = verifyBundleChecksum(bundlePath, expectedSha ?? '');
  return {
    id: 'bundle_checksum',
    ok: result.ok,
    severity: result.ok ? 'ok' : 'fail',
    detail: result.ok ? `Bundle SHA-256 verified (${result.actualSha256})` : (result.error ?? 'Bundle verification failed'),
    meta: {
      archivePath: result.archivePath,
      ...(result.expectedSha256 ? { expectedSha256: result.expectedSha256 } : {}),
      ...(result.actualSha256 ? { actualSha256: result.actualSha256 } : {}),
    },
  };
}

export const cmdDoctor: CommandHandler = async (ctx) => {
  const deep = ctx.args.includes('--deep');
  const checks: DoctorCheck[] = [];
  const dbDir = getDbDir(ctx.io.env);

  // 1. Node runtime
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    id: 'node_runtime',
    ok: major >= 20,
    severity: major >= 20 ? 'ok' : 'fail',
    detail: `Node ${process.version}`,
  });

  // 2. Lease check
  const leaseInfo = readServerLease(ctx.io.env);
  checks.push({
    id: 'server_lease',
    ok: !leaseInfo.stale,
    severity: leaseInfo.stale ? 'warn' : 'ok',
    detail: leaseInfo.lease
      ? leaseInfo.alive
        ? `Active lease pid=${leaseInfo.lease.pid} port=${leaseInfo.lease.port}`
        : `Stale lease pid=${leaseInfo.lease.pid} (run "agentp down" to clean)`
      : 'No active lease file',
    meta: { leasePath: leaseInfo.leasePath, alive: leaseInfo.alive, stale: leaseInfo.stale },
  });

  // 3. SQLite WAL + integrity checks (read-only)
  const dbFailures: string[] = [];
  let checkedDbs = 0;
  for (const dbName of SESSION_DATABASE_ALLOWLIST) {
    const dbPath = join(dbDir, dbName);
    if (!existsSync(dbPath)) continue;
    checkedDbs++;
    try {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const res = db.pragma('integrity_check') as Array<{ integrity_check?: string }>;
        const verdict = res[0]?.integrity_check ?? 'unknown';
        if (verdict !== 'ok') dbFailures.push(`${dbName}: ${verdict}`);
      } finally {
        db.close();
      }
    } catch (err) {
      dbFailures.push(`${dbName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  checks.push({
    id: 'sqlite_integrity',
    ok: dbFailures.length === 0,
    severity: dbFailures.length === 0 ? 'ok' : 'fail',
    detail:
      checkedDbs === 0
        ? `No session databases found in ${dbDir}`
        : dbFailures.length === 0
          ? `${checkedDbs} SQLite database(s) passed PRAGMA integrity_check`
          : `Integrity failures: ${dbFailures.join('; ')}`,
    meta: { dbDir, checkedDbs, failures: dbFailures },
  });

  // 4. API health (unless --local)
  if (!ctx.flags.local) {
    const baseUrl = resolveApiBaseUrl(ctx.flags.url, ctx.io.env);
    const client = new CliApiClient({
      baseUrl,
      tokenFile: ctx.flags.tokenFile,
      env: ctx.io.env,
      timeoutMs: 2_500,
      maxDrainRetries: 0,
    });
    try {
      const res = await client.request('/api/health', { signal: ctx.signal, timeoutMs: 2_500, maxDrainRetries: 0 });
      checks.push({
        id: 'api_health',
        ok: res.ok,
        severity: res.ok ? 'ok' : 'warn',
        detail: res.ok ? `API reachable at ${baseUrl}` : `API responded HTTP ${res.status}`,
      });
    } catch (err) {
      checks.push({
        id: 'api_health',
        ok: false,
        severity: 'warn',
        detail: `API unreachable at ${baseUrl} (${err instanceof Error ? err.message : String(err)})`,
      });
    }
  }

  // 5. Ollama reachability (when --deep or configured)
  const ollamaUrl = ctx.io.env.PRIMARY_SLM_BASE_URL || ctx.io.env.OLLAMA_HOST;
  if (deep || (ollamaUrl && /:11434/.test(ollamaUrl))) {
    const target = (ollamaUrl || 'http://127.0.0.1:11434').replace(/\/v1\/?$/, '').replace(/\/+$/, '');
    try {
      const res = await fetch(`${target}/api/tags`, { signal: AbortSignal.timeout(2_500) });
      checks.push({
        id: 'ollama_health',
        ok: res.ok,
        severity: res.ok ? 'ok' : 'warn',
        detail: res.ok ? `Ollama reachable at ${target}` : `Ollama responded HTTP ${res.status}`,
      });
    } catch (err) {
      checks.push({
        id: 'ollama_health',
        ok: false,
        severity: 'warn',
        detail: `Ollama unreachable at ${target} (${err instanceof Error ? err.message : String(err)})`,
      });
    }
  }

  // 6. Deep storage gate + optional release bundle SHA-256 check
  if (deep) {
    checks.push(runDeepStorageCheck(dbDir));
    const bundlePath = readStringFlag(ctx.args, '--bundle');
    if (bundlePath) {
      checks.push(runBundleChecksumCheck(bundlePath, readStringFlag(ctx.args, '--sha256')));
    }
  }

  const hasFailure = checks.some((c) => c.severity === 'fail');
  const humanLines = checks.map((c) => {
    const icon = c.severity === 'ok' ? '✔' : c.severity === 'warn' ? '⚠' : '✖';
    return `${icon} [${c.id}] ${c.detail}`;
  });

  return {
    data: { healthy: !hasFailure, checks },
    mode: ctx.flags.local ? 'local' : 'client',
    exitCode: hasFailure ? EXIT_CODE.GATE_OR_ROLLBACK : EXIT_CODE.OK,
    human: humanLines.join('\n'),
  };
};
