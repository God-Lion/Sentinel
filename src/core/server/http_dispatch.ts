/**
 * Focused HTTP request pipeline for `createServer`: origin/auth guard, tenant binding,
 * rate limiting, API handler dispatch, custom route dispatch, and structured error mapping.
 */
import type http from 'node:http';
import { isLocalRequest } from './local_origin.js';
import { defaultRateLimiter } from './rate_limiter.js';
import { runWithTenant } from '../tenancy/tenant_context.js';
import { PIPELINE_DEFAULT_TENANT_ID } from '../config/env.js';
import { dispatchCustomRoute } from './routes/index.js';
import { API_HANDLERS, APP_HEADER, NEXT, type ApiContext, type ApiDeps } from './api/index.js';
import type { ApiAuthenticator, ApiPrincipal } from './api_auth.js';
import type { AppDirectory, HostedApp } from './app_directory.js';
import type { ChannelGateway } from '../channels/gateway.js';
import { ServiceError } from './initiative_service.js';

export interface DrainController {
  readonly draining: boolean;
  readonly drainingSince: number | null;
  readonly activeRequests: number;
  readonly activeStreams: number;
  readonly startedAt: number;
  trackRequestStart(): void;
  trackRequestEnd(): void;
  /** Registers a long-lived stream (SSE/WS) to be closed immediately when drain begins without stalling `activeRequests`. */
  registerStream(closeFn: () => void): () => void;
  beginDrain(drainMs?: number): { draining: boolean; activeRequests: number; activeStreams: number; drainMs: number; drainingSince: number };
}

const SERVER_DRAIN_CONTROLLERS = new WeakMap<http.Server, DrainController>();

export function attachServerDrainController(server: http.Server, controller: DrainController): DrainController {
  SERVER_DRAIN_CONTROLLERS.set(server, controller);
  return controller;
}

export function getServerDrainController(server: http.Server): DrainController | undefined {
  return SERVER_DRAIN_CONTROLLERS.get(server);
}

export function createDrainController(
  onDrainReady?: (drainMs: number) => void,
  onDrainStart?: (drainMs: number) => void
): DrainController {
  let draining = false;
  let drainingSince: number | null = null;
  let activeRequests = 0;
  const activeStreamClosers = new Set<() => void>();
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let drainNotified = false;
  let requestedDrainMs = 5_000;
  const startedAt = Date.now();

  const notifyOnce = () => {
    if (drainNotified) return;
    drainNotified = true;
    if (drainTimer) clearTimeout(drainTimer);
    onDrainReady?.(requestedDrainMs);
  };

  return {
    get draining() { return draining; },
    get drainingSince() { return drainingSince; },
    get activeRequests() { return activeRequests; },
    get activeStreams() { return activeStreamClosers.size; },
    get startedAt() { return startedAt; },
    trackRequestStart() {
      activeRequests++;
    },
    trackRequestEnd() {
      activeRequests = Math.max(0, activeRequests - 1);
      if (draining && activeRequests === 0) {
        notifyOnce();
      }
    },
    registerStream(closeFn: () => void) {
      if (draining) {
        try {
          closeFn();
        } catch {}
        return () => {};
      }
      activeStreamClosers.add(closeFn);
      return () => {
        activeStreamClosers.delete(closeFn);
      };
    },
    beginDrain(drainMs = 5_000) {
      const wasDraining = draining;
      draining = true;
      if (drainingSince === null) drainingSince = Date.now();
      const clampedMs = Math.max(100, Math.min(60_000, Number.isFinite(drainMs) ? drainMs : 5_000));
      requestedDrainMs = clampedMs;
      const streamCount = activeStreamClosers.size;
      if (!wasDraining) {
        for (const closeStream of [...activeStreamClosers]) {
          activeStreamClosers.delete(closeStream);
          try {
            closeStream();
          } catch {}
        }
        onDrainStart?.(clampedMs);
      }
      if (activeRequests === 0) {
        setImmediate(notifyOnce);
      } else if (!drainTimer) {
        drainTimer = setTimeout(notifyOnce, clampedMs);
        drainTimer.unref?.();
      }
      return { draining: true, activeRequests, activeStreams: streamCount, drainMs: clampedMs, drainingSince };
    },
  };
}

