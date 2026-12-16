import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { createInitiativeService } from './support/apps.js';
import { createServer, describeRunError } from '../src/core/server/index.js';
import { DailyLogWriter, dailyLogName } from '../src/core/server/log_writer.js';

describe('describeRunError', () => {
  it('logs a refused request as a warning with its status, not as a failed run', () => {
    expect(describeRunError(new ServiceError(409, "Initiative 'T' is already running"))).toEqual({
      level: 'warn',
      message: "request rejected (409): Initiative 'T' is already running",
    });
    expect(describeRunError(new ServiceError(400, 'Body must be valid JSON')).level).toBe('warn');
  });

  it('keeps real failures as errors', () => {
    expect(describeRunError(new Error('SoftwareEngineerAgent returned no text'))).toEqual({
      level: 'error',
      message: 'run failed: SoftwareEngineerAgent returned no text',
    });
    expect(describeRunError(new ServiceError(500, 'boom')).level).toBe('error');
    expect(describeRunError('plain string')).toEqual({ level: 'error', message: 'run failed: plain string' });
  });
});

describe('submitting a task that is still running', () => {
  let logDir: string;
  let ws: string;
  let server: ReturnType<typeof createServer>;

  beforeEach(async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-dup-logs-'));
    ws = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-dup-ws-'));
    setWorkspaceRoot(ws);
    setRepoPath(ws);
  });
  afterEach(async () => {
    await new Promise<void>((r) => server?.close(() => r()));
    await fs.rm(logDir, { recursive: true, force: true });
    await fs.rm(ws, { recursive: true, force: true });
  });

  it('rejects the duplicate with 409 and logs a warning, leaving the first run untouched', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const writer = new DailyLogWriter({ dir: logDir });
    server = createServer(
      createInitiativeService({
        runAgent: async (a: LlmAgent) => {
          await gate; // hold the first run open
          return `[${a.name}] answer`;
        },
      }),
      { logWriter: writer }
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/initiatives`;
    const send = () =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-pipeline-client': 'ui' },
        body: JSON.stringify({
          initiative: {
            initiativeId: 'TASK-DUP',
            title: 'what is in this repo',
            description: 'what is in this repo',
            requestedBy: 'tester',
            isHighImpact: false,
            targetDirectory: 'src',
            workspaceRoot: ws,
          },
        }),
      });

    const first = send();
    // Wait until the first run is really in flight before submitting the duplicate
    for (let i = 0; i < 100 && !(await fs.readFile(writer.currentFile(), 'utf-8').catch(() => '')).includes('WorkspaceAnalystAgent'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const second = await send();
    expect(second.status).toBe(409);

    release();
    const firstBody = await (await first).text();
    expect(firstBody).toContain('EXECUTED_SUCCESSFULLY');

    await writer.flush();
    const lines = (await fs.readFile(path.join(logDir, dailyLogName(Date.now())), 'utf-8')).trimEnd().split('\n');
    expect(lines.some((l) => / WARN {4}\[run:[0-9a-f]{8}\]\[Server\] request rejected \(409\): Initiative 'TASK-DUP' is already running$/.test(l))).toBe(true);
    // The rejection is not logged as a failed run
    expect(lines.some((l) => l.includes('run failed'))).toBe(false);
  });
});
