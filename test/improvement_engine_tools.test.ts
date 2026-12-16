import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PROFILES_DIR, SELF_IMPROVEMENT_PROFILES_DIR } from '../src/core/app/profile.js';
import { createWorkflowHost } from '../src/core/app/host.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { createServer } from '../src/core/server/index.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { ImprovementService, useImprovementService } from '../src/core/improvement/service.js';
import { isToolPatch } from '../src/core/improvement/tools.js';

const REPO = path.resolve(__dirname, '..');
const HOST_FILE = path.join(REPO, 'src/core/app/host.ts');
const OPS_FILE = path.join(REPO, 'src/core/app/ops/count_words.ts');
const TEST_FILE = path.join(REPO, 'test/count_words.test.ts');

const SOURCE = [
  "import type { OperationHandler } from '../../pipelines/engine.js';",
  '',
  'export const operations: Record<string, OperationHandler> = {',
  '  count_words: (args: { text?: unknown }) => ({ words: String(args.text ?? \'\').trim().split(/\\s+/).filter(Boolean).length }),',
  '};',
  '',
].join('\n');
const TEST = [
  "import { describe, it, expect } from 'vitest';",
  "import { operations } from '../src/core/app/ops/count_words.js';",
  '',
  "describe('count_words', () => {",
  "  it('counts', () => {",
  "    expect(operations.count_words({ text: 'a b c' }, {} as any)).toEqual({ words: 3 });",
  '  });',
  '});',
  '',
].join('\n');

let dir: string;
let manager: ProfileManager;
let store: ImprovementStore;
let service: ImprovementService;
let critic: (prompt: string) => unknown;
let asked: Array<{ agent: string; prompt: string }>;
let servers: Array<ReturnType<typeof createServer>> = [];

const runAgent = async (agent: { name: string }, prompt: string) => {
  asked.push({ agent: agent.name, prompt });
  return JSON.stringify(critic(prompt));
};

const build = (withTools: boolean) => {
  service = new ImprovementService(manager.profiles, () => store, withTools ? { repoRoot: REPO, operationNames: () => Object.keys(createWorkflowHost().operations) } : undefined);
  useImprovementService(service);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improvement-tools-'));
  const userDir = path.join(dir, 'profiles');
  fs.mkdirSync(userDir);
  asked = [];
  store = new ImprovementStore();
  useImprovementStore(store);
  manager = new ProfileManager({
    roots: [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: SELF_IMPROVEMENT_PROFILES_DIR, builtin: true },
      { dir: userDir, builtin: false },
    ],
    refreshMs: 60_000,
    runAgent: runAgent as any,
  });
  manager.profiles.create({ id: 'mine', name: 'Mine', from: 'godlion' });
  build(true);
});
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  useImprovementService(undefined);
  useImprovementStore(new ImprovementStore());
  fs.rmSync(dir, { recursive: true, force: true });
});

const recordRuns = (profile = 'mine') => {
  store.recordRun({ initiativeId: `a-${Math.random()}`, profile, workspace: '/w', archetype: 'ENGINEERING_FEATURE', activeAgents: [], status: 'FAILED_EXECUTION', gatePassed: false, attempts: 3, durationMs: 5, title: 'Summarise the changelog', error: 'agent miscounted the words in the changelog' });
  store.recordRun({ initiativeId: `b-${Math.random()}`, profile, workspace: '/w', archetype: 'ENGINEERING_FEATURE', activeAgents: [], status: 'EXECUTED_SUCCESSFULLY', gatePassed: true, attempts: 1, durationMs: 5, title: 'Add login' });
};
const proposal = (over: Record<string, unknown> = {}) => ({ change: true, name: 'count_words', source: SOURCE, test: TEST, rationale: 'Agents miscount words, so a deterministic counter helps.', ...over });
const reflect = (targetDirectory: string, id = `reflect-${Math.random()}`) =>
  manager.get('improver').service.submit({ initiativeId: id, title: `Reflect on ${targetDirectory}`, description: '', requestedBy: 'tester', targetDirectory }, () => {}) as Promise<any>;
