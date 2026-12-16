import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUILTIN_PROFILES_DIR, SELF_IMPROVEMENT_PROFILES_DIR, defaultProfileRoots, discoverProfiles, selfImprovementEnabled } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { ImprovementService, useImprovementService } from '../src/core/improvement/service.js';

const TARGET = 'agents/triage.md';
const builtinFile = path.join(BUILTIN_PROFILES_DIR, 'godlion', 'agents', 'triage.md');

let dir: string;
let manager: ProfileManager;
let store: ImprovementStore;
let service: ImprovementService;
/** What the critic answers, and the agents that were asked. */
let critic: (prompt: string) => unknown;
let asked: Array<{ agent: string; prompt: string }>;

const runAgent = async (agent: { name: string }, prompt: string) => {
  asked.push({ agent: agent.name, prompt });
  return JSON.stringify(critic(prompt));
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improvement-reflect-'));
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
  service = new ImprovementService(manager.profiles, () => store);
  useImprovementService(service);
});
afterEach(() => {
  useImprovementService(undefined);
  useImprovementStore(new ImprovementStore());
  fs.rmSync(dir, { recursive: true, force: true });
});

const recordRuns = () => {
  store.recordRun({ initiativeId: 'a', profile: 'mine', workspace: '/w', archetype: 'ENGINEERING_FEATURE', activeAgents: [], status: 'FAILED_EXECUTION', gatePassed: false, attempts: 3, durationMs: 5, title: 'Add login', error: 'typecheck failed' });
};
const current = () => manager.profiles.readFile('mine', TARGET).content;
const improved = () => `${current().trimEnd()}\nName the files you looked at in your reasoning.\n`;
const reflect = (targetDirectory: string, id = `reflect-${Math.random()}`) =>
  manager.get('improver').service.submit({ initiativeId: id, title: `Reflect on ${targetDirectory}`, description: '', requestedBy: 'tester', targetDirectory }, () => {}) as Promise<any>;

describe('the improver profile', () => {
  it('is found only when self-improvement is switched on', () => {
    expect(discoverProfiles(defaultProfileRoots({})).profiles.has('improver')).toBe(false);
    expect(discoverProfiles(defaultProfileRoots({ PIPELINE_SELF_IMPROVEMENT: '0' })).profiles.has('improver')).toBe(false);
    expect(discoverProfiles(defaultProfileRoots({ PIPELINE_SELF_IMPROVEMENT: '1' })).profiles.get('improver')).toMatchObject({ builtin: true });
    expect(selfImprovementEnabled({ PIPELINE_SELF_IMPROVEMENT: 'true' })).toBe(true);
    expect(selfImprovementEnabled({})).toBe(false);
  });

  it('is a built-in profile that can only propose', () => {
    const listing = manager.profiles.overview().profiles.find((p) => p.id === 'improver');
    expect(listing).toMatchObject({ builtin: true, workflow: 'reflect' });
    // The critic has no tool that writes or runs anything
    const app = manager.get('improver');
    expect(app).toBeDefined();
    const tools = fs.readFileSync(path.join(SELF_IMPROVEMENT_PROFILES_DIR, 'improver', 'agents', 'self-critic.md'), 'utf8').match(/^tools: (.*)$/m)![1];
    expect(tools).toBe('list_workspace_directory');
  });
});

describe('reflecting on an agent', () => {
  it('shows the critic the runs and the prompt, and keeps what it proposes for review without changing anything', async () => {
    recordRuns();
    critic = () => ({ change: true, newContent: improved(), rationale: 'Triage replies did not say what was read.' });
    const before = current();
    const builtinBefore = fs.readFileSync(builtinFile, 'utf8');

    const report = await reflect('mine/triage');

    expect(asked.map((a) => a.agent)).toEqual(['SelfCriticAgent']);
    expect(asked[0].prompt).toContain('"triage" agent of the "mine" team');
    expect(asked[0].prompt).toContain('FAILED_EXECUTION x1');
    expect(asked[0].prompt).toContain('Add login: typecheck failed');
    expect(asked[0].prompt).toContain('You are the Triage Analyst');

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.proposal).toMatchObject({ submitted: true, status: 'pending' });
    expect(report.summary).toMatch(/Proposal \d+ for agents\/triage\.md of mine is waiting for review/);
    const [proposal] = service.list({ profile: 'mine' });
    expect(proposal).toMatchObject({ status: 'pending', rationale: 'Triage replies did not say what was read.', target: TARGET });
    expect(proposal.evidence).toMatchObject({ runs: 1 });

    expect(current()).toBe(before);
    expect(fs.existsSync(path.join(dir, 'profiles', 'mine', 'agents', 'triage.md'))).toBe(false);
    expect(fs.readFileSync(builtinFile, 'utf8')).toBe(builtinBefore);
  });

  it('asks the model nothing when there are no runs to learn from', async () => {
    critic = () => ({ change: false, rationale: 'x' });

    const report = await reflect('mine/triage');

    expect(asked).toEqual([]);
    expect(report.summary).toMatch(/No runs of mine have been recorded/);
    expect(service.list()).toEqual([]);
  });

  it('keeps nothing when the critic finds nothing worth changing', async () => {
    recordRuns();
    critic = () => ({ change: false, newContent: '', rationale: 'Too few runs to show a pattern.' });

    const report = await reflect('mine/triage');

    expect(report.proposal).toMatchObject({ submitted: false, status: 'no_change' });
    expect(report.summary).toMatch(/found nothing worth changing/);
    expect(service.list()).toEqual([]);
  });

  it('keeps a proposal that breaks the rules as invalid and says why', async () => {
    recordRuns();
    critic = () => ({ change: true, newContent: improved().replace('list_workspace_directory', 'list_workspace_directory, write_workspace_file'), rationale: 'Let it write.' });

    const report = await reflect('mine/triage');

    expect(report.proposal.submitted).toBe(false);
    expect(report.summary).toMatch(/did not pass the rules.*adds tools/);
    expect(service.list({ status: 'invalid' })).toHaveLength(1);
    expect(service.list({ status: 'pending' })).toHaveLength(0);
  });

  it('the proposal it keeps can be approved and rolled back', async () => {
    recordRuns();
    critic = () => ({ change: true, newContent: improved(), rationale: 'Name the files.' });
    await reflect('mine/triage');
    const [proposal] = service.list({ profile: 'mine' });

    service.approve(proposal.id);
    expect(current()).toContain('Name the files you looked at in your reasoning.');
    service.rollback(proposal.id);
    expect(current()).not.toContain('Name the files you looked at in your reasoning.');
  });

  it.each([
    ['godlion/triage', 409], // built-in: not changed in place
    ['improver/self-critic', 409], // the improver is never a target
    ['nobody/triage', 404],
    ['mine/no-such-agent', 404],
    ['triage', 400],
    ['', 400],
  ])('refuses the target "%s"', async (target, status) => {
    critic = () => ({ change: false, rationale: 'x' });
    const err = await reflect(target).then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).status).toBe(status);
    expect(asked).toEqual([]);
  });
});
