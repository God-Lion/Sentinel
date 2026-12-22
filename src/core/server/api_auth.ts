/**
 * The API's shared secret.
 *
 * The loopback and header checks in `server/index.ts` stop a web page in a browser from driving the API, but not another program:
 * the header is a constant, and anything that can reach the port can send it. The server can write files and run commands, so
 * every request except the webhooks (which have secrets of their own, `security/webhook_auth.ts`) must also carry a token.
 *
 * The token is `PIPELINE_API_TOKEN`, else the contents of `db/api-token`, which is created with a random value on first start.
 * The UI's dev server adds it to the requests it proxies, so the browser never sees it. A person with a script reads the file.
 * `PIPELINE_API_AUTH=off` turns the check off.
 *
 * A caller can instead present an access token from the Authentication service (`Authentication/packages/core-auth`), as
 * `Authorization: Bearer <jwt>`, when `PIPELINE_AUTH_JWKS_URL` is set: its RS256 signature is checked against that service's
 * JWKS, with the issuer, audience, expiry and a `roles` claim that holds one of `PIPELINE_AUTH_ROLES`. This is done offline, so
 * a token the service revoked stays accepted until it expires (15 minutes for the service's own access tokens).
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { getDbDir } from '../utils/sqlite_file.js';
import { safeEqual } from '../security/webhook_auth.js';
import { isProductionMode } from '../security/provenance.js';

export const API_TOKEN_HEADER = 'x-pipeline-token';
export const API_SESSION_COOKIE = 'pipeline_session';

/** Resolves the shared API token file from `PIPELINE_API_TOKEN_FILE`, else `<PIPELINE_DB_DIR|db>/api-token`. */
export function resolveApiTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIPELINE_API_TOKEN_FILE?.trim() || join(getDbDir(env), 'api-token');
}

export const API_TOKEN_FILE = resolveApiTokenFile();
const MIN_TOKEN_CHARS = 16;

export const apiAuthDisabled = (env: NodeJS.ProcessEnv = process.env): boolean => /^(off|0|false|no|disabled?)$/i.test(env.PIPELINE_API_AUTH?.trim() ?? '');

/** The token the server requires, creating the file on first use; undefined when the check is switched off. */
export function apiTokenFromEnv(env: NodeJS.ProcessEnv = process.env, file: string = resolveApiTokenFile(env)): string | undefined {
  if (apiAuthDisabled(env)) return undefined;
  const given = env.PIPELINE_API_TOKEN?.trim();
  if (given) {
    if (given.length < MIN_TOKEN_CHARS) throw new Error(`PIPELINE_API_TOKEN must be at least ${MIN_TOKEN_CHARS} characters (or unset it to use ${file})`);
    return given;
  }
  if (existsSync(file)) {
    const stored = readFileSync(file, 'utf8').trim();
    if (stored.length >= MIN_TOKEN_CHARS) return stored;
  }
  const created = randomBytes(32).toString('hex');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${created}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600); // an existing file keeps its old mode otherwise; on Windows this changes little and is harmless
  } catch {
    // The folder's own permissions still apply
  }
  return created;
}

/** Reads a named cookie value from a raw `Cookie` header without pulling in a parser dependency. */
export function tokenFromCookieHeader(cookieHeader: string | undefined, name: string = API_SESSION_COOKIE): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) return undefined;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

/** The token a request carries: `x-pipeline-token` header, bearer `Authorization`, or same-origin `pipeline_session` cookie. */
export function tokenFromHeaders(headers: IncomingHttpHeaders): string | undefined {
  const direct = headers[API_TOKEN_HEADER];
  if (typeof direct === 'string' && direct) return direct;
  const auth = headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+\S+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const cookieToken = tokenFromCookieHeader(headers.cookie);
  if (cookieToken) return cookieToken;
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Who is calling
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ApiPrincipal {
  kind: 'token' | 'jwt';
  /** The `sub` of a JWT. */
  subject?: string;
  tenantId?: string;
  roles?: string[];
}

export interface ApiAuthenticator {
  /** The caller, or undefined when it presented nothing acceptable. Never throws. */
  authenticate(headers: IncomingHttpHeaders): Promise<ApiPrincipal | undefined>;
  /** One line for the startup banner. */
  describe(): string;
}

export interface JwtAuthOptions {
  jwksUrl: string;
  issuer: string;
  audience: string;
  /** The caller's `roles` claim must hold one of these. Required: a valid token alone says only that the person has an account. */
  roles: string[];
  /** Overrides how the key set is fetched (tests). */
  keys?: Parameters<typeof jwtVerify>[1];
}

const asList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : typeof value === 'string' ? [value] : []);

