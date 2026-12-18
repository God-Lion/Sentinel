import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as http from 'node:http';
import type { GitHubAuthRunner } from '../src/core/daemon/github_auth_guard.js';
import { GitHubAuthService, parseGitHubLogin } from '../src/core/server/github_auth_service.js';
import { createGithubAuthRoutes, renderGithubAuthFrameHtml } from '../src/core/server/api/github_auth.js';
import { GithubAuthApi } from '../src/ui/services/githubAuthApi.js';
import type { ApiContext, ApiDeps } from '../src/core/server/api/types.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createMockGhRunner(initialAuthed = false) {
  let authed = initialAuthed;
  const calls: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
  const runner: GitHubAuthRunner = {
    async exec(cmd, args, options) {
      calls.push({ cmd, args, stdin: options?.stdin });
      if (args[0] === '--version') return { exitCode: 0, stdout: 'gh version 2.65.0', stderr: '' };
      if (args[0] === 'auth' && args[1] === 'status') {
        return authed
          ? { exitCode: 0, stdout: 'github.com\n  ✓ Logged in to github.com account octocat (keyring)', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' };
      }
      if (args[0] === 'auth' && args[1] === 'login') {
        if (options?.stdin?.trim()) {
          authed = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'invalid token' };
      }
      if (args[0] === 'auth' && args[1] === 'setup-git') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'logout') {
        authed = false;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unknown command' };
    },
  };
  return { runner, calls, isAuthed: () => authed };
}

