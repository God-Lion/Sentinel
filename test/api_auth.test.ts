import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  apiAuthFromEnv,
  apiTokenFromEnv,
  createApiAuthenticator,
  createJwtVerifier,
  jwtOptionsFromEnv,
  tokenFromHeaders,
} from '../src/core/server/api_auth.js';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';

const ISSUER = 'oneauth';
const AUDIENCE = 'pipeline-api';
const ADMIN = '018e4b6d-2222-7000-8000-000000000006';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'api-auth-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the shared token', () => {
  it('is created on first use, kept in the file, and read back the same', () => {
    const file = join(dir, 'a', 'api-token');
    const first = apiTokenFromEnv({}, file)!;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(file, 'utf8').trim()).toBe(first);
    expect(apiTokenFromEnv({}, file)).toBe(first);
  });

  it('is replaced when the file holds something too short to be a secret', () => {
    const file = join(dir, 'short-token');
    writeFileSync(file, 'abc\n');
    expect(apiTokenFromEnv({}, file)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('can be given in the environment, which must be long enough', () => {
    expect(apiTokenFromEnv({ PIPELINE_API_TOKEN: 'x'.repeat(20) } as any, join(dir, 'unused'))).toBe('x'.repeat(20));
    expect(() => apiTokenFromEnv({ PIPELINE_API_TOKEN: 'short' } as any, join(dir, 'unused'))).toThrow(/at least 16/);
  });

  it('can be switched off', () => {
    expect(apiTokenFromEnv({ PIPELINE_API_AUTH: 'off' } as any, join(dir, 'unused'))).toBeUndefined();
    // and a JWT setting left in the environment does not turn it back on
    expect(apiAuthFromEnv({ PIPELINE_API_AUTH: 'off', PIPELINE_AUTH_JWKS_URL: 'http://x/jwks' } as any)).toBeUndefined();
  });

  it('is read from the header or a bearer authorization', () => {
    expect(tokenFromHeaders({ 'x-pipeline-token': 'abc' })).toBe('abc');
    expect(tokenFromHeaders({ authorization: 'Bearer def' })).toBe('def');
    expect(tokenFromHeaders({ authorization: 'Basic def' })).toBeUndefined();
    expect(tokenFromHeaders({})).toBeUndefined();
  });
});

describe('Authentication-service access tokens', () => {
  let privateKey: CryptoKey;
  let keys: ReturnType<typeof createLocalJWKSet>;
  let otherKey: CryptoKey;
  const verify = () => createJwtVerifier({ jwksUrl: 'http://unused/jwks', issuer: ISSUER, audience: AUDIENCE, roles: [ADMIN], keys });

  const sign = (claims: Record<string, unknown> = {}, opts: { key?: CryptoKey; issuer?: string; audience?: string; expires?: string | number } = {}) =>
    new SignJWT({ sub: '42', email: 'a@b.c', tenantId: 't-1', roles: [ADMIN], type: 'access_token', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuedAt()
      .setIssuer(opts.issuer ?? ISSUER)
      .setAudience(opts.audience ?? AUDIENCE)
      .setExpirationTime(opts.expires ?? '15m')
      .sign(opts.key ?? privateKey);

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    privateKey = pair.privateKey;
    otherKey = (await generateKeyPair('RS256')).privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' } as JWK;
    keys = createLocalJWKSet({ keys: [jwk] });
  });

  it('accepts a valid access token with an allowed role, and says who it is', async () => {
    expect(await verify()(await sign())).toEqual({ kind: 'jwt', subject: '42', tenantId: 't-1', roles: [ADMIN] });
  });

  it('refuses a token from another issuer or for another audience', async () => {
    expect(await verify()(await sign({}, { issuer: 'someone-else' }))).toBeUndefined();
    expect(await verify()(await sign({}, { audience: 'another-app' }))).toBeUndefined();
  });

  it('refuses an expired token', async () => {
    expect(await verify()(await sign({}, { expires: Math.floor(Date.now() / 1000) - 60 }))).toBeUndefined();
  });

  it('refuses a token signed by a key the service does not publish', async () => {
    expect(await verify()(await sign({}, { key: otherKey }))).toBeUndefined();
  });

  it('refuses a refresh token or an id token signed by the same keys', async () => {
    expect(await verify()(await sign({ type: 'refresh_token' }))).toBeUndefined();
    expect(await verify()(await sign({ type: undefined }))).toBeUndefined();
  });

  it('refuses a valid token whose role is not one of the allowed ones, or that has none', async () => {
    expect(await verify()(await sign({ roles: ['018e4b6d-1111-7000-8000-000000000001'] }))).toBeUndefined();
    expect(await verify()(await sign({ roles: undefined }))).toBeUndefined();
    expect(await verify()(await sign({ roles: ADMIN }))).toMatchObject({ roles: [ADMIN] }); // a single role as a string is still a role
  });

  it('refuses a token signed with HS256 using the public key as the secret, and an unsigned one', async () => {
    const hs = await new SignJWT({ sub: '42', roles: [ADMIN], type: 'access_token' })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode('the-public-key-is-not-a-secret'));
    expect(await verify()(hs)).toBeUndefined();

    const none = [
      Buffer.from('{"alg":"none"}').toString('base64url'),
      Buffer.from(JSON.stringify({ sub: '42', roles: [ADMIN], type: 'access_token', iss: ISSUER, aud: AUDIENCE, exp: 9999999999 })).toString('base64url'),
      '',
    ].join('.');
    expect(await verify()(none)).toBeUndefined();
    expect(await verify()('not.a.jwt')).toBeUndefined();
  });
});

