/**
 * Remote SeraFort Health & Security Posture Probe.
 *
 * Polls a remote serafort-auth-service server over HTTPS (separate-host deployment):
 *   - GET /api/health/ready     (public: returns security.rlsRoles, security.redisEviction, services.redis)
 *   - GET /api/health/detailed  (optional, admin bearer token + x-tenant-id)
 *
 * Never connects directly to SeraFort's Postgres or Redis.
 */

export type PostureState = 'ok' | 'fail' | 'unknown' | 'skipped';

export interface SerafortProbeOptions {
  baseUrl: string;
  tenantId?: string;
  monitorToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SerafortProbeResult {
  reachable: boolean;
  status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY';
  httpStatus: number;
  url: string;
  checkedAt: number;
  latencyMs: number;
  security?: {
    rlsRoles: PostureState;
    redisEviction: PostureState;
  };
  redis?: string;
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
    throw new Error('SERAFORT_URL must use https:// for remote servers.');
  }
  return raw.replace(/\/+$/, '');
}

/**
 * Probes a remote SeraFort deployment's readiness and security posture.
 */
export async function probeSerafort(options: SerafortProbeOptions): Promise<SerafortProbeResult> {
  const checkedAt = Date.now();
  const warnings: string[] = [];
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
      warnings: ['Invalid SERAFORT_URL configuration'],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const useDetailed = Boolean(options.monitorToken && options.tenantId);
  const targetUrl = `${baseUrl}${useDetailed ? '/api/health/detailed' : '/api/health/ready'}`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (useDetailed) {
    headers.authorization = `Bearer ${options.monitorToken}`;
    headers['x-tenant-id'] = options.tenantId!;
  }

  try {
    const res = await fetchImpl(targetUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    const latencyMs = Date.now() - checkedAt;
    const body = (await res.json().catch(() => ({}))) as {
      security?: { rlsRoles?: PostureState; redisEviction?: PostureState };
      services?: { redis?: string };
    };

    const rlsRoles = body.security?.rlsRoles;
    const redisEviction = body.security?.redisEviction;
    const redis = body.services?.redis;

    if (rlsRoles === 'fail') warnings.push('SeraFort security.rlsRoles failed');
    if (redisEviction === 'fail') warnings.push('SeraFort security.redisEviction failed');
    if (rlsRoles === 'unknown') warnings.push('SeraFort security.rlsRoles is unknown');
    if (redisEviction === 'unknown') warnings.push('SeraFort security.redisEviction is unknown');
    if (redis && redis !== 'ok') warnings.push(`SeraFort Redis status is ${redis}`);

    let status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' = 'HEALTHY';
    if (!res.ok || rlsRoles === 'fail' || redisEviction === 'fail') {
      status = 'UNHEALTHY';
    } else if (warnings.length > 0) {
      status = 'DEGRADED';
    }

    return {
      reachable: true,
      status,
      httpStatus: res.status,
      url: targetUrl,
      checkedAt,
      latencyMs,
      security:
        rlsRoles && redisEviction ? { rlsRoles, redisEviction } : undefined,
      redis,
      warnings,
    };
  } catch (err) {
    return {
      reachable: false,
      status: 'UNHEALTHY',
      httpStatus: 0,
      url: targetUrl,
      checkedAt,
      latencyMs: Date.now() - checkedAt,
      warnings: ['Failed to reach remote SeraFort health endpoint'],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
