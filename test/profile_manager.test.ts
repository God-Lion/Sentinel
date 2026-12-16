import { describe, it, expect, beforeEach, afterEach } from 'vitest';
// These tests connect throw-away folders under the temp dir; the safe default would confine runs to the workspace
process.env.PIPELINE_ALLOWED_ROOTS = '*';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PROFILES_DIR } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { createServer, APP_HEADER } from '../src/core/server/index.js';

let userDir: string;
let workspace: string;

const roots = () => [
  { dir: BUILTIN_PROFILES_DIR, builtin: true },
  { dir: userDir, builtin: false },
];
const runAgent = async (agent: { name: string }) => `[${agent.name}] ok`;
const manager = (options: ConstructorParameters<typeof ProfileManager>[0] = {}) =>
  new ProfileManager({ roots: roots(), runAgent, refreshMs: 0, ...options });

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
};
const profile = (id: string, manifest: string, files: Record<string, string> = {}) => {
  write(path.join(userDir, id, 'profile.yaml'), `id: ${id}\n${manifest}\n`);
  for (const [file, text] of Object.entries(files)) write(path.join(userDir, id, file), text);
};
const agent = (name: string, description: string, tools = 'read_file') =>
  `---\nname: ${name}\ndescription: ${description}\ntools: ${tools}\n---\nYou are ${name}.\n`;
const editAgent = (id: string, name: string, description: string, tools?: string) =>
  write(path.join(userDir, id, 'agents', `${name}.md`), agent(name, description, tools));
const descriptionOf = (m: ProfileManager, id: string, definition: string) =>
  m.get(id).catalog!().agents.find((a) => a.definition === definition)?.description;

/** Makes the next fingerprint differ even on a file system with coarse modification times. */
const touchLater = (file: string) => {
  const later = new Date(Date.now() + 5000 + Math.random() * 1000);
  fs.utimesSync(file, later, later);
};

const strategic = (initiativeId: string) => ({
  initiativeId,
  title: 'Charter',
  description: 'A server-run initiative that runs through the real pipeline',
  requestedBy: 'tester',
  isHighImpact: true,
  workspaceRoot: workspace,
});