function createFakeApiContext(method: string, pathnameAndQuery: string, body?: unknown) {
  let status = 0;
  let headers: Record<string, string> = {};
  let rawBody = '';
  let jsonBody: unknown;

  const res = {
    writeHead(code: number, hdrs: Record<string, string> = {}) {
      status = code;
      headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(chunk?: string) {
      if (chunk) rawBody += chunk;
    },
  } as unknown as http.ServerResponse;

  const url = new URL(pathnameAndQuery, 'http://127.0.0.1:8787');
  const rq: ApiContext = {
    req: { method, headers: {} } as unknown as http.IncomingMessage,
    res,
    url,
    route: `${method} ${url.pathname}`,
    pick: () => {
      throw new Error('not used');
    },
    sendJson: (_res, code, payload) => {
      status = code;
      jsonBody = payload;
      rawBody = JSON.stringify(payload);
    },
    sendJsonUnredacted: (_res, code, payload) => {
      status = code;
      jsonBody = payload;
      rawBody = JSON.stringify(payload);
    },
    readJson: async () => body ?? {},
    readJsonWithRaw: async () => ({ raw: Buffer.from(JSON.stringify(body ?? {})), json: body ?? {} }),
    isChannelWebhook: false,
  };

  return {
    rq,
    result: () => ({ status, headers, rawBody, jsonBody }),
  };
}

describe('parseGitHubLogin', () => {
  it('parses modern and legacy gh auth status output', () => {
    expect(parseGitHubLogin('✓ Logged in to github.com account God-Lion (keyring)')).toBe('God-Lion');
    expect(parseGitHubLogin('✓ Logged in to github.com as octocat (/root/.config/gh/hosts.yml)')).toBe('octocat');
    expect(parseGitHubLogin('Not logged in')).toBeUndefined();
  });
});

describe('GitHubAuthService & /api/auth/github/* routes', () => {
  it('runs device flow with backoff and persists token server-side without exposing secrets', async () => {
    const homeDir = await makeTempDir('gh-svc-home-');
    const driveDir = await makeTempDir('gh-svc-drive-');
    const ghHosts = path.join(homeDir, '.config', 'gh', 'hosts.yml');
    await fs.mkdir(path.dirname(ghHosts), { recursive: true });
    await fs.writeFile(ghHosts, 'github.com:\n  user: octocat\n', 'utf8');

    const { runner, calls } = createMockGhRunner(false);
    let pollStep = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const target = String(input);
      if (target.includes('/login/device/code')) {
        return new Response(
          JSON.stringify({
            device_code: 'secret-device-code-never-to-browser',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (target.includes('/login/oauth/access_token')) {
        pollStep++;
        if (pollStep === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 200 });
        }
        if (pollStep === 2) {
          return new Response(JSON.stringify({ error: 'slow_down', interval: 10 }), { status: 200 });
        }
        return new Response(JSON.stringify({ access_token: 'gho_super_secret_token_value' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const service = new GitHubAuthService({
      env: {},
      homeDir,
      driveSecretsDir: driveDir,
      runner,
      fetchImpl: fakeFetch,
    });
    const handler = createGithubAuthRoutes(service);

    // 1. Start device flow
    const startCtx = createFakeApiContext('POST', '/api/auth/github/device/start', {});
    await handler(startCtx.rq, {} as ApiDeps);
    const started = startCtx.result();
    expect(started.status).toBe(200);
    expect(started.rawBody).not.toContain('secret-device-code-never-to-browser');
    const startedJson = started.jsonBody as { sessionId: string; user_code: string; verification_uri: string; interval: number };
    expect(startedJson.user_code).toBe('ABCD-1234');
    expect(startedJson.verification_uri).toBe('https://github.com/login/device');

    // 2. Poll -> authorization_pending
    const poll1 = createFakeApiContext('POST', '/api/auth/github/device/poll', { sessionId: startedJson.sessionId });
    await handler(poll1.rq, {} as ApiDeps);
    expect(poll1.result().jsonBody).toMatchObject({ status: 'pending', interval: 5 });

    // 3. Poll -> slow_down
    const poll2 = createFakeApiContext('POST', '/api/auth/github/device/poll', { sessionId: startedJson.sessionId });
    await handler(poll2.rq, {} as ApiDeps);
    expect(poll2.result().jsonBody).toMatchObject({ status: 'pending', interval: 10, slowDown: true });

    // 4. Poll -> authenticated (never returns access_token to browser)
    const poll3 = createFakeApiContext('POST', '/api/auth/github/device/poll', { sessionId: startedJson.sessionId });
    await handler(poll3.rq, {} as ApiDeps);
    expect(poll3.result().status).toBe(200);
    expect(poll3.result().rawBody).not.toContain('gho_super_secret_token_value');
    expect(poll3.result().jsonBody).toMatchObject({
      status: 'authenticated',
      auth: { authenticated: true, login: 'octocat' },
    });

    // Verified gh auth login --with-token received the token via stdin & backed up to Drive
    const loginCall = calls.find((c) => c.args[0] === 'auth' && c.args[1] === 'login');
    expect(loginCall?.stdin).toBe('gho_super_secret_token_value\n');
    const driveBackup = await fs.readFile(path.join(driveDir, 'gh-hosts.yml'), 'utf8');
    expect(driveBackup).toContain('octocat');
  });

  it('supports PAT authentication and logout without leaking the token', async () => {
    const homeDir = await makeTempDir('gh-pat-home-');
    const { runner } = createMockGhRunner(false);
    const service = new GitHubAuthService({ env: {}, homeDir, runner });
    const handler = createGithubAuthRoutes(service);

    // Rejects empty token
    const badCtx = createFakeApiContext('POST', '/api/auth/github/token', { token: '   ' });
    await expect(handler(badCtx.rq, {} as ApiDeps)).rejects.toThrow(/non-empty/i);

    // Accepts valid token
    const patCtx = createFakeApiContext('POST', '/api/auth/github/token', { token: 'ghp_example_pat_12345' });
    await handler(patCtx.rq, {} as ApiDeps);
    expect(patCtx.result().status).toBe(200);
    expect(patCtx.result().rawBody).not.toContain('ghp_example_pat_12345');
    expect(patCtx.result().jsonBody).toMatchObject({ ok: true, auth: { authenticated: true, login: 'octocat' } });

    // Logout clears auth
    const logoutCtx = createFakeApiContext('POST', '/api/auth/github/logout', {});
    await handler(logoutCtx.rq, {} as ApiDeps);
    expect(logoutCtx.result().status).toBe(200);
    expect(logoutCtx.result().jsonBody).toMatchObject({ ok: true, auth: { authenticated: false } });
  });

  it('serves /api/auth/github/frame with strict framing headers and sanitized inputs', async () => {
    const homeDir = await makeTempDir('gh-frame-home-');
    const { runner } = createMockGhRunner(false);
    const service = new GitHubAuthService({ env: {}, homeDir, runner });
    const handler = createGithubAuthRoutes(service);

    const frameCtx = createFakeApiContext(
      'GET',
      '/api/auth/github/frame?nonce=abc123456789&user_code=WXYZ-9876&verification_uri=https://evil.example/phish'
    );
    await handler(frameCtx.rq, {} as ApiDeps);
    const res = frameCtx.result();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(res.rawBody).toContain('WXYZ-9876');
    expect(res.rawBody).not.toContain('evil.example');
    expect(res.rawBody).toContain('https://github.com/login/device');
    expect(res.rawBody).toContain('event.origin !== window.location.origin');
  });

  it('escapes login values in renderGithubAuthFrameHtml and keeps frameUrl relative', () => {
    const html = renderGithubAuthFrameHtml({
      nonce: 'nonce12345678',
      authenticated: true,
      installed: true,
      login: '<script>alert(1)</script>',
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const url = GithubAuthApi.frameUrl('nonce12345678', { userCode: 'ABCD-1234' });
    expect(url).toBe('/api/auth/github/frame?nonce=nonce12345678&user_code=ABCD-1234');
  });
});