export interface HttpDispatchOptions {
  services: { apiAuth?: ApiAuthenticator; [key: string]: any };
  directory: AppDirectory;
  deps: ApiDeps;
  channelsGateway?: ChannelGateway;
  drainController?: DrainController;
  clientHeader: string;
  sendJson: ApiContext['sendJson'];
  sendJsonUnredacted: ApiContext['sendJsonUnredacted'];
  readJson: ApiContext['readJson'];
  readJsonWithRaw: ApiContext['readJsonWithRaw'];
}

async function authenticateRequest(
  req: http.IncomingMessage,
  isGithubAuthFrame: boolean,
  clientHeader: string,
  apiAuth: ApiAuthenticator | undefined
): Promise<{ ok: true; principal?: ApiPrincipal } | { ok: false; status: number; error: string }> {
  if (
    !isLocalRequest(
      { host: req.headers.host, origin: req.headers.origin, 'x-forwarded-for': req.headers['x-forwarded-for'] },
      req.socket.remoteAddress
    )
  ) {
    return { ok: false, status: 403, error: 'Forbidden origin' };
  }
  if (!isGithubAuthFrame && req.headers[clientHeader] !== 'ui') {
    return { ok: false, status: 403, error: `Missing ${clientHeader} header` };
  }
  if (!apiAuth) return { ok: true };
  const principal = await apiAuth.authenticate(req.headers);
  if (!principal) {
    return { ok: false, status: 401, error: `Missing or invalid credentials: send ${apiAuth.describe()}` };
  }
  return { ok: true, principal };
}

function resolveTenantId(
  req: http.IncomingMessage,
  principal: ApiPrincipal | undefined,
  hasApiAuth: boolean
): string {
  const tenantHeader =
    typeof req.headers['x-pipeline-tenant-id'] === 'string' ? req.headers['x-pipeline-tenant-id'].trim() : '';
  return principal?.tenantId || (hasApiAuth ? PIPELINE_DEFAULT_TENANT_ID : tenantHeader || PIPELINE_DEFAULT_TENANT_ID);
}

function handleRequestError(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  err: any,
  sendJson: ApiContext['sendJson']
): void {
  const status = err instanceof ServiceError ? err.status : 500;
  if (res.headersSent) {
    req.socket?.destroy();
    res.end();
    return;
  }
  const body =
    err instanceof ServiceError
      ? { error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }
      : { error: err?.message ?? String(err) };
  sendJson(res, status, body);
  if (status === 413) res.on('finish', () => req.socket?.destroy());
}

