import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { healingTargetFor, triggerAutoHealAfterCrash, resetAutoHealCooldownForTesting } from '../src/core/improvement/auto_heal.js';
import { recentRunsForProfile } from '../src/core/improvement/evidence_render.js';
import { ImprovementStore } from '../src/core/improvement/store.js';
import type { AppDirectory, HostedApp, ProfileAdmin, ProfileListing } from '../src/core/server/app_directory.js';
import { DailyLogWriter } from '../src/core/server/log_writer.js';

const LOG_DIR = path.resolve('test-scratch-logs-builtin');

const listing = (id: string, extra: Partial<ProfileListing> = {}): ProfileListing => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  builtin: false,
  status: 'loaded',
  runs: 0,
  ...extra,
});

/** Only what AutoHeal asks of the profile directory: the listing and `create`, which adds to the listing like the real one. */
function fakeProfiles(initial: ProfileListing[], failCreate?: string) {
  const listed = [...initial];
  const create = vi.fn((request: { id: string; name: string; from: string; mode?: string }) => {
    if (failCreate) throw new Error(failCreate);
    const made = listing(request.id, { name: request.name, extends: request.from });
    listed.push(made);
    return made;
  });
  const admin = { overview: () => ({ default: 'godlion', profiles: listed, problems: [] }), create } as unknown as ProfileAdmin;
  return { admin, create, listed };
}

