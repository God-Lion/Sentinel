/**
 * Environment pre-flight probes and blocked-by-environment detection for the Task Board.
 *
 * Separates infrastructure outages (database down, local server unreachable, missing CLI binary)
 * from agent/code failures and LLM provider outages so Autopilot parks blocked tasks without
 * tripping consecutive-failure shutoffs or burning retries.
 */
import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import { ServiceError } from '../server/initiative_service.js';
import type { Alerts } from './alerts.js';
import { isProviderTrouble } from './failures.js';
import type { BoardStore } from './store.js';
import type { EnvProbe } from './types.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_TIMEOUT_MS = 10_000;
const MAX_PROBES = 10;
const MS_PER_MINUTE = 60_000;

export interface EnvProbeResult {
  ok: boolean;
  failed: Array<{ label: string; reason: string }>;
  summary: string;
}

export class EnvironmentBlockedError extends Error {
  override readonly name = 'EnvironmentBlockedError';
  constructor(message: string) {
    super(message);
  }
}

export interface ProbeRunnerOptions {
  fetch?: typeof fetch;
  checkTcp?: (host: string, port: number, timeoutMs: number) => Promise<void>;
  checkCommand?: (cmd: string, args: string[], timeoutMs: number) => Promise<void>;
}

const clampTimeout = (ms: number | undefined): number => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(200, Math.floor(ms)));
};

const defaultCheckTcp = (host: string, port: number, timeoutMs: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    socket.setTimeout(timeoutMs, () => finish(new Error(`timed out after ${timeoutMs} ms`)));
    socket.once('connect', () => finish());
    socket.once('error', (err) => finish(err));
  });

const defaultCheckCommand = async (cmd: string, args: string[], timeoutMs: number): Promise<void> => {
  await execFileAsync(cmd, args, { timeout: timeoutMs, maxBuffer: 256 * 1024 });
};

const probeLabel = (probe: EnvProbe): string => {
  if (probe.label?.trim()) return probe.label.trim();
  if (probe.kind === 'tcp') return `tcp://${probe.host}:${probe.port}`;
  if (probe.kind === 'http') return probe.url;
  return [probe.command, ...(probe.args ?? [])].join(' ');
};

