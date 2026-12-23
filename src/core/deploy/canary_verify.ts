/**
 * Canary rollout verification helpers: SHA-256 release bundle checks, `/api/health` readiness,
 * optional `agentp doctor --deep` execution, and read-only SQLite/PostgreSQL deferral gate report.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { getDbDir } from '../utils/sqlite_file.js';
import { inspectSqliteStorageDirectory, type PostgresMigrationVerdict } from '../utils/storage_gate.js';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface BundleChecksumResult {
  ok: boolean;
  archivePath: string;
  expectedSha256?: string;
  actualSha256?: string;
  error?: string;
}

export function verifyBundleChecksum(archivePath: string, expectedShaOrFile: string): BundleChecksumResult {
  if (!archivePath || !existsSync(archivePath)) {
    return { ok: false, archivePath, error: `Bundle archive not found: ${archivePath}` };
  }
  try {
    if (!statSync(archivePath).isFile()) {
      return { ok: false, archivePath, error: `Bundle path is not a regular file: ${archivePath}` };
    }
  } catch (err) {
    return { ok: false, archivePath, error: `Cannot inspect bundle: ${(err as Error).message}` };
  }

  let expectedRaw = (expectedShaOrFile ?? '').trim();
  if (!expectedRaw) {
    return { ok: false, archivePath, error: 'Expected SHA-256 checksum is missing (fail closed).' };
  }
  if (existsSync(expectedRaw)) {
    try {
      const content = readFileSync(expectedRaw, 'utf8').trim();
      expectedRaw = content.split(/\r?\n/)[0]?.trim().split(/\s+/)[0] ?? '';
    } catch (err) {
      return { ok: false, archivePath, error: `Cannot read SHA-256 file: ${(err as Error).message}` };
    }
  }
  if (!SHA256_HEX_RE.test(expectedRaw)) {
    return { ok: false, archivePath, error: `Invalid SHA-256 checksum format: "${expectedRaw}".` };
  }

  const expectedSha256 = expectedRaw.toLowerCase();
  const actualSha256 = createHash('sha256').update(readFileSync(archivePath)).digest('hex').toLowerCase();
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      archivePath,
      expectedSha256,
      actualSha256,
      error: `SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}.`,
    };
  }
  return { ok: true, archivePath, expectedSha256, actualSha256 };
}

export interface HealthCheckResult {
  ok: boolean;
  url: string;
  status?: number;
  body?: Record<string, unknown>;
  error?: string;
}

export async function verifyHealthEndpoint(
  baseUrl: string,
  options: { headers?: Record<string, string>; timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<HealthCheckResult> {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/health`;
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const res = await doFetch(url, {
      headers: { 'x-pipeline-client': 'ui', ...(options.headers ?? {}) },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      const json = JSON.parse(text);
      if (json && typeof json === 'object') parsed = json as Record<string, unknown>;
    } catch {
      // Non-JSON response handled below
    }
    if (res.status !== 200) {
      return { ok: false, url, status: res.status, ...(parsed ? { body: parsed } : {}), error: `Expected HTTP 200, received ${res.status}.` };
    }
    if (!parsed || parsed.ok !== true) {
      return { ok: false, url, status: res.status, ...(parsed ? { body: parsed } : {}), error: 'Health payload missing ok: true.' };
    }
    return { ok: true, url, status: res.status, body: parsed };
  } catch (err) {
    return { ok: false, url, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface CanaryCheckItem {
  id: string;
  ok: boolean;
  detail: string;
  meta?: Record<string, unknown>;
}

export interface CanaryVerificationReport {
  ok: boolean;
  rollbackRecommended: boolean;
  checks: CanaryCheckItem[];
  storageVerdict: PostgresMigrationVerdict;
}

export interface CanaryVerificationOptions {
  bundlePath?: string;
  sha256?: string;
  requireBundle?: boolean;
  healthUrl?: string;
  healthHeaders?: Record<string, string>;
  dbDir?: string;
  doctorRunner?: () => Promise<{ ok: boolean; detail: string; meta?: Record<string, unknown> }>;
  fetchImpl?: typeof fetch;
}

export async function runCanaryVerification(options: CanaryVerificationOptions): Promise<CanaryVerificationReport> {
  const checks: CanaryCheckItem[] = [];

  if (options.bundlePath || options.requireBundle) {
    const checksum = verifyBundleChecksum(options.bundlePath ?? '', options.sha256 ?? '');
    checks.push({
      id: 'bundle_sha256',
      ok: checksum.ok,
      detail: checksum.ok ? `Bundle SHA-256 verified (${checksum.actualSha256})` : (checksum.error ?? 'Bundle verification failed'),
      meta: {
        archivePath: checksum.archivePath,
        ...(checksum.expectedSha256 ? { expectedSha256: checksum.expectedSha256 } : {}),
        ...(checksum.actualSha256 ? { actualSha256: checksum.actualSha256 } : {}),
      },
    });
  }

  if (options.healthUrl) {
    const health = await verifyHealthEndpoint(options.healthUrl, {
      headers: options.healthHeaders,
      fetchImpl: options.fetchImpl,
    });
    checks.push({
      id: 'api_health',
      ok: health.ok,
      detail: health.ok ? `Health endpoint OK at ${health.url}` : (health.error ?? 'Health check failed'),
      meta: { url: health.url, ...(health.status !== undefined ? { status: health.status } : {}) },
    });
  }

  if (options.doctorRunner) {
    try {
      const doctor = await options.doctorRunner();
      checks.push({
        id: 'agentp_doctor_deep',
        ok: doctor.ok,
        detail: doctor.detail,
        ...(doctor.meta ? { meta: doctor.meta } : {}),
      });
    } catch (err) {
      checks.push({
        id: 'agentp_doctor_deep',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const dbDir = options.dbDir ?? getDbDir();
  const storageVerdict = inspectSqliteStorageDirectory(dbDir);
  checks.push({
    id: 'storage_gate',
    ok: true,
    detail: `${storageVerdict.decision} (dbs=${storageVerdict.snapshot.dbCount}, maxWal=${storageVerdict.snapshot.maxWalSizeMb}MB)`,
    meta: {
      engine: storageVerdict.engine,
      decision: storageVerdict.decision,
      triggeredGates: storageVerdict.triggeredGates,
      dbCount: storageVerdict.snapshot.dbCount,
      maxWalSizeMb: storageVerdict.snapshot.maxWalSizeMb,
    },
  });

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    rollbackRecommended: !ok,
    checks,
    storageVerdict,
  };
}