describe('PIPELINE_AUTH_* settings', () => {
  it('are absent unless a JWKS URL is set', () => {
    expect(jwtOptionsFromEnv({})).toBeUndefined();
  });

  it('refuse a half-set configuration, naming what is missing', () => {
    expect(() => jwtOptionsFromEnv({ PIPELINE_AUTH_JWKS_URL: 'http://auth/jwks' } as any)).toThrow(/PIPELINE_AUTH_ISSUER, PIPELINE_AUTH_AUDIENCE, PIPELINE_AUTH_ROLES/);
    expect(() => jwtOptionsFromEnv({ PIPELINE_AUTH_JWKS_URL: 'file:///etc/x', PIPELINE_AUTH_ISSUER: 'i', PIPELINE_AUTH_AUDIENCE: 'a', PIPELINE_AUTH_ROLES: 'r' } as any)).toThrow(/http/);
  });

  it('read the roles as a comma separated list', () => {
    const o = jwtOptionsFromEnv({ PIPELINE_AUTH_JWKS_URL: 'http://auth/jwks', PIPELINE_AUTH_ISSUER: 'i', PIPELINE_AUTH_AUDIENCE: 'a', PIPELINE_AUTH_ROLES: ' r1, r2 ,' } as any);
    expect(o).toMatchObject({ issuer: 'i', audience: 'a', roles: ['r1', 'r2'] });
  });
});

describe('the authenticator', () => {
  it('is absent when there is nothing to check', () => {
    expect(createApiAuthenticator({})).toBeUndefined();
  });

  it('accepts the shared token, and nothing else without a JWT setting', async () => {
    const auth = createApiAuthenticator({ token: 't'.repeat(20) })!;
    expect(await auth.authenticate({ 'x-pipeline-token': 't'.repeat(20) })).toEqual({ kind: 'token' });
    expect(await auth.authenticate({ authorization: `Bearer ${'t'.repeat(20)}` })).toEqual({ kind: 'token' });
    expect(await auth.authenticate({ 'x-pipeline-token': 'nope' })).toBeUndefined();
    expect(await auth.authenticate({ authorization: 'Bearer a.b.c' })).toBeUndefined();
    expect(await auth.authenticate({})).toBeUndefined();
  });
});

describe('the API with credentials required', () => {
  const token = 'k'.repeat(32);
  let server: http.Server;
  let base: string;
  const call = (path: string, headers: Record<string, string> = {}, method = 'GET') => fetch(`${base}${path}`, { method, headers });

  beforeAll(async () => {
    server = createServer(new InitiativeService({ workspaceRoot: process.cwd() }), {
      catalog: () => ({ agents: [], stages: [], gates: [] }),
      apiAuth: createApiAuthenticator({ token }),
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as any).port}`;
        resolve();
      })
    );
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('answers 401 without the token and says what to send', async () => {
    const res = await call('/api/apps', { 'x-pipeline-client': 'ui' });
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error).toMatch(/shared token/);
  });

  it('answers 401 for a wrong token', async () => {
    expect((await call('/api/apps', { 'x-pipeline-client': 'ui', 'x-pipeline-token': 'wrong' })).status).toBe(401);
  });

  it('answers with the token, in either header', async () => {
    expect((await call('/api/apps', { 'x-pipeline-client': 'ui', 'x-pipeline-token': token })).status).toBe(200);
    expect((await call('/api/apps', { 'x-pipeline-client': 'ui', authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it('still asks for the UI marker and a local origin first', async () => {
    expect((await call('/api/apps', { 'x-pipeline-token': token })).status).toBe(403);
    expect((await call('/api/apps', { 'x-pipeline-client': 'ui', 'x-pipeline-token': token, origin: 'https://evil.example' })).status).toBe(403);
  });

  it('leaves the webhooks to their own secrets (it is not a 401 about the token)', async () => {
    const res = await fetch(`${base}/api/channels/webhook/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).not.toBe(401);
  });
});
