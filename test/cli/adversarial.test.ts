import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiAuthenticator } from '../../src/core/server/api_auth.js';
import { acquireServerLease, resolveLeaseFile } from '../../src/core/server/lease.js';
import { createDrainController, createHttpRequestHandler } from '../../src/core/server/http_dispatch.js';
import { verifySessionBundle, type BundleVerificationResult } from '../../src/core/utils/session_export.js';
import { runCli } from '../../src/cli/index.js';
import { EXIT_CODE, type CliEnvelope, type CliIO } from '../../src/cli/contracts.js';
import { sanitizeLogText } from '../../src/cli/commands/logs.js';
import { generateCompletionScript, type CompletionShell } from '../../src/cli/commands/completions.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentp-adv-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore Windows temp-dir cleanup race
    }
  }
});

function createMemoryIO(env: NodeJS.ProcessEnv = {}, cwd = process.cwd()) {
  let stdoutBuf = '';
  let stderrBuf = '';
  const io: CliIO = {
    stdout: { write: (c: string) => { stdoutBuf += c; return true; }, isTTY: false },
    stderr: { write: (c: string) => { stderrBuf += c; return true; }, isTTY: false },
    env: { ...process.env, ...env },
    cwd,
  };
  return { io, get stdout() { return stdoutBuf; }, get stderr() { return stderrBuf; } };
}