const statusOf = async (target: string) => {
  const err = await reflect(target).then(() => undefined, (e) => e);
  return err instanceof ServiceError ? err.status : err ? -1 : undefined;
};
const untouched = () => {
  expect(fs.existsSync(OPS_FILE)).toBe(false);
  expect(fs.existsSync(TEST_FILE)).toBe(false);
};

describe('proposing an engine tool', () => {
  it('shows the critic the runs and the operations that exist, and keeps a patch for review without applying anything', async () => {
    recordRuns();
    critic = () => proposal();
    const hostBefore = fs.readFileSync(HOST_FILE, 'utf8');

    const report = await reflect('mine/tools');

    expect(asked.map((a) => a.agent)).toEqual(['ToolProposerAgent']);
    expect(asked[0].prompt).toContain('"mine" team');
    expect(asked[0].prompt).toContain('agent miscounted the words in the changelog');
    expect(asked[0].prompt).toMatch(/Operations the engine already provides.*record_attempt/);
    expect(asked[0].prompt).toContain('export const operations');

    expect(report.proposal).toMatchObject({ submitted: true, status: 'pending' });
    expect(report.summary).toMatch(/Proposal \d+ for a new engine tool is waiting for review. It is a patch to apply by hand/);
    const [kept] = service.list({ profile: 'mine' });
    expect(kept).toMatchObject({ level: 3, status: 'pending', target: 'src/core/app/ops/count_words.ts', large: true });
    expect(isToolPatch('count_words', kept.newContent)).toBe(true);
    expect(kept.findings.join(' ')).toMatch(/lint, not a sandbox/);
    // Two new files, one import line, and the registration line, which is replaced by itself with the new entry
    expect(service.diff(kept.id)).toMatchObject({ added: expect.any(Number), removed: 1 });
    expect(service.diff(kept.id).diff).toContain('+++ b/src/core/app/ops/count_words.ts');
    expect(service.patch(kept.id)).toEqual({ name: 'count_words.patch', patch: kept.newContent });

    // Nothing was written to the source tree
    untouched();
    expect(fs.readFileSync(HOST_FILE, 'utf8')).toBe(hostBefore);
  });

  it('is never applied by the service: approval and rollback are refused, a person marks it applied', async () => {
    recordRuns();
    critic = () => proposal();
    await reflect('mine/tools');
    const [kept] = service.list();

    expect(() => service.approve(kept.id)).toThrow(/apply it by hand/);
    expect(service.get(kept.id).status).toBe('pending');
    untouched();

    const applied = service.markApplied(kept.id, 'Dana');
    expect(applied).toMatchObject({ status: 'applied', decidedBy: 'Dana', note: 'Applied by hand.' });
    expect(() => service.rollback(kept.id)).toThrow(/reverted by hand/);
    expect(service.patch(kept.id).name).toBe('count_words.patch');
    expect(() => service.markApplied(kept.id)).toThrow(/only a pending one/);
    untouched();
  });

  it('keeps a proposal that breaks the rules as invalid, with the files as they came and no patch', async () => {
    recordRuns();
    critic = () => proposal({ source: `import { spawn } from 'node:child_process';\n${SOURCE}` });

    const report = await reflect('mine/tools');

    expect(report.proposal).toMatchObject({ submitted: false, status: 'invalid' });
    expect(report.summary).toMatch(/did not pass the rules/);
    const [kept] = service.list({ status: 'invalid' });
    expect(kept.findings.join(' ')).toMatch(/imports "node:child_process"|starts processes/);
    expect(kept.newContent).toContain('// src/core/app/ops/count_words.ts');
    expect(kept.newContent).toContain('// test/count_words.test.ts');
    expect(() => service.patch(kept.id)).toThrow(/did not pass the rules/);
    untouched();
  });

  it('refuses a tool whose operation already exists', async () => {
    recordRuns();
    critic = () => proposal({ name: 'record_attempt', source: SOURCE.replace('count_words', 'record_attempt'), test: TEST.split('count_words').join('record_attempt') });
    const report = await reflect('mine/tools');
    expect(report.proposal.status).toBe('invalid');
    expect(service.list({ status: 'invalid' })[0].findings.join(' ')).toMatch(/operation "record_attempt" already exists/);
  });

  it('asks the model nothing when there are no runs, and keeps nothing when the critic declines', async () => {
    critic = () => proposal();
    const empty = await reflect('mine/tools');
    expect(asked).toEqual([]);
    expect(empty.summary).toMatch(/No runs of mine have been recorded/);

    recordRuns();
    critic = () => ({ change: false, name: '', source: '', test: '', rationale: 'No gap.' });
    const declined = await reflect('mine/tools');
    expect(declined.summary).toMatch(/found no missing capability/);
    expect(service.list()).toEqual([]);
  });

  it('can learn from the runs of a built-in profile, since it changes no profile', async () => {
    recordRuns('godlion');
    critic = () => proposal();
    const report = await reflect('godlion/tools');
    expect(report.proposal.status).toBe('pending');
    expect(service.list()[0].profile).toBe('godlion');
  });

  it('says so when the server has no source tree to patch', async () => {
    build(false);
    recordRuns();
    critic = () => proposal();
    expect(await statusOf('mine/tools')).toBe(503);
    expect(asked).toEqual([]);
  });

  it.each([
    ['improver/tools', 409], // the improver is never a target
    ['nobody/tools', 404],
    ['Bad_Name/tools', 400],
  ])('refuses the target "%s"', async (target, status) => {
    critic = () => proposal();
    expect(await statusOf(target)).toBe(status);
    expect(asked).toEqual([]);
  });

  it('still reflects on an agent whose name is not "tools"', async () => {
    recordRuns();
    critic = () => ({ change: false, newContent: '', rationale: 'No pattern.' });
    await reflect('mine/triage');
    expect(asked.map((a) => a.agent)).toEqual(['SelfCriticAgent']);
  });
});