beforeEach(() => {
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-manager-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-manager-ws-'));
});
afterEach(() => {
  fs.rmSync(userDir, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('ProfileManager: what it hosts', () => {
  it('builds a profile when it is first used, not before', () => {
    const m = manager();
    expect(m.names()).toEqual(['godlion', 'serafort', 'assistant']);
    expect(m.defaultName()).toBe('godlion');
    expect(m.overview().profiles.map((p) => [p.id, p.status])).toEqual([['godlion', 'unloaded'], ['serafort', 'unloaded'], ['assistant', 'unloaded']]);

    m.get('serafort');
    const listed = Object.fromEntries(m.overview().profiles.map((p) => [p.id, p]));
    expect(listed.serafort).toMatchObject({ status: 'loaded', workflow: 'enterprise', builtin: true, runs: 0 });
    expect(listed.serafort.loadedAt).toBeDefined();
    expect(listed.godlion.status).toBe('unloaded');
  });

  it('finds a profile created after it started, and serves it', () => {
    const m = manager();
    expect(m.names()).not.toContain('late-team');
    profile('late-team', 'name: Late team\nextends: godlion');
    expect(m.names()).toEqual(['godlion', 'serafort', 'assistant', 'late-team']);
    expect(m.get('late-team').catalog!().agents.map((a) => a.definition)).toContain('dev-ops');
    expect(m.overview().profiles.find((p) => p.id === 'late-team')).toMatchObject({ name: 'Late team', extends: 'godlion', builtin: false, status: 'loaded' });
  });

  it('refuses an unknown name and lists what is hosted', () => {
    const m = manager();
    expect(() => m.get('nope')).toThrow(/Unknown application 'nope'.*godlion, serafort/);
    try {
      m.get('nope');
    } catch (err) {
      expect((err as ServiceError).status).toBe(404);
    }
    expect(() => m.get('constructor')).toThrow(/Unknown application/);
    expect(() => m.reload('nope')).toThrow(/Unknown application/);
  });

  it('can be restricted to some profiles, in order, with the first as the default', () => {
    profile('extra', 'extends: godlion');
    const m = manager({ only: ['serafort', 'extra'] });
    expect(m.names()).toEqual(['serafort', 'extra']);
    expect(m.defaultName()).toBe('serafort');
    expect(() => m.get('godlion')).toThrow(/Unknown application 'godlion'.*serafort, extra/);
    expect(m.overview().profiles.map((p) => p.id)).toEqual(['serafort', 'extra']);
  });

  it('reports folders that are not profiles without hiding the ones that are', () => {
    write(path.join(userDir, 'half-done', 'profile.yaml'), 'id: half-done\nflavour: mint\n');
    const overview = manager().overview();
    expect(overview.profiles.map((p) => p.id)).toEqual(['godlion', 'serafort', 'assistant']);
    expect(overview.problems).toHaveLength(1);
    expect(overview.problems[0]).toMatchObject({ folder: expect.stringContaining('half-done'), error: expect.stringMatching(/flavour/) });
  });
});

describe('ProfileManager: edits', () => {
  it('serves an edited profile on the next request', () => {
    profile('live', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'first') });
    const m = manager();
    const before = m.get('live');
    expect(descriptionOf(m, 'live', 'dev-ops')).toBe('first');

    editAgent('live', 'dev-ops', 'second');
    touchLater(path.join(userDir, 'live', 'agents', 'dev-ops.md'));
    expect(descriptionOf(m, 'live', 'dev-ops')).toBe('second');
    expect(m.get('live').service).not.toBe(before.service);
  });

  it('does not rebuild when nothing changed, and checks the files at most once per refreshMs', () => {
    profile('steady', 'extends: godlion');
    const m = manager({ refreshMs: 60_000 });
    const first = m.get('steady');
    expect(m.get('steady')).toBe(first);

    // an edit inside the refresh window is not looked at yet
    editAgent('steady', 'dev-ops', 'edited');
    touchLater(path.join(userDir, 'steady', 'agents', 'dev-ops.md'));
    expect(m.get('steady')).toBe(first);
    // ...but an explicit reload does not wait
    expect(m.reload('steady').changed).toBe(true);
    expect(m.get('steady')).not.toBe(first);
    expect(m.reload('steady').changed).toBe(false);
  });

  it('keeps serving the last good version when an edit breaks the profile, and recovers when it is fixed', () => {
    profile('fragile', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'good') });
    const m = manager();
    m.get('fragile');

    editAgent('fragile', 'dev-ops', 'broken', 'read_file, no_such_tool');
    touchLater(path.join(userDir, 'fragile', 'agents', 'dev-ops.md'));
    expect(descriptionOf(m, 'fragile', 'dev-ops')).toBe('good');
    expect(m.overview().profiles.find((p) => p.id === 'fragile')).toMatchObject({ status: 'error', serving: true, error: expect.stringMatching(/no_such_tool/) });

    editAgent('fragile', 'dev-ops', 'fixed');
    touchLater(path.join(userDir, 'fragile', 'agents', 'dev-ops.md'));
    expect(descriptionOf(m, 'fragile', 'dev-ops')).toBe('fixed');
    const listed = m.overview().profiles.find((p) => p.id === 'fragile')!;
    expect(listed.status).toBe('loaded');
    expect(listed.error).toBeUndefined();
  });

  it('answers 422 for a profile that never built, names the reason, and retries only after its files change', () => {
    profile('never-ok', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'x', 'no_such_tool') });
    const m = manager();
    const attempt = () => {
      try {
        m.get('never-ok');
      } catch (err) {
        return err as ServiceError;
      }
      throw new Error('expected a failure');
    };
    const first = attempt();
    expect(first.status).toBe(422);
    expect(first.message).toMatch(/Profile 'never-ok' cannot be loaded: .*no_such_tool/);
    expect(attempt().message).toBe(first.message);
    expect(m.overview().profiles.find((p) => p.id === 'never-ok')).toMatchObject({ status: 'error', serving: false });

    editAgent('never-ok', 'dev-ops', 'now fine');
    touchLater(path.join(userDir, 'never-ok', 'agents', 'dev-ops.md'));
    expect(descriptionOf(m, 'never-ok', 'dev-ops')).toBe('now fine');
    expect(m.overview().profiles.find((p) => p.id === 'never-ok')?.status).toBe('loaded');
  });

  it('reload says what happened, and refuses a broken profile while keeping the old version', () => {
    profile('reloadable', 'extends: godlion');
    const m = manager();
    const first = m.get('reloadable');
    expect(m.reload('reloadable').changed).toBe(false);

    editAgent('reloadable', 'dev-ops', 'broken', 'no_such_tool');
    touchLater(path.join(userDir, 'reloadable', 'agents', 'dev-ops.md'));
    let failure: ServiceError | undefined;
    try {
      m.reload('reloadable');
    } catch (err) {
      failure = err as ServiceError;
    }
    expect(failure?.status).toBe(422);
    expect(failure?.message).toMatch(/previous version keeps serving/);
    expect(m.get('reloadable')).toBe(first);
  });
});