export function createHttpRequestHandler(opts: HttpDispatchOptions): http.RequestListener {
  const { services, directory, deps, channelsGateway, drainController, clientHeader, sendJson, sendJsonUnredacted, readJson, readJsonWithRaw } = opts;

  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const isAdminDrain = req.method === 'POST' && url.pathname === '/api/admin/drain';

    if (drainController?.draining && !isAdminDrain) {
      res.setHeader('Retry-After', '2');
      res.setHeader('X-Server-Draining', '1');
      return sendJson(res, 503, {
        error: 'Server is draining for restart; retry shortly.',
        code: 'SERVER_DRAINING',
        status: 'draining',
        draining: true,
        drainingSince: drainController.drainingSince,
        pid: process.pid,
        activeRequests: drainController.activeRequests,
      });
    }

    if (drainController && !isAdminDrain) {
      drainController.trackRequestStart();
      let requestEnded = false;
      let unregisterStream: (() => void) | undefined;
      const onEnd = () => {
        if (!requestEnded) {
          requestEnded = true;
          drainController.trackRequestEnd();
        }
        unregisterStream?.();
        unregisterStream = undefined;
      };
      const promoteToStream = () => {
        if (!requestEnded) {
          requestEnded = true;
          drainController.trackRequestEnd();
        }
        if (!unregisterStream) {
          unregisterStream = drainController.registerStream(() => {
            if (!res.writableEnded) {
              try {
                res.end();
              } catch {}
            }
          });
        }
      };

      const isEventStreamHeader = (headers: unknown): boolean => {
        if (!headers || typeof headers !== 'object') return false;
        if (Array.isArray(headers)) {
          for (let i = 0; i < headers.length - 1; i += 2) {
            if (String(headers[i]).toLowerCase() === 'content-type' && String(headers[i + 1]).toLowerCase().includes('text/event-stream')) {
              return true;
            }
          }
          return false;
        }
        for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
          if (k.toLowerCase() === 'content-type' && String(v ?? '').toLowerCase().includes('text/event-stream')) {
            return true;
          }
        }
        return false;
      };

      // Exclude long-lived SSE responses from `activeRequests` as soon as they emit `text/event-stream`,
      // and register a close-on-drain hook so reload drains don't stall for the full grace period.
      const origWriteHead = res.writeHead.bind(res);
      res.writeHead = ((statusCode: number, ...args: any[]) => {
        const headersArg = typeof args[0] === 'string' ? args[1] : args[0];
        if (
          isEventStreamHeader(headersArg) ||
          String(res.getHeader('content-type') ?? '').toLowerCase().includes('text/event-stream')
        ) {
          promoteToStream();
        }
        return (origWriteHead as any)(statusCode, ...args);
      }) as typeof res.writeHead;

      const origSetHeader = res.setHeader.bind(res);
      res.setHeader = ((name: string, value: number | string | readonly string[]) => {
        if (name.toLowerCase() === 'content-type' && String(value).toLowerCase().includes('text/event-stream')) {
          promoteToStream();
        }
        return origSetHeader(name, value);
      }) as typeof res.setHeader;

      res.once('finish', onEnd);
      res.once('close', onEnd);
    }

    try {
      const isHealthCheck = req.method === 'GET' && url.pathname === '/api/health';
      const isGithubAuthFrame = req.method === 'GET' && url.pathname === '/api/auth/github/frame';
      const isChannelWebhook = req.method === 'POST' && url.pathname.startsWith('/api/channels/webhook/');
      const isDaemonWebhook = req.method === 'POST' && url.pathname === '/api/daemon/github/webhook';
      const isExternalWebhook = isChannelWebhook || isDaemonWebhook;

      let principal: ApiPrincipal | undefined;
      if (!isExternalWebhook) {
        const auth = await authenticateRequest(req, isGithubAuthFrame, clientHeader, services.apiAuth);
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        principal = auth.principal;
      }

      if (isAdminDrain) {
        let drainMs = 5_000;
        try {
          const body = (await readJson(req)) as { drainMs?: number } | undefined;
          if (typeof body?.drainMs === 'number') drainMs = body.drainMs;
        } catch {
          // Optional JSON body
        }
        const state = drainController
          ? drainController.beginDrain(drainMs)
          : { draining: true, activeRequests: 0, drainMs };
        return sendJson(res, 202, { ok: true, pid: process.pid, ...state });
      }

      const tenantId = resolveTenantId(req, principal, Boolean(services.apiAuth));

      return await runWithTenant({ tenantId, userId: principal?.subject, roles: principal?.roles, principal }, async () => {
        if (!isHealthCheck) {
          const clientIdentifier = principal?.subject || req.socket.remoteAddress || 'anonymous';
          const rl = await defaultRateLimiter.check(tenantId, clientIdentifier);
          res.setHeader('X-RateLimit-Limit', defaultRateLimiter.maxRequests);
          res.setHeader('X-RateLimit-Remaining', rl.remaining);
          res.setHeader('X-RateLimit-Reset', rl.resetSeconds);
          if (!rl.allowed) {
            res.setHeader('Retry-After', rl.resetSeconds);
            return sendJson(res, 429, { error: 'Too Many Requests: Rate limit exceeded', retryAfterSeconds: rl.resetSeconds });
          }
        }

        if (!isExternalWebhook && url.pathname.startsWith('/api/') && req.method && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
          channelsGateway?.activity.touch('http');
        }

        const route = `${req.method} ${url.pathname}`;
        const pick = (initiativeId?: string): HostedApp => {
          const asked = url.searchParams.get('app') || (req.headers[APP_HEADER] as string | undefined);
          if (asked) return directory.get(asked);
          if (initiativeId) {
            const holder = directory.holding(initiativeId);
            if (holder) return holder;
          }
          return directory.get(directory.defaultName());
        };

        const rq: ApiContext = { req, res, url, route, pick, sendJson, sendJsonUnredacted, readJson, readJsonWithRaw, isChannelWebhook };
        for (const handle of API_HANDLERS) {
          if ((await handle(rq, deps)) !== NEXT) return;
        }

        const handledCustom = await dispatchCustomRoute(req, res, {
          services,
          directory,
          pick,
          sendJson,
          sendJsonUnredacted,
          readJson,
          url,
          req,
          res,
        });
        if (handledCustom) return;

        return sendJson(res, 404, { error: 'Not found' });
      });
    } catch (err: any) {
      handleRequestError(req, res, err, sendJson);
    }
  };
}
