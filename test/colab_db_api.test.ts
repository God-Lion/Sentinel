import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as http from 'node:http';
import { gunzipSync } from 'node:zlib';
import {
  ColabDbService,
  type ColabDbParsedReport,
  type ColabDbRunner,
} from '../src/core/server/colab_db_service.js';
import { createColabDbRoutes } from '../src/core/server/api/colab_db.js';
import type { ApiContext, ApiDeps } from '../src/core/server/api/types.js';

const tmpDirs: string[] = [];

async function makeTempWorkspace(): Promise<{ rootDir: string; outDir: string; scriptPath: string }> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'colab-db-test-'));
  tmpDirs.push(rootDir);
  const scriptsDir = path.join(rootDir, 'scripts');
  await fs.mkdir(scriptsDir, { recursive: true });
  const scriptPath = path.join(scriptsDir, 'pull_colab_db.py');
  await fs.writeFile(scriptPath, '# mock script\n', 'utf8');
  return { rootDir, outDir: path.join(rootDir, 'colab-db'), scriptPath };
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createFakeApiContext(method: string, pathnameAndQuery: string, body?: unknown) {
  let status = 0;
  let headers: Record<string, string> = {};
  let rawBytes = Buffer.alloc(0);
  let jsonBody: unknown;

  const res = {
    writeHead(code: number, hdrs: Record<string, string> = {}) {
      status = code;
      headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(chunk?: string | Buffer) {
      if (chunk) rawBytes = Buffer.concat([rawBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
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
      rawBytes = Buffer.from(JSON.stringify(payload));
    },
    sendJsonUnredacted: (_res, code, payload) => {
      status = code;
      jsonBody = payload;
      rawBytes = Buffer.from(JSON.stringify(payload));
    },
    readJson: async () => body ?? {},
    readJsonWithRaw: async () => ({ raw: Buffer.from(JSON.stringify(body ?? {})), json: body ?? {} }),
    isChannelWebhook: false,
  };

  return {
    rq,
    result: () => ({ status, headers, rawBytes, jsonBody }),
  };
}

const SAMPLE_REPORT: ColabDbParsedReport = {
  pulled_at: '2026-12-20T15:00:00+00:00',
  source: '/content/agent_pipline/db',
  totals: { databases_found: 1, exported: 1, integrity_ok: 1, with_errors: 0, total_rows: 12 },
  databases: [
    {
      database: 'board.db',
      raw_file: 'raw/board.db',
      json_file: 'json/board.json',
      integrity: 'ok',
      table_counts: { tasks: 12 },
      total_rows: 12,
    },
  ],
  errors: [],
};

describe('ColabDbService & /api/colab/db/* routes', () => {
  it('builds allowlisted script arguments for ssh, drive, and archive modes', async () => {
    const { rootDir, outDir, scriptPath } = await makeTempWorkspace();
    const driveDir = path.join(rootDir, 'drive-sync');
    await fs.mkdir(driveDir, { recursive: true });
    const archivePath = path.join(rootDir, 'snap.tar.gz');
    await fs.writeFile(archivePath, Buffer.from([0x1f, 0x8b]));

    const service = new ColabDbService({
      rootDir,
      outDir,
      env: { PIPELINE_COLAB_DB_ALLOWED_ROOTS: rootDir },
      runner: { detectPython: () => 'python', run: async () => ({ exitCode: 0 }) },
    });

    const ssh = service.buildScriptArgs({ mode: 'ssh', session: 'gpu-1', remoteDbDir: '/content/db', force: false });
    expect(ssh.args).toEqual([
      scriptPath,
      '--out-dir',
      outDir,
      '--session',
      'gpu-1',
      '--remote-db-dir',
      '/content/db',
      '--no-force',
      '--cleanup-stage',
    ]);

    const drive = service.buildScriptArgs({ mode: 'drive', sourceDir: driveDir });
    expect(drive.args).toEqual([scriptPath, '--out-dir', outDir, '--source-dir', driveDir, '--cleanup-stage']);

    const archive = service.buildScriptArgs({ mode: 'archive', sourceArchive: archivePath, cleanupStage: false });
    expect(archive.args).toEqual([scriptPath, '--out-dir', outDir, '--source-archive', archivePath]);
  });

  it('rejects path traversal, invalid session names, non-archives, and paths outside allowed roots', async () => {
    const { rootDir, outDir } = await makeTempWorkspace();
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'colab-outside-'));
    tmpDirs.push(outsideDir);
    const badFile = path.join(rootDir, 'not-an-archive.txt');
    await fs.writeFile(badFile, 'hello', 'utf8');

    const service = new ColabDbService({
      rootDir,
      outDir,
      env: { PIPELINE_COLAB_DB_ALLOWED_ROOTS: rootDir },
      runner: { detectPython: () => 'python', run: async () => ({ exitCode: 0 }) },
    });

    expect(() => service.buildScriptArgs({ mode: 'ssh', session: 'bad;rm -rf /' })).toThrow(/Invalid Colab session/);
    expect(() => service.buildScriptArgs({ mode: 'ssh', remoteDbDir: '/content/../etc' })).toThrow(/Invalid remote DB/);
    expect(() => service.buildScriptArgs({ mode: 'drive', sourceDir: '../escape' })).toThrow(/parent-directory traversal/);
    expect(() => service.buildScriptArgs({ mode: 'drive', sourceDir: outsideDir })).toThrow(/PIPELINE_COLAB_DB_ALLOWED_ROOTS/);
    expect(() => service.buildScriptArgs({ mode: 'archive', sourceArchive: badFile })).toThrow(/\.tar\.gz or \.tgz/);
  });

  it('runs a pull job, redacts secrets in logs, blocks concurrent pulls, and serves bundle/json/summary exports', async () => {
    const { rootDir, outDir } = await makeTempWorkspace();
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const runner: ColabDbRunner = {
      detectPython: () => 'python',
      async run(cmd, args, options) {
        calls.push({ cmd, args });
        options.onLine('Connecting with token ghp_1234567890abcdefghijklmnopqrstuvwxyz');
        await runGate;
        await fs.mkdir(path.join(outDir, 'json'), { recursive: true });
        await fs.mkdir(path.join(outDir, 'raw'), { recursive: true });
        await fs.writeFile(path.join(outDir, 'parsed_db.json'), JSON.stringify(SAMPLE_REPORT), 'utf8');
        await fs.writeFile(path.join(outDir, 'summary.md'), '# Colab DB Extraction Summary\n', 'utf8');
        await fs.writeFile(path.join(outDir, 'json', 'board.json'), '{"tables":{}}', 'utf8');
        await fs.writeFile(path.join(outDir, 'raw', 'board.db'), Buffer.from('SQLite format 3\0'));
        options.onLine('Extracted 1 databases (1 exported, 0 errors)');
        return { exitCode: 0 };
      },
    };

    const service = new ColabDbService({
      rootDir,
      outDir,
      env: {},
      runner,
      now: () => new Date('2026-12-20T15:05:00.000Z'),
    });
    const routes = createColabDbRoutes(service);
    const deps = {} as ApiDeps;

    // 1. Initial status: exportable=false
    const statusBefore = createFakeApiContext('GET', '/api/colab/db/status');
    await routes(statusBefore.rq, deps);
    expect(statusBefore.result().status).toBe(200);
    expect((statusBefore.result().jsonBody as { exportable: boolean }).exportable).toBe(false);

    // 2. Start pull -> 202
    const startCtx = createFakeApiContext('POST', '/api/colab/db/pull', { mode: 'ssh' });
    await routes(startCtx.rq, deps);
    expect(startCtx.result().status).toBe(202);
    const startedJob = (startCtx.result().jsonBody as { job: { id: string; status: string } }).job;
    expect(startedJob.status).toBe('running');
    expect(calls).toHaveLength(1);

    // 3. Concurrent pull -> 409 ServiceError
    const dupCtx = createFakeApiContext('POST', '/api/colab/db/pull', { mode: 'ssh' });
    await expect(routes(dupCtx.rq, deps)).rejects.toMatchObject({ status: 409 });

    // Finish job
    releaseRun();
    await new Promise((r) => setTimeout(r, 25));

    // 4. Poll job -> succeeded, secret redacted
    const jobCtx = createFakeApiContext('GET', `/api/colab/db/jobs/${encodeURIComponent(startedJob.id)}`);
    await routes(jobCtx.rq, deps);
    expect(jobCtx.result().status).toBe(200);
    const finishedJob = (jobCtx.result().jsonBody as { job: { status: string; logs: string[]; report: ColabDbParsedReport } }).job;
    expect(finishedJob.status).toBe('succeeded');
    expect(finishedJob.logs.join('\n')).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz');
    expect(finishedJob.report.totals.exported).toBe(1);

    // 5. Export bundle (.tar.gz)
    const bundleCtx = createFakeApiContext('GET', '/api/colab/db/export?format=bundle');
    await routes(bundleCtx.rq, deps);
    expect(bundleCtx.result().status).toBe(200);
    expect(bundleCtx.result().headers['content-type']).toBe('application/gzip');
    expect(bundleCtx.result().headers['content-disposition']).toMatch(/attachment; filename="colab-db-.*\.tar\.gz"/);
    expect(bundleCtx.result().headers['x-colab-db-sha256']).toMatch(/^[a-f0-9]{64}$/);
    const tarText = gunzipSync(bundleCtx.result().rawBytes).toString('utf8');
    expect(tarText).toContain('parsed_db.json');
    expect(tarText).toContain('raw/board.db');

    // 6. Export json & summary
    const jsonCtx = createFakeApiContext('GET', '/api/colab/db/export?format=json');
    await routes(jsonCtx.rq, deps);
    expect(jsonCtx.result().status).toBe(200);
    expect(jsonCtx.result().headers['content-disposition']).toContain('colab-db-parsed.json');

    const summaryCtx = createFakeApiContext('GET', '/api/colab/db/export?format=summary');
    await routes(summaryCtx.rq, deps);
    expect(summaryCtx.result().status).toBe(200);
    expect(summaryCtx.result().headers['content-disposition']).toContain('colab-db-summary.md');
  });

  it('returns 403 when disabled by PIPELINE_COLAB_DB_ENABLED=false', async () => {
    const { rootDir, outDir } = await makeTempWorkspace();
    const service = new ColabDbService({
      rootDir,
      outDir,
      env: { PIPELINE_COLAB_DB_ENABLED: 'false' },
      runner: { detectPython: () => 'python', run: async () => ({ exitCode: 0 }) },
    });
    expect(service.getStatus().enabled).toBe(false);
    expect(() => service.startPull({ mode: 'ssh' })).toThrow(/disabled/);
  });
});