describe('healingTargetFor', () => {
  const base = () => [listing('godlion', { builtin: true }), listing('serafort', { builtin: true }), listing('improver', { builtin: true }), listing('mine')];

  it('forks an extension of a built-in profile for an agent target, and points the improver at it', () => {
    const { admin, create } = fakeProfiles(base());
    const result = healingTargetFor(admin, 'godlion/triage');
    expect(result).toEqual({ target: 'godlion-extended/triage', forked: { from: 'godlion', id: 'godlion-extended', created: true } });
    expect(create).toHaveBeenCalledWith({
      id: 'godlion-extended',
      name: 'Godlion (Auto-Healed)',
      description: expect.stringContaining('extends the built-in "godlion"'),
      from: 'godlion',
      mode: 'extend',
    });
  });

  it('does the same for a workflow target', () => {
    const { admin } = fakeProfiles(base());
    expect(healingTargetFor(admin, 'serafort/workflows/enterprise').target).toBe('serafort-extended/workflows/enterprise');
  });

  it('reuses its extension the second time, without making another', () => {
    const { admin, create } = fakeProfiles(base());
    healingTargetFor(admin, 'godlion/triage');
    const again = healingTargetFor(admin, 'godlion/system-architect');
    expect(again).toEqual({ target: 'godlion-extended/system-architect', forked: { from: 'godlion', id: 'godlion-extended', created: false } });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('leaves alone what changes no built-in profile', () => {
    const { admin, create } = fakeProfiles(base());
    for (const target of ['mine/triage', 'godlion/tools', 'src/core/server/index.ts', 'server/routes/analytics', 'improver/self-critic', 'nobody/triage', 'godlion/']) {
      expect(healingTargetFor(admin, target), target).toEqual({ target });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('changes nothing when the server manages no profiles', () => {
    expect(healingTargetFor(undefined, 'godlion/triage')).toEqual({ target: 'godlion/triage' });
  });

  it('says so, and keeps the target, when the extension cannot be made', () => {
    const { admin } = fakeProfiles(base(), 'disk is read-only');
    const result = healingTargetFor(admin, 'godlion/triage');
    expect(result.target).toBe('godlion/triage');
    expect(result.forked).toBeUndefined();
    expect(result.reason).toMatch(/could not be made: disk is read-only/);
  });

  it('refuses to put a fix into a profile of that name that extends something else', () => {
    const { admin, create } = fakeProfiles([...base(), listing('godlion-extended', { extends: 'serafort' })]);
    const result = healingTargetFor(admin, 'godlion/triage');
    expect(result.reason).toMatch(/does not extend it/);
    expect(result.target).toBe('godlion/triage');
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the extension id within the 40 characters a profile id may have', () => {
    const long = 'a' + 'b-'.repeat(19) + 'c'; // 40 characters
    const { admin } = fakeProfiles([listing(long, { builtin: true })]);
    const { forked } = healingTargetFor(admin, `${long}/triage`);
    expect(forked!.id.length).toBeLessThanOrEqual(40);
    expect(forked!.id.endsWith('-extended')).toBe(true);
    expect(forked!.id).not.toContain('--');
  });
});

describe('AutoHeal and built-in profiles', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    fs.rmSync(LOG_DIR, { recursive: true, force: true });
    fs.mkdirSync(LOG_DIR, { recursive: true });
    process.env.PIPELINE_SELF_IMPROVEMENT = '1';
    process.env.PIPELINE_AUTO_HEAL = '1';
    process.env.PIPELINE_LOG_DIR = LOG_DIR;
    resetAutoHealCooldownForTesting();
  });
  afterEach(() => {
    fs.rmSync(LOG_DIR, { recursive: true, force: true });
    process.env = { ...saved };
  });

  const directory = (submit: ReturnType<typeof vi.fn>, profiles?: ProfileAdmin): AppDirectory => ({
    names: () => ['improver', 'godlion'],
    defaultName: () => 'godlion',
    get: vi.fn((name: string) => {
      if (name === 'improver') return { service: { submit } } as unknown as HostedApp;
      throw new Error(`Unknown app ${name}`);
    }),
    holding: () => undefined,
    runningCount: () => 0,
    profiles,
  });

  const logFailure = async (message: string, runId: string) => {
    const writer = new DailyLogWriter({ dir: LOG_DIR });
    writer.write({ level: 'error', component: 'triage', message, runId });
    await writer.flush();
    return writer;
  };

  const executed = () =>
    vi.fn().mockResolvedValue({ status: 'EXECUTED_SUCCESSFULLY', proposal: { id: 1, status: 'applied' }, summary: 'Proposal 1 was applied.' });

  it('heals a failing built-in agent in an extension of its profile, not in the built-in one', async () => {
    const writer = await logFailure('node triage failed: TypeError: Cannot read properties of undefined', 'run-1');
    const submit = executed();
    const { admin, create } = fakeProfiles([listing('godlion', { builtin: true }), listing('improver', { builtin: true })]);

    const result = await triggerAutoHealAfterCrash(directory(submit, admin), { initiativeId: 'task-1', profile: 'godlion', runId: 'run-1', error: new Error('triage failed: TypeError: x is undefined') }, writer);

    expect(result.triggered).toBe(true);
    expect(result.target).toBe('godlion-extended/triage');
    expect(result.forkedProfile).toEqual({ from: 'godlion', id: 'godlion-extended', created: true });
    expect(create).toHaveBeenCalledTimes(1);
    const payload = submit.mock.calls[0][0];
    expect(payload.targetDirectory).toBe('godlion-extended/triage');
    expect(payload.description).toContain('built-in profile "godlion"');
    expect(payload.description).toContain('godlion-extended');
  });

  it('does not touch profiles when the target is not a built-in profile file (engine crash)', async () => {
    const submit = executed();
    const { admin, create } = fakeProfiles([listing('godlion', { builtin: true })]);
    const result = await triggerAutoHealAfterCrash(directory(submit, admin), { source: 'server_crash', exitCode: 1 });
    expect(result.triggered).toBe(true);
    expect(result.forkedProfile).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(submit.mock.calls[0][0].targetDirectory).toBe('src/core/server/index.ts');
  });

  it('does not call the improver for a built-in target it has nowhere to fix', async () => {
    const writer = await logFailure('node triage failed: TypeError: boom', 'run-2');
    const submit = executed();
    const { admin } = fakeProfiles([listing('godlion', { builtin: true })], 'disk is read-only');
    const result = await triggerAutoHealAfterCrash(directory(submit, admin), { initiativeId: 'task-2', profile: 'godlion', runId: 'run-2', error: new Error('triage failed: TypeError: boom') }, writer);
    expect(result.triggered).toBe(false);
    expect(result.reason).toMatch(/could not be made/);
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not heal a failure that is only the provider\'s rate limit', async () => {
    const submit = executed();
    const { admin, create } = fakeProfiles([listing('godlion', { builtin: true })]);
    const dir = directory(submit, admin);
    const result = await triggerAutoHealAfterCrash(dir, { initiativeId: 'task-3', profile: 'godlion', error: new Error('triage failed: 429 RESOURCE_EXHAUSTED: Please retry in 21.9s') });
    expect(result.triggered).toBe(false);
    expect(result.reason).toMatch(/provider/);
    expect(dir.get).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('does not heal a failed run whose logged errors are all the provider\'s', async () => {
    const writer = await logFailure('node triage failed: 503 UNAVAILABLE: the model is overloaded', 'run-4');
    const submit = executed();
    const { admin, create } = fakeProfiles([listing('godlion', { builtin: true })]);
    const result = await triggerAutoHealAfterCrash(directory(submit, admin), { initiativeId: 'task-4', profile: 'godlion', runId: 'run-4', report: { status: 'FAILED_EXECUTION' } }, writer);
    expect(result.triggered).toBe(false);
    expect(result.reason).toMatch(/provider/);
    expect(submit).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('still heals when a provider error and a real defect are logged together', async () => {
    const writer = new DailyLogWriter({ dir: LOG_DIR });
    writer.write({ level: 'error', component: 'triage', message: 'node triage failed: 429 RESOURCE_EXHAUSTED', runId: 'run-5' });
    writer.write({ level: 'error', component: 'triage', message: 'node triage failed: TypeError: Cannot read properties of undefined', runId: 'run-5' });
    await writer.flush();
    const submit = executed();
    const { admin } = fakeProfiles([listing('godlion', { builtin: true })]);
    const result = await triggerAutoHealAfterCrash(directory(submit, admin), { initiativeId: 'task-5', profile: 'godlion', runId: 'run-5', report: { status: 'FAILED_EXECUTION' } }, writer);
    expect(result.triggered).toBe(true);
    expect(submit).toHaveBeenCalled();
  });

  it('inherits base profile runs when an extended fork has no runs of its own yet', () => {
    const store = new ImprovementStore();
    store.recordRun({
      initiativeId: 'init-1',
      profile: 'godlion',
      workspace: '/w',
      archetype: 'ENGINEERING_FEATURE',
      activeAgents: ['SystemArchitectAgent'],
      status: 'FAILED_EXECUTION',
      gatePassed: false,
      attempts: 1,
      durationMs: 1200,
      title: 'Analyze codebase',
      error: 'TypeError: boom',
    });

    const { admin } = fakeProfiles([
      listing('godlion', { builtin: true }),
      listing('godlion-extended', { extends: 'godlion' }),
    ]);

    const inherited = recentRunsForProfile(store, admin, 'godlion-extended', 10);
    expect(inherited).toHaveLength(1);
    expect(inherited[0].profile).toBe('godlion');
    expect(inherited[0].initiativeId).toBe('init-1');
  });
});
