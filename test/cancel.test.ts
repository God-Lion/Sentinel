import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath, getRunScope } from '../src/core/index.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { createServer } from '../src/core/server/index.js';
import { createInitiativeService, serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

/**
 * A model that answers everyone except `hangOn`, which it holds until the run is stopped (as a real turn does:
 * the run's signal ends it). `reached` resolves once the hanging agent has been asked.
 */
function model(hangOn: string) {
  let reached!: () => void;
  const arrived = new Promise<void>((r) => (reached = r));
  const runAgent = async (agent: LlmAgent) => {
    if (agent.name !== hangOn) return replyFor(agent.name, `[${agent.name}] ok`);
    reached();
    const signal = getRunScope()?.signal;
    await new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(new RunCancelledError());
      signal?.addEventListener('abort', () => reject(new RunCancelledError()), { once: true });
    });
    return '';
  };
  return { runAgent, arrived };
}

const initiative = (id: string, extra: Record<string, unknown> = {}) => ({
  initiativeId: id,
  title: 'Cancellable run',
  description: 'Writes a file, then waits on an agent',
  requestedBy: 'tester',
  isHighImpact: false,
  targetDirectory: 'src',
  fileMutations: [{ filePath: 'src/hello.ts', content: 'export const hello = 1;' }],
  ...extra,
});

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'godlion-cancel-'));
  setWorkspaceRoot(dir);
  setRepoPath(dir);
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const exists = (p: string) => fs.access(p).then(() => true, () => false);

describe('stopping a running initiative', () => {
  // The DevOps agent has no fallback; the code reviewer has one, which must not turn a stop into a "review unavailable"
  it.each(['DevOpsAgent', 'CodeReviewerAgent'])('ends a run held in %s, reverts what it wrote and frees the id', async (hangOn) => {
    const { runAgent, arrived } = model(hangOn);
    const service = createInitiativeService({ runAgent });
    const events: any[] = [];

    const run = service.submit(initiative('init-cancel-1', { workspaceRoot: dir }), (e) => events.push(e));
    const settled = run.then(() => 'finished', (err) => err);
    await arrived;
    expect(await exists(path.join(dir, 'src/hello.ts'))).toBe(true);
    expect(service.runningCount).toBe(1);

    expect(service.cancel('init-cancel-1')).toEqual({ status: 'CANCELLING' });

    const outcome = await settled;
    expect(outcome).toBeInstanceOf(RunCancelledError);
    expect(await exists(path.join(dir, 'src/hello.ts'))).toBe(false);
    expect(service.runningCount).toBe(0);
    expect(service.has('init-cancel-1')).toBe(false);
    expect(events.some((e) => e.component === 'Rollback' && /hello\.ts/.test(e.message))).toBe(true);
    expect(events.some((e) => /stopped by the operator/.test(e.message))).toBe(true);

    // the same task can be started again
    const again = createInitiativeService({ runAgent: async (a: LlmAgent) => replyFor(a.name, 'ok') });
    expect((await again.submit(initiative('init-cancel-1', { workspaceRoot: dir }), () => {})).status).toBe('EXECUTED_SUCCESSFULLY');
  });

  it('discards a run that is waiting for the Co-CEO, so it can no longer be approved', async () => {
    const service = serafort.createInitiativeService({ runAgent: async (a: LlmAgent) => replyFor(a.name, 'ok') });
    const report = await service.submit(initiative('init-cancel-2', { isHighImpact: true, workspaceRoot: dir }), () => {});
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(report.status);
    expect(service.has('init-cancel-2')).toBe(true);

    expect(service.cancel('init-cancel-2')).toEqual({ status: 'CANCELLED' });
    expect(service.has('init-cancel-2')).toBe(false);
    await expect(service.decide('init-cancel-2', { decision: 'APPROVED' }, () => {})).rejects.toMatchObject({ status: 409 });
  });

  it('says 404 for an initiative it does not hold', () => {
    const service = createInitiativeService({ runAgent: async (a: LlmAgent) => replyFor(a.name, 'ok') });
    expect(() => service.cancel('ghost')).toThrow(ServiceError);
    expect(() => service.cancel('ghost')).toThrow(/not running/);
  });

  it('only stops the run it names', async () => {
    const hang = model('DevOpsAgent');
    const service = createInitiativeService({ runAgent: hang.runAgent });
    const a = service.submit(initiative('init-a', { workspaceRoot: dir }), () => {}).then(() => 'finished', (e) => e);
    await hang.arrived;
    // a second, unrelated id is not running
    expect(() => service.cancel('init-b')).toThrow(/not running/);
    expect(service.runningCount).toBe(1);
    service.cancel('init-a');
    expect(await a).toBeInstanceOf(RunCancelledError);
  });
});

describe('POST /api/initiatives/:id/cancel', () => {
  const H = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };
  let server: ReturnType<typeof createServer>;
  let base: string;
  let arrived: Promise<void>;

  beforeEach(async () => {
    const hang = model('DevOpsAgent');
    arrived = hang.arrived;
    server = createServer(createInitiativeService({ runAgent: hang.runAgent }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it('stops the run and ends its stream with a cancelled error', async () => {
    const start = fetch(`${base}/api/initiatives`, { method: 'POST', headers: H, body: JSON.stringify({ initiative: initiative('init-http-1', { workspaceRoot: dir }) }) });
    await arrived;

    const res = await fetch(`${base}/api/initiatives/init-http-1/cancel`, { method: 'POST', headers: H });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ initiativeId: 'init-http-1', status: 'CANCELLING' });

    const text = await (await start).text();
    const last = text.split('\n\n').filter(Boolean).at(-1)!;
    expect(last).toMatch(/^event: error$/m);
    expect(JSON.parse(last.match(/^data: (.+)$/m)![1])).toMatchObject({ cancelled: true });
    expect(await exists(path.join(dir, 'src/hello.ts'))).toBe(false);
  });

  it('answers 404 for a run nobody holds', async () => {
    const res = await fetch(`${base}/api/initiatives/ghost/cancel`, { method: 'POST', headers: H });
    expect(res.status).toBe(404);
  });
});