/** Builds a minimal USTAR tar archive buffer with explicit typeflag support for adversarial tests. */
function buildCustomTarGz(entries: Array<{ name: string; data?: Buffer; typeflag?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = e.data ?? Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    header.write(e.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(e.typeflag ?? '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

describe('Phase 4: Adversarial CLI, Security, Drain & Completion Tests', () => {
  it('enforces non-TTY --json stdout purity across exit codes 0, 2, 3, 4, and 5', async () => {
    const dir = makeTempDir();

    // Exit 0
    const r0 = createMemoryIO({ PIPELINE_DB_DIR: dir, PIPELINE_API_AUTH: 'off' }, dir);
    expect(await runCli(['--version', '--json'], r0.io)).toBe(EXIT_CODE.OK);
    expect(r0.stderr).toBe('');
    expect((JSON.parse(r0.stdout) as CliEnvelope).exitCode).toBe(0);

    // Exit 2 (usage error)
    const r2 = createMemoryIO({ PIPELINE_DB_DIR: dir }, dir);
    expect(await runCli(['completions', 'invalid-shell', '--json'], r2.io)).toBe(EXIT_CODE.USAGE_ERROR);
    expect(r2.stderr).toBe('');
    expect((JSON.parse(r2.stdout) as CliEnvelope).exitCode).toBe(2);

    // Exit 3 (auth missing)
    const r3 = createMemoryIO({ PIPELINE_DB_DIR: dir, PIPELINE_API_AUTH: 'on', PIPELINE_API_TOKEN: '' }, dir);
    expect(await runCli(['auth', 'token', '--json'], r3.io)).toBe(EXIT_CODE.AUTH_OR_POLICY);
    expect(r3.stderr).toBe('');
    expect((JSON.parse(r3.stdout) as CliEnvelope).exitCode).toBe(3);

    // Exit 4 (unreachable API)
    const r4 = createMemoryIO({ PIPELINE_DB_DIR: dir, PIPELINE_API_AUTH: 'off' }, dir);
    expect(await runCli(['status', '--url', 'http://127.0.0.1:1', '--json'], r4.io)).toBe(EXIT_CODE.UPSTREAM_TIMEOUT);
    expect(r4.stderr).toBe('');
    expect((JSON.parse(r4.stdout) as CliEnvelope).exitCode).toBe(4);

    // Exit 5 (gate / integrity failure)
    const badArchive = join(dir, 'bad.tar.gz');
    writeFileSync(badArchive, buildCustomTarGz([{ name: '.env', data: Buffer.from('SECRET=1\n') }]));
    const r5 = createMemoryIO({ PIPELINE_DB_DIR: dir }, dir);
    expect(await runCli(['bundle', 'verify', badArchive, '--json'], r5.io)).toBe(EXIT_CODE.GATE_OR_ROLLBACK);
    expect(r5.stderr).toBe('');
    expect((JSON.parse(r5.stdout) as CliEnvelope).exitCode).toBe(5);
  });

  it('POST /api/admin/drain enforces x-pipeline-client + token auth and transitions server to 503 Retry-After', async () => {
    const token = 'test-drain-secret-token-1234567890';
    const apiAuth = createApiAuthenticator({ token });
    let drained = false;
    const drainController = createDrainController(() => {
      drained = true;
    });

    const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    const handler = createHttpRequestHandler({
      services: { apiAuth },
      directory: { defaultName: () => 'default', get: () => ({} as any), holding: () => undefined, names: () => ['default'] } as any,
      deps: {} as any,
      drainController,
      clientHeader: 'x-pipeline-client',
      sendJson,
      sendJsonUnredacted: sendJson,
      readJson: async (req) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const raw = Buffer.concat(chunks).toString('utf8');
        return raw ? JSON.parse(raw) : {};
      },
      readJsonWithRaw: async () => ({ body: {}, raw: Buffer.alloc(0) }),
    });

    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Missing x-pipeline-client -> 403
      const r403 = await fetch(`${base}/api/admin/drain`, { method: 'POST' });
      expect(r403.status).toBe(403);

      // Missing token -> 401
      const r401 = await fetch(`${base}/api/admin/drain`, {
        method: 'POST',
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(r401.status).toBe(401);

      // Valid token -> 202 and enters draining mode
      const r202 = await fetch(`${base}/api/admin/drain`, {
        method: 'POST',
        headers: { 'x-pipeline-client': 'ui', 'x-pipeline-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ drainMs: 1000 }),
      });
      expect(r202.status).toBe(202);
      const body202 = (await r202.json()) as { ok: boolean; draining: boolean };
      expect(body202.ok).toBe(true);
      expect(body202.draining).toBe(true);

      // Subsequent request while draining -> 503 with Retry-After
      const r503 = await fetch(`${base}/api/health`, {
        headers: { 'x-pipeline-client': 'ui', 'x-pipeline-token': token },
      });
      expect(r503.status).toBe(503);
      expect(r503.headers.get('retry-after')).toBe('2');
      const body503 = (await r503.json()) as { draining: boolean };
      expect(body503.draining).toBe(true);
      expect(drained).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('bundle verify rejects symlinks, path traversal, and corrupt SQLite fixtures with exit 5', () => {
    const dir = makeTempDir();

    // 1. Symlink + path traversal
    const evilTar = join(dir, 'evil.tar.gz');
    const emptyManifest = Buffer.from(
      JSON.stringify({ version: 1, bundleId: 'b1', createdAt: new Date().toISOString(), databases: [], logs: [] })
    );
    writeFileSync(
      evilTar,
      buildCustomTarGz([
        { name: 'manifest.json', data: emptyManifest, typeflag: '0' },
        { name: '../escape.txt', data: Buffer.from('pwn'), typeflag: '0' },
        { name: 'logs/link.log', data: Buffer.alloc(0), typeflag: '2' },
      ])
    );

    const evilReport: BundleVerificationResult = verifySessionBundle(evilTar);
    expect(evilReport.ok).toBe(false);
    expect(evilReport.issues.some((i) => i.code === 'PATH_TRAVERSAL')).toBe(true);
    expect(evilReport.issues.some((i) => i.code === 'FORBIDDEN_ENTRY_TYPE')).toBe(true);

    // 2. Corrupt SQLite DB with matching SHA-256 (must still fail PRAGMA integrity_check)
    const corruptDbBytes = Buffer.from('not-a-valid-sqlite-database-file-bytes');
    const corruptSha = createHash('sha256').update(corruptDbBytes).digest('hex');
    const manifestWithCorruptDb = Buffer.from(
      JSON.stringify({
        version: 1,
        bundleId: 'b2',
        createdAt: new Date().toISOString(),
        databases: [{ name: 'board.db', archivePath: 'db/board.db', bytes: corruptDbBytes.length, sha256: corruptSha }],
        logs: [],
      })
    );
    const corruptTar = join(dir, 'corrupt-db.tar.gz');
    writeFileSync(
      corruptTar,
      buildCustomTarGz([
        { name: 'manifest.json', data: manifestWithCorruptDb, typeflag: '0' },
        { name: 'db/board.db', data: corruptDbBytes, typeflag: '0' },
      ])
    );

    const corruptReport = verifySessionBundle(corruptTar);
    expect(corruptReport.ok).toBe(false);
    expect(corruptReport.issues.some((i) => i.code === 'SQLITE_INTEGRITY_FAILED')).toBe(true);
  });

  it('sanitizeLogText redacts nested JSON headers, opaque Bearer tokens, x-pipeline-token, DSNs, and env vars', () => {
    const raw = [
      JSON.stringify({
        level: 'info',
        headers: {
          authorization: 'Bearer opaque-secret-token-9876543210',
          'x-pipeline-token': 'deadbeef0123456789abcdef',
        },
        db: 'postgres://admin:supersecretpass@db.internal:5432/app',
      }),
      'PIPELINE_GH_TOKEN=gh_custom_secret_value_abc123',
      'x-pipeline-token: 99887766554433221100aabbccddeeff',
    ].join('\n');

    const cleaned = sanitizeLogText(raw);
    expect(cleaned).not.toContain('opaque-secret-token-9876543210');
    expect(cleaned).not.toContain('deadbeef0123456789abcdef');
    expect(cleaned).not.toContain('supersecretpass');
    expect(cleaned).not.toContain('gh_custom_secret_value_abc123');
    expect(cleaned).not.toContain('99887766554433221100aabbccddeeff');
  });

  it('generates shell completions for bash, zsh, fish, and powershell from COMMAND_CATALOG', () => {
    const shells: CompletionShell[] = ['bash', 'zsh', 'fish', 'powershell'];
    for (const shell of shells) {
      const script = generateCompletionScript(shell);
      expect(script.length).toBeGreaterThan(50);
      expect(script).toContain('agentp');
      expect(script).toContain('doctor');
      expect(script).toContain('diagnose');
      expect(script).toContain('verify');
    }
  });

  it('recovers automatically from a stale server.lease.json.lock left by a dead PID', () => {
    const dir = makeTempDir();
    const env: NodeJS.ProcessEnv = { PIPELINE_DB_DIR: dir };
    const leasePath = resolveLeaseFile(env);
    const lockPath = `${leasePath}.lock`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, createdAtMs: Date.now() }), 'utf8');

    const lease = acquireServerLease({ port: 8787, command: 'recovered' }, env);
    expect(lease.pid).toBe(process.pid);
    expect(lease.port).toBe(8787);
  });

  it('sanitizeLogText scrubs multi-line pretty-printed JSON secrets and preserves stack trace line count', () => {
    const raw = [
      'Error: upstream request failed',
      '    at fetchModel (src/core/models/local.ts:42:11)',
      '{',
      '  "authorization": "Bearer multiline-opaque-secret-12345",',
      '  "password": "pretty-printed-db-password",',
      '  "client_secret": "oauth-secret-9999",',
      '  "ok": false',
      '}',
    ].join('\n');

    const cleaned = sanitizeLogText(raw);
    expect(cleaned.split('\n')).toHaveLength(raw.split('\n').length);
    expect(cleaned).toContain('Error: upstream request failed');
    expect(cleaned).toContain('at fetchModel (src/core/models/local.ts:42:11)');
    expect(cleaned).not.toContain('multiline-opaque-secret-12345');
    expect(cleaned).not.toContain('pretty-printed-db-password');
    expect(cleaned).not.toContain('oauth-secret-9999');
  });
});