describe('ProfileManager: a broken profile nobody has loaded', () => {
  const trees = (id: string) => fs.readdirSync(process.env.PIPELINE_TMP_DIR!).filter((n) => n.startsWith(`pipeline-profile-${id}-`)).length;

  it('is listed as broken before anyone picks it, leaves nothing behind, and is not served', () => {
    profile('trial-bad', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'x', 'no_such_tool') });
    profile('trial-ok', 'extends: godlion');
    const m = manager();
    const listed = Object.fromEntries(m.overview().profiles.map((p) => [p.id, p]));

    expect(listed['trial-bad']).toMatchObject({ status: 'error', serving: false, error: expect.stringMatching(/Profile 'trial-bad' cannot be loaded: .*no_such_tool/) });
    expect(listed['trial-ok'].status).toBe('unloaded'); // sound, and still not built for serving
    expect(trees('trial-bad')).toBe(0);
    expect(trees('trial-ok')).toBe(0);
    expect(() => m.get('trial-bad')).toThrow(/cannot be loaded/);
  });

  it('checks again only after the files of the profile change', () => {
    profile('trial-edit', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'x', 'no_such_tool') });
    const m = manager();
    const statusOf = () => m.overview().profiles.find((p) => p.id === 'trial-edit')!;
    expect(statusOf().status).toBe('error');

    // the agent file is fixed in place: same path, new content and time
    editAgent('trial-edit', 'dev-ops', 'fixed');
    touchLater(path.join(userDir, 'trial-edit', 'agents', 'dev-ops.md'));
    expect(statusOf().status).toBe('unloaded');
    expect(statusOf().error).toBeUndefined();

    editAgent('trial-edit', 'dev-ops', 'broken again', 'no_such_tool');
    touchLater(path.join(userDir, 'trial-edit', 'agents', 'dev-ops.md'));
    expect(statusOf().status).toBe('error');
  });
});

