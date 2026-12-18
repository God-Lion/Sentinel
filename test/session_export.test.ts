import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import {
  exportSessionBundle,
  listSessionBundles,
  resolveSessionBundleFile,
  type SessionBundleManifest,
} from '../src/core/utils/session_export.js';
import { createServer } from '../src/core/server/index.js';
import { setWorkspaceRoot } from '../src/core/runtime/tools.js';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { ChannelGateway, WebAdapter, isSessionExportRequest } from '../src/core/channels/index.js';
import { createInitiativeService } from './support/apps.js';
import { FakeLauncher } from './support/fake_launcher.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());

/** Minimal POSIX ustar reader for verifying generated `.tar.gz` archives in tests. */
function parseTarGz(gz: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(gz);
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeOctal = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOctal || '0', 8);
    offset += 512;
    files.set(fullName, Buffer.from(tar.subarray(offset, offset + size)));
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

function createSampleDb(filePath: string, table: string, value: string): void {
  const db = new Database(filePath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, val TEXT NOT NULL);`);
    db.prepare(`INSERT INTO ${table} (val) VALUES (?)`).run(value);
  } finally {
    db.close();
  }
}

describe('Colab Session-Bundle Exporter', () => {
  let root: string;
  let dbDir: string;
  let logsDir: string;
  let outputDir: string;
  let prevExportDir: string | undefined;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'session-export-'));
    dbDir = path.join(root, 'db');
    logsDir = path.join(root, 'logs');
    outputDir = path.join(root, 'exports');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    // Initialize git repo
    await git(root, 'init', '-q', '-b', 'main');
    await git(root, 'config', 'user.email', 'owner@godlion.local');
    await git(root, 'config', 'user.name', 'God-Lion Owner');
    await fs.writeFile(path.join(root, 'README.md'), '# test\n');
    await git(root, 'add', '-A');
    await git(root, 'commit', '-q', '-m', 'initial commit');

    // Create sample session SQLite DBs + secret files that MUST be excluded
    createSampleDb(path.join(dbDir, 'board.db'), 'tasks', 'TASK-1');
    createSampleDb(path.join(dbDir, 'chat.db'), 'messages', 'hello seraph');
    createSampleDb(path.join(dbDir, 'memory.db'), 'memories', 'colab memory');
    createSampleDb(path.join(dbDir, 'lessons.db'), 'lessons', 'lesson 1');
    createSampleDb(path.join(dbDir, 'preferences.db'), 'prefs', 'footer');
    await fs.writeFile(path.join(dbDir, 'api-token'), 'super-secret-api-token-value');
    await fs.writeFile(path.join(root, '.env'), 'GEMINI_API_KEY=AIzaSySecretEnvKey123456789012345678901234\n');

    // Create log with embedded secret to verify CWE-532 redaction
    await fs.writeFile(
      path.join(logsDir, 'server.log'),
      'INFO boot ok\nWARN leaked key sk-1234567890abcdef1234567890abcdef and ghp_abcdefghijklmnopqrstuvwxyz123456\n'
    );

    prevExportDir = process.env.PIPELINE_SESSION_EXPORT_DIR;
    process.env.PIPELINE_SESSION_EXPORT_DIR = outputDir;
    setWorkspaceRoot(root);
  });

  afterEach(async () => {
    if (prevExportDir === undefined) delete process.env.PIPELINE_SESSION_EXPORT_DIR;
    else process.env.PIPELINE_SESSION_EXPORT_DIR = prevExportDir;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('packages WAL-safe DBs, sanitized logs, git state, and manifest while excluding secrets', async () => {
    const result = await exportSessionBundle({
      rootDir: root,
      dbDir,
      logsDir,
      outputDir,
      label: 'colab',
      extraLogFiles: [],
      now: () => Date.UTC(2026, 11, 17, 22, 0, 0),
    });

    expect(result.fileName).toBe('session-2026-12-17T22-00-00-000Z-colab.tar.gz');
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);

    const archiveBytes = await fs.readFile(result.filePath);
    const entries = parseTarGz(archiveBytes);

    // Included databases
    expect(entries.has('manifest.json')).toBe(true);
    expect(entries.has('git-state.json')).toBe(true);
    expect(entries.has('db/board.db')).toBe(true);
    expect(entries.has('db/chat.db')).toBe(true);
    expect(entries.has('db/memory.db')).toBe(true);
    expect(entries.has('db/lessons.db')).toBe(true);
    expect(entries.has('db/preferences.db')).toBe(true);
    expect(entries.has('logs/server.log')).toBe(true);

    // Excluded secrets & sidecars
    expect(entries.has('.env')).toBe(false);
    expect(entries.has('db/api-token')).toBe(false);
    expect([...entries.keys()].some((k) => k.endsWith('-wal') || k.endsWith('-shm'))).toBe(false);

    // Log redaction verified
    const logContent = entries.get('logs/server.log')!.toString('utf8');
    expect(logContent).toContain('INFO boot ok');
    expect(logContent).not.toContain('sk-1234567890abcdef1234567890abcdef');
    expect(logContent).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
    expect(logContent).toContain('[REDACTED_KEY]');

    // Manifest metadata & git state verified
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as SessionBundleManifest;
    expect(manifest.sanitized).toBe(true);
    expect(manifest.git.available).toBe(true);
    expect(manifest.git.branch).toBe('main');
    expect(manifest.git.recentCommits[0]?.subject).toBe('initial commit');
    expect(manifest.databases.map((d) => d.name)).toEqual([
      'board.db',
      'chat.db',
      'memory.db',
      'lessons.db',
      'preferences.db',
    ]);

    // List and path-traversal protection
    const listed = listSessionBundles(outputDir);
    expect(listed.map((b) => b.bundleId)).toEqual([result.bundleId]);
    expect(resolveSessionBundleFile(result.bundleId, outputDir)).toBe(result.filePath);
    expect(resolveSessionBundleFile('../.env', outputDir)).toBeUndefined();
  });

  it('serves GET /api/session/export, POST /api/session/export, and GET /api/session/exports/:id', async () => {
    const server = createServer(createInitiativeService());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // 1. GET /api/session/export returns a real .tar.gz archive
      const dlRes = await fetch(`${base}/api/session/export?label=http`, {
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get('content-type')).toBe('application/gzip');
      expect(dlRes.headers.get('content-disposition')).toContain('attachment; filename="session-');
      const bundleId = dlRes.headers.get('x-session-bundle-id');
      expect(bundleId).toBeTruthy();

      const gzBuf = Buffer.from(await dlRes.arrayBuffer());
      const entries = parseTarGz(gzBuf);
      expect(entries.has('manifest.json')).toBe(true);
      expect(entries.has('git-state.json')).toBe(true);

      // 2. GET /api/session/exports lists the created bundle
      const listRes = await fetch(`${base}/api/session/exports`, {
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { bundles: Array<{ bundleId: string; downloadUrl: string }> };
      expect(listJson.bundles.some((b) => b.bundleId === bundleId)).toBe(true);

      // 3. GET /api/session/exports/:id downloads the saved archive
      const byIdRes = await fetch(`${base}/api/session/exports/${encodeURIComponent(bundleId!)}`, {
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(byIdRes.status).toBe(200);
      expect(byIdRes.headers.get('content-type')).toBe('application/gzip');

      // 4. POST /api/session/export returns JSON metadata with downloadUrl
      const postRes = await fetch(`${base}/api/session/export`, {
        method: 'POST',
        headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'colab-post' }),
      });
      expect(postRes.status).toBe(201);
      const postJson = (await postRes.json()) as { bundleId: string; downloadUrl: string; manifest: SessionBundleManifest };
      expect(postJson.bundleId).toContain('colab-post');
      expect(postJson.downloadUrl).toBe(`/api/session/exports/${encodeURIComponent(postJson.bundleId)}`);
      expect(postJson.manifest.sanitized).toBe(true);

      // 5. Rejects traversal / unknown IDs
      const badRes = await fetch(`${base}/api/session/exports/..%2F.env`, {
        headers: { 'x-pipeline-client': 'ui' },
      });
      expect(badRes.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('wires chat export requests directly to the exporter instead of spawning tasks or fake promises', async () => {
    expect(isSessionExportRequest('export memories, artifacts, to-do, and run state from Colab for the next session')).toBe(true);
    expect(isSessionExportRequest('can you package my session bundle?')).toBe(true);
    expect(isSessionExportRequest('how do I export a function in TypeScript?')).toBe(false);

    const boardStore = new BoardStore(':memory:');
    const launcher = new FakeLauncher();
    const board = new BoardService({ store: boardStore, launcher, artifactsOf: async () => [], log: () => {} });
    useBoardService(board);
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({ adapters: [web], board, launcher, defaultApp: 'godlion', log: () => {} });
    await gateway.start();

    try {
      const reply = await web.dispatch(
        'Can you export my memories, artifacts, to-do, and run state from Colab for the next session?',
        'owner',
        { threadId: 't-export-1' }
      );
      expect(reply.text).toContain('Session Bundle Exported');
      expect(reply.text).toContain('/api/session/exports/');
      expect(reply.text).toContain('bash scripts/export_session_bundle.sh');
      expect(reply.text).not.toMatch(/engineering team/i);
      expect(board.snapshot().tasks).toHaveLength(0);
      expect(listSessionBundles(outputDir).length).toBe(1);
    } finally {
      await gateway.stop();
      useBoardService(undefined);
      boardStore.close();
    }
  });
});
