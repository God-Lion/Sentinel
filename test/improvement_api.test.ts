import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PROFILES_DIR } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { createServer } from '../src/core/server/index.js';
import { ImprovementStore } from '../src/core/improvement/store.js';
import { ImprovementService } from '../src/core/improvement/service.js';

const TARGET = 'agents/triage.md';

let dir: string;
let manager: ProfileManager;
let service: ImprovementService;
let servers: Array<ReturnType<typeof createServer>> = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improvement-api-'));
  const userDir = path.join(dir, 'profiles');
  fs.mkdirSync(userDir);
  manager = new ProfileManager({
    roots: [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: userDir, builtin: false },
    ],
    refreshMs: 60_000,
  });
  manager.profiles.create({ id: 'mine', name: 'Mine', from: 'godlion' });
  service = new ImprovementService(manager.profiles, () => store);
});
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  fs.rmSync(dir, { recursive: true, force: true });
});

const store = new ImprovementStore();

async function start(improvements?: ImprovementService) {
  const server = createServer(manager, { improvements });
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

const current = () => manager.profiles.readFile('mine', TARGET).content;
const propose = () =>
  service.proposePrompt({ profile: 'mine', target: TARGET, newContent: `${current().trimEnd()}\nName the files you looked at in your reasoning.\n`, rationale: 'Be specific.' });

describe('/api/improvements', () => {
  it('answers 404, saying how to turn it on, when self-improvement is off', async () => {
    const call = await start(undefined);
    const res = await call('/improvements');
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error).toMatch(/PIPELINE_SELF_IMPROVEMENT=1/);
    expect((await call('/improvements/1/approve', { body: {} })).status).toBe(404);
  });

  it('lists proposals without their file text, and shows one with its diff', async () => {
    const call = await start(service);
    const proposal = propose();

    const list = (await (await call('/improvements?profile=mine&status=pending')).json()) as any;
    expect(list.proposals).toHaveLength(1);
    expect(list.proposals[0]).toMatchObject({ id: proposal.id, status: 'pending', profile: 'mine', target: TARGET });
    expect(list.proposals[0].newContent).toBeUndefined();
    expect(((await (await call('/improvements?status=applied')).json()) as any).proposals).toEqual([]);

    const one = (await (await call(`/improvements/${proposal.id}`)).json()) as any;
    expect(one.proposal.newContent).toContain('Name the files you looked at');
    expect(one.diff).toContain('+Name the files you looked at in your reasoning.');
    expect(one).toMatchObject({ added: 1, removed: 0 });
    expect((await call('/improvements/999')).status).toBe(404);
  });

  it('applies on approve, restores on rollback, and says why when a decision is refused', async () => {
    const call = await start(service);
    const proposal = propose();
    const before = current();

    const approved = await call(`/improvements/${proposal.id}/approve`, { body: { decidedBy: 'Dana' } });
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as any).proposal).toMatchObject({ status: 'applied', decidedBy: 'Dana' });
    expect(current()).toContain('Name the files you looked at');

    // Deciding twice is refused, and nothing changes
    const again = await call(`/improvements/${proposal.id}/approve`, { body: {} });
    expect(again.status).toBe(409);
    expect(((await again.json()) as any).error).toMatch(/only a pending one/);

    const rolled = await call(`/improvements/${proposal.id}/rollback`, { body: { note: 'did not help' } });
    expect(rolled.status).toBe(200);
    expect(((await rolled.json()) as any).proposal).toMatchObject({ status: 'rolled_back', note: 'did not help' });
    expect(current()).toBe(before);
  });

  it('rejects a proposal and leaves the profile alone', async () => {
    const call = await start(service);
    const proposal = propose();
    const before = current();

    const res = await call(`/improvements/${proposal.id}/reject`, { body: { note: 'not now' } });

    expect(res.status).toBe(200);
    expect(((await res.json()) as any).proposal).toMatchObject({ status: 'rejected', note: 'not now' });
    expect(current()).toBe(before);
  });

  it('only reads with GET and decides with POST', async () => {
    const call = await start(service);
    const proposal = propose();
    expect((await call(`/improvements/${proposal.id}/approve`, { method: 'GET' })).status).toBe(405);
    expect((await call(`/improvements/${proposal.id}`, { method: 'POST', body: {} })).status).toBe(405);
  });
});