/** Checks an access token issued by the Authentication service. Resolves to the principal, or undefined for any reason it is not accepted. */
export function createJwtVerifier(options: JwtAuthOptions): (token: string) => Promise<ApiPrincipal | undefined> {
  // The key set is fetched on first use, cached, and refetched when a token names a key it does not have (a rotation)
  const keys = options.keys ?? createRemoteJWKSet(new URL(options.jwksUrl), { cooldownDuration: 30_000, timeoutDuration: 5_000 });
  const allowed = new Set(options.roles);
  return async (token) => {
    try {
      const { payload } = (await jwtVerify(token, keys as any, {
        issuer: options.issuer,
        audience: options.audience,
        algorithms: ['RS256'],
        clockTolerance: 5,
        requiredClaims: ['sub', 'exp'],
      })) as { payload: JWTPayload & { type?: unknown; roles?: unknown; tenantId?: unknown } };
      // Its refresh and id tokens are signed by the same keys; only an access token may call the API
      if (payload.type !== 'access_token') return undefined;
      const roles = asList(payload.roles);
      if (!roles.some((r) => allowed.has(r))) return undefined;
      return { kind: 'jwt', subject: String(payload.sub), tenantId: typeof payload.tenantId === 'string' ? payload.tenantId : undefined, roles };
    } catch {
      return undefined;
    }
  };
}

/** `PIPELINE_AUTH_*` settings for the JWT check; undefined when `PIPELINE_AUTH_JWKS_URL` is not set. A half-set configuration throws. */
export function jwtOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): JwtAuthOptions | undefined {
  const jwksUrl = env.PIPELINE_AUTH_JWKS_URL?.trim();
  if (!jwksUrl) return undefined;
  const issuer = env.PIPELINE_AUTH_ISSUER?.trim();
  const audience = env.PIPELINE_AUTH_AUDIENCE?.trim();
  const roles = (env.PIPELINE_AUTH_ROLES ?? '').split(',').map((r) => r.trim()).filter(Boolean);
  const missing = [!issuer && 'PIPELINE_AUTH_ISSUER', !audience && 'PIPELINE_AUTH_AUDIENCE', roles.length === 0 && 'PIPELINE_AUTH_ROLES'].filter(Boolean);
  if (missing.length > 0) {
    throw new Error(`PIPELINE_AUTH_JWKS_URL is set, so ${missing.join(', ')} must be too: a token is only accepted for a named issuer, audience and role`);
  }
  if (!/^https?:\/\//i.test(jwksUrl)) throw new Error('PIPELINE_AUTH_JWKS_URL must be an http(s) URL');
  return { jwksUrl, issuer: issuer!, audience: audience!, roles };
}

/** Accepts the shared token and, when configured, an Authentication-service access token. Undefined when authentication is switched off. */
export function createApiAuthenticator(options: { token?: string; jwt?: JwtAuthOptions }): ApiAuthenticator | undefined {
  if (!options.token && !options.jwt) return undefined;
  const verifyJwt = options.jwt ? createJwtVerifier(options.jwt) : undefined;
  return {
    async authenticate(headers) {
      const presented = tokenFromHeaders(headers);
      if (!presented) return undefined;
      if (options.token && safeEqual(presented, options.token)) return { kind: 'token' };
      // A JWT is three dot-separated parts; anything else is not worth a signature check
      if (verifyJwt && presented.split('.').length === 3) return verifyJwt(presented);
      return undefined;
    },
    describe: () =>
      [options.token && `shared token (${API_TOKEN_HEADER}, from ${resolveApiTokenFile()} or PIPELINE_API_TOKEN)`, options.jwt && `Authentication-service access token (issuer ${options.jwt.issuer}, audience ${options.jwt.audience}, roles ${options.jwt.roles.join('|')})`]
        .filter(Boolean)
        .join(' or '),
  };
}

/** What the server enforces, from the environment: the shared token (unless switched off) and the JWT check (when configured). */
export function apiAuthFromEnv(env: NodeJS.ProcessEnv = process.env): ApiAuthenticator | undefined {
  // `off` means off in dev/test, but production fails closed so an operator cannot accidentally expose an unauthenticated server.
  if (apiAuthDisabled(env)) {
    if (isProductionMode(env)) {
      throw new Error('PIPELINE_API_AUTH cannot be disabled in production mode: API authentication is required.');
    }
    return undefined;
  }
  return createApiAuthenticator({ token: apiTokenFromEnv(env), jwt: jwtOptionsFromEnv(env) });
}