describe('ProfileManager: runs belong to the version they started on', () => {
  it('lets a suspended initiative be decided by the version that briefed it, then drops that version', async () => {
    profile('pinned-team', 'extends: serafort', { 'agents/ceo.md': agent('ceo', 'version one', 'read_workspace_file') });
    const tmpTrees = () => fs.readdirSync(process.env.PIPELINE_TMP_DIR!).filter((n) => n.startsWith('pipeline-profile-pinned-team-')).length;
    const m = manager();
    const v1 = m.get('pinned-team');
    const suspended = await v1.service.submit(strategic('pin-1'), () => {});
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(suspended.status);
    expect(m.overview().profiles.find((p) => p.id === 'pinned-team')?.runs).toBe(1);
    const treesWithV1 = tmpTrees();

    // the profile is edited and rebuilt while the initiative waits
    editAgent('pinned-team', 'ceo', 'version two', 'read_workspace_file');
    touchLater(path.join(userDir, 'pinned-team', 'agents', 'ceo.md'));
    const v2 = m.get('pinned-team');
    expect(v2.service).not.toBe(v1.service);
    expect(v2.catalog!().agents.find((a) => a.definition === 'ceo')?.description).toBe('version two');
    expect(tmpTrees()).toBe(treesWithV1 + 1); // the old merged copy is kept while it still holds a run

    // the decision reaches the old version; the new one knows nothing of the initiative
    expect(m.holding('pin-1')?.service).toBe(v1.service);
    expect(v2.service.has('pin-1')).toBe(false);
    expect(m.overview().profiles.find((p) => p.id === 'pinned-team')?.runs).toBe(1);
    const decided = await m.holding('pin-1')!.service.decide('pin-1', { decision: 'REJECTED', justification: 'no' }, () => {});
    expect(decided.status).toBe('REJECTED');

    // once idle, the old version is dropped and its merged copy removed
    expect(m.holding('pin-1')).toBeUndefined();
    expect(tmpTrees()).toBe(treesWithV1); // v2's copy remains, v1's is gone
    expect(m.overview().profiles.find((p) => p.id === 'pinned-team')?.runs).toBe(0);
    expect(m.runningCount()).toBe(0);
  });

  it('removes the merged copy of a version nothing was running on as soon as it is replaced', () => {
    profile('quiet-team', 'extends: godlion');
    const trees = () => fs.readdirSync(process.env.PIPELINE_TMP_DIR!).filter((n) => n.startsWith('pipeline-profile-quiet-team-')).length;
    const before = trees();
    const m = manager();
    m.get('quiet-team');
    expect(trees()).toBe(before + 1);
    editAgent('quiet-team', 'dev-ops', 'changed');
    touchLater(path.join(userDir, 'quiet-team', 'agents', 'dev-ops.md'));
    m.get('quiet-team');
    expect(trees()).toBe(before + 1); // one built, one removed
  });
});

describe('ProfileManager: validate', () => {
  it('describes a sound profile without serving it', () => {
    profile('checked', 'extends: serafort');
    const m = manager();
    const result = m.validate('checked');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary.agents).toContain('ceo');
    expect(result.summary.workflows.map((w) => w.id).sort()).toEqual(['enterprise', 'partner']);
    expect(result.summary.workflows.find((w) => w.id === 'enterprise')!.stages).toContain('cfo_budget');
    expect(result.summary.nodes).toContain('humanCoCeoApprovalGate');
    expect(result.summary.presets).toBe(0);
    expect(m.overview().profiles.find((p) => p.id === 'checked')?.status).toBe('unloaded');
  });

  it('says what is wrong with a broken one, and never throws', () => {
    profile('unsound', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'x', 'no_such_tool') });
    profile('orphan', 'extends: nobody');
    const m = manager();
    expect(m.validate('unsound')).toEqual({ ok: false, errors: [expect.stringMatching(/unknown tool "no_such_tool"/)] });
    expect(m.validate('orphan')).toEqual({ ok: false, errors: [expect.stringMatching(/extends "nobody"/)] });
    expect(m.validate('nothing-here')).toEqual({ ok: false, errors: [expect.stringMatching(/Unknown profile/)] });
  });
});

