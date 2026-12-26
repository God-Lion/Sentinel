/**
 * Focused HTTP request pipeline for `createServer`: origin/auth guard, tenant binding,
 * rate limiting, API handler dispatch, custom route dispatch, and structured error mapping.
 */
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { isLocalRequest } from './local_origin.js';
import { defaultRateLimiter } from './rate_limiter.js';
import { runWithTenant } from '../tenancy/tenant_context.js';
import { PIPELINE_DEFAULT_TENANT_ID } from '../config/env.js';
import { dispatchCustomRoute } from './routes/index.js';
import { API_HANDLERS, APP_HEADER, NEXT, type ApiContext, type ApiDeps } from './api/index.js';
import { API_SESSION_COOKIE, API_TOKEN_HEADER, type ApiAuthenticator, type ApiPrincipal } from './api_auth.js';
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

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

const BLOCKED_STATIC_PREFIXES = ['/core/', '/server/', '/cli/', '/profiles/'];

function resolveUiDistDir(): string | undefined {
  const configured = process.env.PIPELINE_UI_DIST?.trim();
  if (configured) {
    const resolved = path.resolve(configured);
    return existsSync(path.join(resolved, 'index.html')) ? resolved : undefined;
  }
  const fallback = path.resolve(process.cwd(), 'dist');
  return existsSync(path.join(fallback, 'index.html')) ? fallback : undefined;
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string' && forwardedProto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

function sessionMaxAgeSeconds(): number {
  const raw = Number(process.env.PIPELINE_SESSION_MAX_AGE_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return 86_400; // 24 hours
  return Math.max(300, Math.min(604_800, Math.floor(raw)));
}

function buildSessionCookieHeader(token: string, req: http.IncomingMessage): string {
  const secure = isHttpsRequest(req) ? '; Secure' : '';
  return `${API_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionMaxAgeSeconds()}${secure}`;
}

function buildClearSessionCookieHeader(req: http.IncomingMessage): string {
  const secure = isHttpsRequest(req) ? '; Secure' : '';
  return `${API_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

type DecodedStaticPath = { ok: true; path: string } | { ok: false; handled: boolean };

/** Decodes and screens a static-file request path, sending 400 itself when the encoding is invalid. */
function decodeStaticRequestPath(pathname: string, res: http.ServerResponse): DecodedStaticPath {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return { ok: false, handled: true };
  }
  if (decodedPath.includes('\0')) return { ok: false, handled: false };
  const normalizedPath = decodedPath.replace(/\\/g, '/');
  if (BLOCKED_STATIC_PREFIXES.some((prefix) => normalizedPath === prefix.slice(0, -1) || normalizedPath.startsWith(prefix))) {
    return { ok: false, handled: false };
  }
  if (normalizedPath.endsWith('.map') || normalizedPath.endsWith('.d.ts')) {
    return { ok: false, handled: false };
  }
  return { ok: true, path: normalizedPath };
}

function tryServeStaticUi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (pathname.startsWith('/api/')) return false;
  const uiRoot = resolveUiDistDir();
  if (!uiRoot) return false;
  let realUiRoot: string;
  try {
    realUiRoot = realpathSync(uiRoot);
  } catch {
    return false;
  }

  const decoded = decodeStaticRequestPath(pathname, res);
  if (!decoded.ok) return decoded.handled;
  const normalizedPath = decoded.path;

  const rel = normalizedPath === '/' ? 'index.html' : normalizedPath.replace(/^\/+/, '');
  const candidate = path.resolve(uiRoot, rel);
  if (candidate !== uiRoot && !candidate.startsWith(uiRoot + path.sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return true;
  }

  let target = candidate;
  let isSpaFallback = false;
  const isFile = () => {
    try {
      return statSync(target).isFile();
    } catch {
      return false;
    }
  };

  if (!isFile()) {
    // Only fall back to index.html for extension-less SPA routes; missing static assets return 404.
    if (path.extname(rel)) return false;
    target = path.join(uiRoot, 'index.html');
    isSpaFallback = true;
    if (!isFile()) return false;
  }

  // Resolve symlinks to prevent a symlink inside dist/ from escaping the UI root.
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    return false;
  }
  if (realTarget !== realUiRoot && !realTarget.startsWith(realUiRoot + path.sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return true;
  }

  const ext = path.extname(realTarget).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext];
  if (!contentType) return false;

  const isImmutableAsset = !isSpaFallback && normalizedPath.startsWith('/assets/');
  const cacheControl = isSpaFallback || ext === '.html' ? 'no-cache' : isImmutableAsset ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
  const stat = statSync(realTarget);
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(stat.size),
    'cache-control': cacheControl,
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  createReadStream(realTarget).pipe(res);
  return true;
}

type AuthSessionRoute = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  services: HttpDispatchOptions['services'];
  sendJson: ApiContext['sendJson'];
  readJson: ApiContext['readJson'];
};

async function readBootstrapToken(
  req: http.IncomingMessage,
  url: URL,
  readJson: ApiContext['readJson']
): Promise<string | undefined> {
  if (req.method === 'POST') {
    const headerTok = (req.headers[API_TOKEN_HEADER] as string | undefined)?.trim();
    if (headerTok) return headerTok;
    const auth = String(req.headers.authorization ?? '');
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim() || undefined;
    try {
      const body = (await readJson(req)) as { token?: unknown } | undefined;
      return typeof body?.token === 'string' && body.token.trim() ? body.token.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  return url.searchParams.get('token')?.trim() || undefined;
}

/** Handles `/auth/logout` and the bootstrap cookie exchange; returns true when it answered the request. */
async function handleAuthSessionRoutes({ req, res, url, services, sendJson, readJson }: AuthSessionRoute): Promise<boolean> {
  const isLogoutRoute = req.method === 'POST' && url.pathname === '/auth/logout';
  const isBootstrapRoute =
    ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/auth/bootstrap') ||
    (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token'));
  if (!isLogoutRoute && !isBootstrapRoute) return false;

  if (!isLocalRequest(req.headers, req.socket?.remoteAddress)) {
    sendJson(res, 403, { error: 'Forbidden: untrusted host or origin' });
    return true;
  }

  if (isLogoutRoute) {
    res.writeHead(200, {
      'set-cookie': buildClearSessionCookieHeader(req),
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  if (!services.apiAuth) return false;

  const rl = await defaultRateLimiter.check('auth-session', req.socket?.remoteAddress || 'anonymous');
  if (!rl.allowed) {
    res.setHeader('Retry-After', rl.resetSeconds);
    sendJson(res, 429, { error: 'Too Many Requests: Rate limit exceeded', retryAfterSeconds: rl.resetSeconds });
    return true;
  }

  const bootstrapToken = await readBootstrapToken(req, url, readJson);
  if (!bootstrapToken) {
    sendJson(res, 401, { error: 'Missing bootstrap token' });
    return true;
  }
  const principal = await services.apiAuth.authenticate({ [API_TOKEN_HEADER]: bootstrapToken });
  if (!principal) {
    sendJson(res, 401, { error: 'Invalid bootstrap token' });
    return true;
  }
  res.writeHead(req.method === 'POST' ? 200 : 302, {
    'set-cookie': buildSessionCookieHeader(bootstrapToken, req),
    ...(req.method === 'POST' ? { 'content-type': 'application/json' } : { location: '/' }),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(req.method === 'POST' ? JSON.stringify({ ok: true }) : undefined);
  return true;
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
      const isApiRoute = url.pathname === '/api' || url.pathname.startsWith('/api/');
      if (await handleAuthSessionRoutes({ req, res, url, services, sendJson, readJson })) return;

      const isHealthCheck = req.method === 'GET' && url.pathname === '/api/health';
      const isGithubAuthFrame = req.method === 'GET' && url.pathname === '/api/auth/github/frame';
      const isChannelWebhook = req.method === 'POST' && url.pathname.startsWith('/api/channels/webhook/');
      const isDaemonWebhook = req.method === 'POST' && url.pathname === '/api/daemon/github/webhook';
      const isExternalWebhook = isChannelWebhook || isDaemonWebhook;

      let principal: ApiPrincipal | undefined;
      if (isApiRoute && !isExternalWebhook) {
        const auth = await authenticateRequest(req, isGithubAuthFrame, clientHeader, services.apiAuth);
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        principal = auth.principal;
      }

      if (!isApiRoute && tryServeStaticUi(req, res, url.pathname)) {
        return;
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