describe('the patch over HTTP', () => {
  async function start() {
    const server = createServer(manager, { improvements: service });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    return (route: string, init: { method?: string; body?: unknown } = {}) =>
      fetch(`${base}${route}`, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json' },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
  }

  it('hands out the patch as a download, and records that it was applied by hand', async () => {
    recordRuns();
    critic = () => proposal();
    await reflect('mine/tools');
    const [kept] = service.list();
    const call = await start();

    const res = await call(`/improvements/${kept.id}/patch`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="count_words.patch"');
    expect(res.headers.get('content-type')).toMatch(/text\/x-diff/);
    expect(await res.text()).toBe(kept.newContent);

    expect((await call(`/improvements/${kept.id}/approve`, { body: {} })).status).toBe(409);
    const applied = await call(`/improvements/${kept.id}/applied`, { body: { decidedBy: 'Dana', note: 'applied with git apply' } });
    expect(applied.status).toBe(200);
    expect(((await applied.json()) as any).proposal).toMatchObject({ status: 'applied', decidedBy: 'Dana', note: 'applied with git apply' });
    expect((await call(`/improvements/${kept.id}/patch`, { method: 'POST', body: {} })).status).toBe(405);
  });

  it('has no patch for a prompt proposal or an invalid tool', async () => {
    recordRuns();
    critic = () => proposal({ source: 'export const operations = {};\n' });
    await reflect('mine/tools');
    const [invalid] = service.list({ status: 'invalid' });
    const prompt = service.proposePrompt({ profile: 'mine', target: 'agents/triage.md', newContent: `${manager.profiles.readFile('mine', 'agents/triage.md').content.trimEnd()}\nName the files you read.\n`, rationale: 'x' });
    const call = await start();

    expect((await call(`/improvements/${invalid.id}/patch`)).status).toBe(409);
    expect((await call(`/improvements/${prompt.id}/patch`)).status).toBe(409);
    expect((await call(`/improvements/${prompt.id}/applied`, { body: {} })).status).toBe(409);
  });
});