describe('the HTTP surface over a ProfileManager', () => {
  let server: ReturnType<typeof createServer>;
  let base: string;
  let m: ProfileManager;

  const call = (route: string, init: { method?: string; app?: string; body?: unknown } = {}) =>
    fetch(`${base}${route}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json', ...(init.app ? { [APP_HEADER]: init.app } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });

  beforeEach(async () => {
    m = manager();
    server = createServer(m);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it('lists the hosted applications, including one created while the server runs', async () => {
    expect(await (await call('/apps')).json()).toEqual({ default: 'godlion', apps: ['godlion', 'serafort', 'assistant'] });
    profile('made-later', 'extends: godlion');
    expect(await (await call('/apps')).json()).toEqual({ default: 'godlion', apps: ['godlion', 'serafort', 'assistant', 'made-later'] });
    const catalog: any = await (await call('/catalog', { app: 'made-later' })).json();
    expect(catalog.agents.map((a: any) => a.definition)).toContain('software-engineer');
  });

  it('GET /profiles lists every profile with its status', async () => {
    profile('broken-http', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'x', 'no_such_tool') });
    await call('/catalog', { app: 'serafort' });
    const overview: any = await (await call('/profiles')).json();
    expect(overview.default).toBe('godlion');
    const byId = Object.fromEntries(overview.profiles.map((p: any) => [p.id, p]));
    expect(byId.serafort).toMatchObject({ status: 'loaded', builtin: true });
    expect(byId.godlion.status).toBe('unloaded');
    expect(byId['broken-http']).toMatchObject({ builtin: false, extends: 'godlion' });
    expect(overview.problems).toEqual([]);
  });

  it('answers 422 naming the reason for a profile that cannot be loaded, and 404 for one that does not exist', async () => {
    profile('broken-http', 'extends: godlion', { 'agents/dev-ops.md': agent('dev-ops', 'x', 'no_such_tool') });
    const broken = await call('/catalog', { app: 'broken-http' });
    expect(broken.status).toBe(422);
    expect(((await broken.json()) as any).error).toMatch(/cannot be loaded.*no_such_tool/);
    expect((await call('/catalog?app=nope')).status).toBe(404);
    expect((await call('/health')).status).toBe(200);
  });

  it('POST /profiles/:id/validate and /reload', async () => {
    profile('validated', 'extends: godlion');
    const valid: any = await (await call('/profiles/validated/validate', { method: 'POST' })).json();
    expect(valid.ok).toBe(true);
    expect(valid.summary.workflows[0].id).toBe('devlopement');

    const first: any = await (await call('/profiles/validated/reload', { method: 'POST' })).json();
    expect(first).toMatchObject({ id: 'validated', changed: true });
    const second: any = await (await call('/profiles/validated/reload', { method: 'POST' })).json();
    expect(second.changed).toBe(false);

    editAgent('validated', 'dev-ops', 'broken', 'no_such_tool');
    touchLater(path.join(userDir, 'validated', 'agents', 'dev-ops.md'));
    const invalid: any = await (await call('/profiles/validated/validate', { method: 'POST' })).json();
    expect(invalid.ok).toBe(false);
    const refused = await call('/profiles/validated/reload', { method: 'POST' });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as any).error).toMatch(/previous version keeps serving/);
    expect((await call('/profiles/nope/reload', { method: 'POST' })).status).toBe(404);
  });

  it('runs an initiative on a profile made while the server was running, and routes its decision back to it', async () => {
    profile('made-later', 'extends: serafort');
    const started = await call('/initiatives', { app: 'made-later', body: { initiative: strategic('http-1') } });
    const text = await started.text();
    expect(text).toMatch(/SUSPENDED_AWAITING_(APPROVAL|CO_CEO_DECISION)/);
    const decided = await call('/initiatives/http-1/decision', { body: { decision: 'REJECTED', justification: 'no' } });
    expect(await decided.text()).toContain('REJECTED');
  });

  it('keeps the plain read routes for a server that does not manage profiles', async () => {
    const plain = createServer({ apps: { only: { service: m.get('godlion').service } } });
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/api/profiles`;
    const res = await fetch(url, { headers: { 'x-pipeline-client': 'ui' } });
    expect(res.status).toBe(404);
    await new Promise<void>((r) => plain.close(() => r()));
  });
});
