import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_SESSION_COOKIE, createApiAuthenticator, tokenFromCookieHeader, tokenFromHeaders } from '../src/core/server/api_auth.js';
import { createHttpRequestHandler } from '../src/core/server/http_dispatch.js';
import { staticDirectory } from '../src/core/server/app_directory.js';

const TEST_TOKEN = '0123456789abcdef0123456789abcdef';

function createTestServer(token: string) {
  const apiAuth = createApiAuthenticator({ token });
  const handler = createHttpRequestHandler({
    services: { apiAuth },
    directory: staticDirectory({ default: { service: {} as any } }),
    deps: {} as any,
    clientHeader: 'x-pipeline-client',
    sendJson: (res, status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    sendJsonUnredacted: (res, status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    readJson: async () => undefined,
    readJsonWithRaw: async () => ({ body: undefined, raw: '' }),
  });
  return http.createServer(handler);
}

async function rawRequest(
  server: http.Server,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Server not listening');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method: opts.method ?? 'GET',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('cookie auth & single-port static UI serving', () => {
  let root: string;
  let uiDir: string;
  let outsideSecret: string;
  let server: http.Server;
  let prevUiDist: string | undefined;

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'agentp-static-'));
    uiDir = path.join(root, 'dist');
    mkdirSync(path.join(uiDir, 'assets'), { recursive: true });
    mkdirSync(path.join(uiDir, 'server'), { recursive: true });
    mkdirSync(path.join(uiDir, 'profiles', 'demo'), { recursive: true });
    writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');
    writeFileSync(path.join(uiDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');
    writeFileSync(path.join(uiDir, 'assets', 'app.js.map'), '{}', 'utf8');
    writeFileSync(path.join(uiDir, 'index.d.ts'), 'export {};', 'utf8');
    writeFileSync(path.join(uiDir, 'server', 'index.js'), 'secret-server-code', 'utf8');
    writeFileSync(path.join(uiDir, 'profiles', 'demo', 'profile.yaml'), 'name: demo', 'utf8');
    outsideSecret = path.join(root, 'secret.txt');
    writeFileSync(outsideSecret, 'TOP_SECRET', 'utf8');

    prevUiDist = process.env.PIPELINE_UI_DIST;
    process.env.PIPELINE_UI_DIST = uiDir;

    server = createTestServer(TEST_TOKEN);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevUiDist === undefined) delete process.env.PIPELINE_UI_DIST;
    else process.env.PIPELINE_UI_DIST = prevUiDist;
    rmSync(root, { recursive: true, force: true });
  });

  it('parses session cookie and prioritizes explicit headers', () => {
    expect(tokenFromCookieHeader(`foo=1; ${API_SESSION_COOKIE}=abc%20123; bar=2`)).toBe('abc 123');
    expect(tokenFromCookieHeader('foo=1; bar=2')).toBeUndefined();
    expect(tokenFromHeaders({ cookie: `${API_SESSION_COOKIE}=from-cookie` })).toBe('from-cookie');
    expect(tokenFromHeaders({ 'x-pipeline-token': 'from-header', cookie: `${API_SESSION_COOKIE}=from-cookie` })).toBe('from-header');
    expect(tokenFromHeaders({ authorization: 'Bearer from-bearer', cookie: `${API_SESSION_COOKIE}=from-cookie` })).toBe('from-bearer');
  });

  it('bootstraps an HttpOnly SameSite=Lax cookie with Referrer-Policy: no-referrer', async () => {
    const res = await rawRequest(server, `/auth/bootstrap?token=${TEST_TOKEN}`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    const cookie = String(res.headers['set-cookie']?.[0] ?? '');
    expect(cookie).toContain(`${API_SESSION_COOKIE}=${TEST_TOKEN}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Max-Age=');
    expect(cookie).toContain('Secure');
  });

  it('rejects missing or invalid bootstrap tokens', async () => {
    expect((await rawRequest(server, '/auth/bootstrap')).status).toBe(401);
    expect((await rawRequest(server, '/auth/bootstrap?token=wrong')).status).toBe(401);
  });

  it('clears the session cookie on POST /auth/logout', async () => {
    const res = await rawRequest(server, '/auth/logout', { method: 'POST' });
    expect(res.status).toBe(200);
    const cookie = String(res.headers['set-cookie']?.[0] ?? '');
    expect(cookie).toContain(`${API_SESSION_COOKIE}=;`);
    expect(cookie).toContain('Max-Age=0');
  });

  it('requires auth on /api/* while allowing static UI and SPA fallback', async () => {
    const unauthApi = await rawRequest(server, '/api/health', { headers: { 'x-pipeline-client': 'ui' } });
    expect(unauthApi.status).toBe(401);

    const index = await rawRequest(server, '/');
    expect(index.status).toBe(200);
    expect(index.headers['cache-control']).toBe('no-cache');
    expect(index.body).toContain('<body>OK</body>');

    const asset = await rawRequest(server, '/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');
    expect(asset.body).toContain('console.log("ok")');

    const spa = await rawRequest(server, '/runs/123');
    expect(spa.status).toBe(200);
    expect(spa.body).toContain('<body>OK</body>');
  });

  it('blocks path traversal, source maps, backend dirs, and escaping symlinks', async () => {
    expect((await rawRequest(server, '/../secret.txt')).status).toBe(404);
    expect((await rawRequest(server, '/%2e%2e%2fsecret.txt')).status).toBe(403);
    expect((await rawRequest(server, '/server/index.js')).status).toBe(404);
    expect((await rawRequest(server, '/profiles/demo/profile.yaml')).status).toBe(404);
    expect((await rawRequest(server, '/assets/app.js.map')).status).toBe(404);
    expect((await rawRequest(server, '/index.d.ts')).status).toBe(404);

    // Symlink pointing outside dist/ must be rejected after realpathSync check.
    const linkPath = path.join(uiDir, 'assets', 'escape.txt');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideSecret, linkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow file symlinks.
    }
    if (symlinkCreated) {
      const res = await rawRequest(server, '/assets/escape.txt');
      expect([403, 404]).toContain(res.status);
      expect(res.body).not.toContain('TOP_SECRET');
    }
  });
});