async function runSingleProbe(probe: EnvProbe, opts: ProbeRunnerOptions): Promise<string | null> {
  const timeoutMs = clampTimeout(probe.timeoutMs);
  try {
    if (probe.kind === 'tcp') {
      const checkTcp = opts.checkTcp ?? defaultCheckTcp;
      await checkTcp(probe.host, probe.port, timeoutMs);
      return null;
    }
    if (probe.kind === 'http') {
      const doFetch = opts.fetch ?? fetch;
      const res = await doFetch(probe.url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      if (probe.expectedStatus !== undefined) {
        if (res.status !== probe.expectedStatus) return `expected HTTP ${probe.expectedStatus}, got ${res.status}`;
      } else if (!res.ok) {
        return `HTTP ${res.status}`;
      }
      return null;
    }
    const checkCommand = opts.checkCommand ?? defaultCheckCommand;
    await checkCommand(probe.command, probe.args ?? [], timeoutMs);
    return null;
  } catch (err: any) {
    return err?.message ?? String(err);
  }
}

/** Runs all configured pre-flight environment probes concurrently and summarizes any failures. */
export async function runEnvProbes(probes: readonly EnvProbe[], opts: ProbeRunnerOptions = {}): Promise<EnvProbeResult> {
  if (probes.length === 0) return { ok: true, failed: [], summary: '' };
  const results = await Promise.all(
    probes.map(async (probe) => {
      const reason = await runSingleProbe(probe, opts);
      return reason ? { label: probeLabel(probe), reason } : null;
    })
  );
  const failed = results.filter((r): r is { label: string; reason: string } => r !== null);
  const summary = failed.length === 0 ? '' : failed.map((f) => `${f.label}: ${f.reason}`).join('; ');
  return { ok: failed.length === 0, failed, summary };
}

const ENV_BLOCK_PATTERNS = [
  /the checks could not run/i,
  /connection or missing-command error/i,
  /ECONNREFUSED\s+(?:127\.0\.0\.1|localhost|::1|\[::1\]|0\.0\.0\.0|[\w.-]+:\d+)/i,
  /ENOTFOUND\s+localhost/i,
  /could not connect to server/i,
  /database\s+["']?[\w.-]+["']?\s+does not exist/i,
  /cannot connect to the docker daemon/i,
  /docker daemon is not running/i,
  /command not found/i,
  /is not recognized as an internal or external command/i,
  /spawn\s+\S+\s+ENOENT/i,
  /no such file or directory.*(?:docker|psql|mysql|redis-server|mongod)/i,
];

const NON_ENV_ERROR_NAMES = new Set(['RunCancelledError', 'TokenBudgetExceededError', 'CostCapExceededError']);

/** Determines whether a run failed due to missing/unhealthy local infrastructure rather than task or LLM-provider failure. */
export function isEnvironmentBlocked(error: unknown, report?: unknown): { blocked: boolean; reason: string } {
  if (error instanceof EnvironmentBlockedError || (error as { name?: string })?.name === 'EnvironmentBlockedError') {
    return { blocked: true, reason: error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? 'Environment check failed') };
  }
  const errorName = (error as { name?: string })?.name;
  if (errorName && NON_ENV_ERROR_NAMES.has(errorName)) return { blocked: false, reason: '' };
  if (error !== undefined && isProviderTrouble(error)) return { blocked: false, reason: '' };

  const candidates: string[] = [];
  if (error !== undefined) {
    const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : String((error as { message?: unknown })?.message ?? '');
    if (msg) candidates.push(msg);
  }
  const rep = report as { summary?: unknown; qualityGateResult?: { findings?: unknown; summary?: unknown } } | undefined;
  if (rep) {
    if (typeof rep.summary === 'string') candidates.push(rep.summary);
    if (typeof rep.qualityGateResult?.summary === 'string') candidates.push(rep.qualityGateResult.summary);
    if (Array.isArray(rep.qualityGateResult?.findings)) {
      for (const f of rep.qualityGateResult.findings) {
        if (typeof f === 'string') candidates.push(f);
      }
    }
  }

  for (const text of candidates) {
    if (ENV_BLOCK_PATTERNS.some((re) => re.test(text))) {
      return { blocked: true, reason: text };
    }
  }
  return { blocked: false, reason: '' };
}

const POLICY_ELEVATION_PATTERNS = [
  /REQUIRE_ELEVATION/i,
  /require(?:s)?\s+human\s+elevation/i,
  /failed\s+Zero-Trust\s+risk\s+check/i,
  /protected\s+from\s+agent\s+(?:modification|shadowing)/i,
  /may\s+not\s+be\s+changed:/i,
  /POLICY_VIOLATION/i,
];

const CODE_VERIFICATION_FAIL_PATTERNS = [
  /pnpm\s+run\s+typecheck\s+FAILED/i,
  /Verification\s+failed:/i,
  /DevOps\s+test\s+or\s+build\s+suite\s+failed/i,
];

/**
 * Determines whether a run was blocked by Zero-Trust elevation or a protected-path policy rule
 * rather than broken code. Returns `blocked: false` if code verification (typecheck/tests)
 * independently failed so genuine compile/test errors are still surfaced as `failed`.
 */
export function isPolicyOrElevationBlocked(error: unknown, report?: unknown): { blocked: boolean; reason: string } {
  const candidates: string[] = [];
  if (error !== undefined) {
    const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : String((error as { message?: unknown })?.message ?? '');
    if (msg) candidates.push(msg);
  }
  const rep = report as { status?: unknown; summary?: unknown; qualityGateResult?: { findings?: unknown; summary?: unknown } } | undefined;
  if (rep?.status === 'NEEDS_HUMAN_ELEVATION') {
    return { blocked: true, reason: typeof rep.summary === 'string' && rep.summary ? rep.summary : 'Requires human elevation.' };
  }
  if (rep) {
    if (typeof rep.summary === 'string') candidates.push(rep.summary);
    if (typeof rep.qualityGateResult?.summary === 'string') candidates.push(rep.qualityGateResult.summary);
    if (Array.isArray(rep.qualityGateResult?.findings)) {
      for (const f of rep.qualityGateResult.findings) {
        if (typeof f === 'string') candidates.push(f);
      }
    }
  }

  const combined = candidates.join('\n');
  if (CODE_VERIFICATION_FAIL_PATTERNS.some((re) => re.test(combined))) {
    return { blocked: false, reason: '' };
  }
  for (const text of candidates) {
    if (POLICY_ELEVATION_PATTERNS.some((re) => re.test(text))) {
      return { blocked: true, reason: text };
    }
  }
  return { blocked: false, reason: '' };
}

function validateTcpProbe(raw: Record<string, unknown>, index: number, common: { label?: string; timeoutMs?: number }): EnvProbe {
  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  const port = Number(raw.port);
  if (!host) throw new ServiceError(400, `envProbes[${index}].host must be a non-empty string`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ServiceError(400, `envProbes[${index}].port must be an integer 1..65535`);
  return { kind: 'tcp', host, port, ...common };
}

function validateHttpProbe(raw: Record<string, unknown>, index: number, common: { label?: string; timeoutMs?: number }): EnvProbe {
  const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ServiceError(400, `envProbes[${index}].url must be a valid http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ServiceError(400, `envProbes[${index}].url must use http: or https:`);
  }
  const expectedStatus = raw.expectedStatus === undefined ? undefined : Number(raw.expectedStatus);
  if (expectedStatus !== undefined && (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599)) {
    throw new ServiceError(400, `envProbes[${index}].expectedStatus must be an HTTP status code`);
  }
  return { kind: 'http', url: parsed.toString(), ...(expectedStatus !== undefined && { expectedStatus }), ...common };
}

function validateCommandProbe(raw: Record<string, unknown>, index: number, common: { label?: string; timeoutMs?: number }): EnvProbe {
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (!command) throw new ServiceError(400, `envProbes[${index}].command must be a non-empty string`);
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== 'string'))) {
    throw new ServiceError(400, `envProbes[${index}].args must be an array of strings`);
  }
  const args = raw.args as string[] | undefined;
  return { kind: 'command', command, ...(args && { args }), ...common };
}

function validateProbe(item: unknown, index: number): EnvProbe {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new ServiceError(400, `envProbes[${index}] must be an object`);
  }
  const raw = item as Record<string, unknown>;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 120) : undefined;
  const timeoutMs = typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? Math.floor(raw.timeoutMs) : undefined;
  const common = { ...(label && { label }), ...(timeoutMs && { timeoutMs }) };

  if (raw.kind === 'tcp') return validateTcpProbe(raw, index, common);
  if (raw.kind === 'http') return validateHttpProbe(raw, index, common);
  if (raw.kind === 'command') return validateCommandProbe(raw, index, common);
  throw new ServiceError(400, `envProbes[${index}].kind must be 'tcp', 'http', or 'command'`);
}

/** Parses and validates `envProbes` from a task create/update payload. */
export function parseEnvProbes(raw: unknown): EnvProbe[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new ServiceError(400, 'envProbes must be an array');
  if (raw.length > MAX_PROBES) throw new ServiceError(400, `envProbes may contain at most ${MAX_PROBES} probe(s)`);
  if (raw.length === 0) return null;
  return raw.map((item, idx) => validateProbe(item, idx));
}

/**
 * Re-checks tasks parked in `blocked_by_env` after `envRetryMinutes` and re-queues those whose
 * environment has recovered (or whose retry budget still allows a probe-less re-check).
 */
export async function sweepBlockedTasks(
  store: BoardStore,
  alerts: Alerts | undefined,
  clock: () => number,
  log: (level: 'info' | 'warn', message: string) => void,
  runner: typeof runEnvProbes = runEnvProbes
): Promise<number> {
  const settings = store.settings();
  const retryMs = Math.max(0, settings.envRetryMinutes) * MS_PER_MINUTE;
  const now = clock();
  let requeued = 0;

  for (const task of store.list({ status: 'blocked_by_env' })) {
    const since = task.finishedAt ?? task.updatedAt;
    if (now - since < retryMs) continue;

    if (task.envProbes?.length) {
      const check = await runner(task.envProbes);
      if (check.ok) {
        const nextStatus = task.assignee ? 'todo' : 'backlog';
        store.update(task.id, { status: nextStatus, note: 'Environment probes passed; re-queued automatically.', finishedAt: now }, now);
        alerts?.resolve(`env-blocked:${task.id}`);
        log('info', `'${task.title}' (${task.id}) environment probes passed; re-queued to ${nextStatus}`);
        requeued++;
      } else {
        store.update(task.id, { note: `Waiting for environment: ${check.summary}`, finishedAt: now }, now);
      }
      continue;
    }

    const blockedRuns = store.countRunsEndedAs(task.id, 'blocked_by_env');
    if (blockedRuns < settings.maxEnvRetries) {
      const nextStatus = task.assignee ? 'todo' : 'backlog';
      store.update(
        task.id,
        { status: nextStatus, note: `Environment issue noted (${blockedRuns}/${settings.maxEnvRetries}); re-queued automatically.`, finishedAt: now },
        now
      );
      alerts?.resolve(`env-blocked:${task.id}`);
      log('info', `'${task.title}' (${task.id}) re-queued after environment block (${blockedRuns}/${settings.maxEnvRetries})`);
      requeued++;
    }
  }

  return requeued;
}
