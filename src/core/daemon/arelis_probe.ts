/**
 * Remote Arelis Health & Metrics Probe.
 *
 * Polls a remote Arelis server over HTTPS (separate-host deployment):
 *   - GET /api/health/detailed   (DB, Redis, SeraFort JWKS, worker_queue & kill_switch_active)
 *   - GET /metrics               (optional Prometheus text scrape for key counters)
 *
 * Never connects directly to Arelis's Postgres or Redis.
 */

export interface ArelisProbeOptions {
  baseUrl: string;
  tenantId?: string;
  monitorToken?: string;
  scrapeMetrics?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ArelisMetricsSnapshot {
  workerKillSwitchBlocksTotal?: number;
  workerAuthDecisionsTotal?: number;
  scrapingErrorsTotal?: number;
  httpRequestsTotal?: number;
}

export interface ArelisProbeResult {
  reachable: boolean;
  status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY';
  httpStatus: number;
  url: string;
  checkedAt: number;
  latencyMs: number;
  database?: string;
  redis?: string;
  serafortJwks?: string;
  killSwitchActive?: boolean;
  workerQueueCounts?: Record<string, number>;
  metrics?: ArelisMetricsSnapshot;
  warnings: string[];
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 5000;

function normalizeRemoteUrl(raw: string): string {
  const parsed = new URL(raw);
  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error('ARELIS_URL must use https:// for remote servers.');
  }
  return raw.replace(/\/+$/, '');
}

function sumPrometheusCounter(text: string, metricName: string): number | undefined {
  let found = false;
  let total = 0;
  const escaped = metricName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}(?:\\{[^}]*\\})?\\s+([0-9eE.+-]+)\\s*$`, 'gm');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const val = Number(match[1]);
    if (Number.isFinite(val)) {
      total += val;
      found = true;
    }
  }
  return found ? total : undefined;
}

export function parseArelisMetrics(text: string): ArelisMetricsSnapshot {
  return {
    workerKillSwitchBlocksTotal: sumPrometheusCounter(text, 'worker_kill_switch_blocks_total'),
    workerAuthDecisionsTotal: sumPrometheusCounter(text, 'worker_auth_decisions_total'),
    scrapingErrorsTotal: sumPrometheusCounter(text, 'scraping_errors_total'),
    httpRequestsTotal: sumPrometheusCounter(text, 'http_requests_total'),
  };
}

interface ArelisHealthBody {
  status?: string;
  database?: { status?: string };
  redis?: { status?: string };
  serafort_jwks?: { status?: string };
  worker_queue?: {
    status?: string;
    kill_switch_active?: boolean;
    counts?: Record<string, number>;
  };
}

function extractArelisHealth(body: ArelisHealthBody): {
  database?: string;
  redis?: string;
  serafortJwks?: string;
  killSwitchActive: boolean;
  workerQueueCounts?: Record<string, number>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const database = body.database?.status;
  const redis = body.redis?.status;
  const serafortJwks = body.serafort_jwks?.status;
  const killSwitchActive = Boolean(body.worker_queue?.kill_switch_active);
  const workerQueueCounts = body.worker_queue?.counts;

  if (database && !['healthy', 'ok'].includes(database)) {
    warnings.push(`Arelis database status is ${database}`);
  }
  if (redis && !['healthy', 'ok', 'skipped'].includes(redis)) {
    warnings.push(`Arelis Redis status is ${redis}`);
  }
  if (serafortJwks && !['healthy', 'ok', 'skipped'].includes(serafortJwks)) {
    warnings.push(`Arelis SeraFort JWKS status is ${serafortJwks}`);
  }
  if (killSwitchActive) {
    warnings.push('Arelis worker kill-switch is ACTIVE');
  }
  if (body.status && ['degraded', 'unhealthy', 'error'].includes(body.status.toLowerCase())) {
    warnings.push(`Arelis overall health is ${body.status}`);
  }

  return { database, redis, serafortJwks, killSwitchActive, workerQueueCounts, warnings };
}

async function scrapeArelisMetrics(
  baseUrl: string,
  options: ArelisProbeOptions,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<ArelisMetricsSnapshot | undefined> {
  if (options.scrapeMetrics === false) return undefined;
  try {
    const metricsRes = await fetchImpl(`${baseUrl}/metrics`, {
      method: 'GET',
      headers: {
        accept: 'text/plain',
        ...(options.monitorToken ? { authorization: `Bearer ${options.monitorToken}` } : {}),
        ...(options.tenantId ? { 'x-tenant-id': options.tenantId } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (metricsRes.ok) {
      return parseArelisMetrics(await metricsRes.text());
    }
  } catch {
    // Metrics scrape is best-effort alongside /api/health/detailed.
  }
  return undefined;
}

/**
 * Probes a remote Arelis deployment's detailed health and Prometheus metrics.
 */
export async function probeArelis(options: ArelisProbeOptions): Promise<ArelisProbeResult> {
  const checkedAt = Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let baseUrl: string;
  try {
    baseUrl = normalizeRemoteUrl(options.baseUrl);
  } catch (err) {
    return {
      reachable: false,
      status: 'UNHEALTHY',
      httpStatus: 0,
      url: options.baseUrl,
      checkedAt,
      latencyMs: Date.now() - checkedAt,
      warnings: ['Invalid ARELIS_URL configuration'],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const targetUrl = `${baseUrl}/api/health/detailed`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.monitorToken) {
    headers.authorization = `Bearer ${options.monitorToken}`;
  }
  if (options.tenantId) {
    headers['x-tenant-id'] = options.tenantId;
  }

  try {
    const res = await fetchImpl(targetUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    const latencyMs = Date.now() - checkedAt;
    const body = (await res.json().catch(() => ({}))) as ArelisHealthBody;
    const health = extractArelisHealth(body);
    const metrics = await scrapeArelisMetrics(baseUrl, options, fetchImpl, timeoutMs);

    let status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' = 'HEALTHY';
    if (!res.ok || health.database === 'unhealthy' || health.killSwitchActive) {
      status = 'UNHEALTHY';
    } else if (health.warnings.length > 0) {
      status = 'DEGRADED';
    }

    return {
      reachable: true,
      status,
      httpStatus: res.status,
      url: targetUrl,
      checkedAt,
      latencyMs,
      database: health.database,
      redis: health.redis,
      serafortJwks: health.serafortJwks,
      killSwitchActive: health.killSwitchActive,
      workerQueueCounts: health.workerQueueCounts,
      metrics,
      warnings: health.warnings,
    };
  } catch (err) {
    return {
      reachable: false,
      status: 'UNHEALTHY',
      httpStatus: 0,
      url: targetUrl,
      checkedAt,
      latencyMs: Date.now() - checkedAt,
      warnings: ['Failed to reach remote Arelis health endpoint'],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
