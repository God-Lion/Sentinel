import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { createServer } from '../src/core/server/index.js';
import { ScheduleStore } from '../src/core/scheduler/index.js';
import type { RunOutcome } from '../src/core/scheduler/index.js';
import {
  defaultScheduleForm,
  formFromSpec,
  optionsFromForm,
  outcomeLabel,
  relativeTime,
  sameSpec,
  specFromForm,
  templateFromTask,
  whenText,
  type ScheduleForm,
} from '../src/ui/data/schedules.js';
import { hasLiveFiring, useScheduleStore } from '../src/ui/hooks/useScheduleStore.js';
import { ApiError, setActiveProfile } from '../src/ui/services/apiClient.js';
import { setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { ScheduleBridge } from '../src/ui/services/scheduleApi.js';
import { serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

const NOW = new Date(2026, 9, 5, 8, 0, 0); // a local time, as the browser reads it
const form = (over: Partial<ScheduleForm> = {}): ScheduleForm => ({ ...defaultScheduleForm(NOW, 'Europe/Paris'), ...over });
const specOf = (over: Partial<ScheduleForm>) => {
  const result = specFromForm(form(over), NOW);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

describe('turning the schedule form into a schedule', () => {
  it('writes daily, weekday and weekly times as cron in the chosen zone', () => {
    expect(specOf({ frequency: 'daily', time: '09:30' })).toEqual({ kind: 'cron', expr: '30 9 * * *', timezone: 'Europe/Paris' });
    expect(specOf({ frequency: 'weekdays', time: '07:05' })).toEqual({ kind: 'cron', expr: '5 7 * * 1-5', timezone: 'Europe/Paris' });
    expect(specOf({ frequency: 'weekly', time: '18:00', weekday: 3 })).toEqual({ kind: 'cron', expr: '0 18 * * 3', timezone: 'Europe/Paris' });
  });

  it('leaves the zone out when the person wants the server\'s own time', () => {
    expect(specOf({ frequency: 'daily', time: '09:00', timezone: '' })).toEqual({ kind: 'cron', expr: '0 9 * * *' });
    expect(specOf({ frequency: 'daily', time: '09:00', timezone: '  ' })).toEqual({ kind: 'cron', expr: '0 9 * * *' });
  });

  it('writes an interval and a custom cron expression', () => {
    expect(specOf({ frequency: 'interval', every: '15', unit: 'm' })).toEqual({ kind: 'interval', every: '15m' });
    expect(specOf({ frequency: 'interval', every: '2', unit: 'd' })).toEqual({ kind: 'interval', every: '2d' });
    expect(specOf({ frequency: 'cron', cron: '  0   9 * *  mon-fri ' })).toEqual({ kind: 'cron', expr: '0 9 * * mon-fri', timezone: 'Europe/Paris' });
    expect(specOf({ frequency: 'cron', cron: '@daily' })).toMatchObject({ expr: '@daily' });
  });

  it('writes a one-off as the moment in UTC', () => {
    const at = '2026-10-06T09:00';
    expect(specOf({ frequency: 'once', at })).toEqual({ kind: 'once', at: new Date(2026, 9, 6, 9, 0).toISOString() });
  });

  it.each([
    [{ frequency: 'once', at: '' }, /Pick the date/],
    [{ frequency: 'once', at: '2026-10-05T07:00' }, /already passed/],
    [{ frequency: 'interval', every: '' }, /whole number/],
    [{ frequency: 'interval', every: '1.5' }, /whole number/],
    [{ frequency: 'interval', every: '0' }, /whole number/],
    [{ frequency: 'daily', time: '9am' }, /HH:MM/],
    [{ frequency: 'daily', time: '25:00' }, /HH:MM/],
    [{ frequency: 'cron', cron: '* * * *' }, /5 fields/],
  ] as Array<[Partial<ScheduleForm>, RegExp]>)('says what is wrong with %j', (over, message) => {
    const result = specFromForm(form(over), NOW);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(message);
  });

  it('reads back what it wrote, so a schedule can be edited', () => {
    const cases: Array<Partial<ScheduleForm>> = [
      { frequency: 'daily', time: '09:30' },
      { frequency: 'weekdays', time: '00:00' },
      { frequency: 'weekly', time: '23:59', weekday: 0 },
      { frequency: 'interval', every: '6', unit: 'h' },
      { frequency: 'cron', cron: '*/10 8-18 * * mon-fri' },
      { frequency: 'cron', cron: '0 9 1 * *', timezone: '' },
    ];
    for (const over of cases) {
      const spec = specOf(over);
      const back = formFromSpec(spec, form());
      expect(specFromForm(back, NOW), JSON.stringify(over)).toEqual({ ok: true, value: spec });
    }
    expect(formFromSpec({ kind: 'cron', expr: '0 9 * * *', utc: true }).timezone).toBe('UTC');
    expect(formFromSpec({ kind: 'cron', expr: '0 9 * * *' }).timezone).toBe('');
    expect(formFromSpec({ kind: 'interval', every: '90s' })).toMatchObject({ every: '2', unit: 'm' });
  });

  it('knows an edit that did not move the time', () => {
    expect(sameSpec({ kind: 'interval', every: '1h' }, { kind: 'interval', every: '1h' })).toBe(true);
    expect(sameSpec({ kind: 'interval', every: '1h' }, { kind: 'interval', every: '2h' })).toBe(false);
    // a one-off the form can only say to the minute
    expect(sameSpec({ kind: 'once', at: '2026-10-06T07:00:00.000Z' }, { kind: 'once', at: '2026-10-06T07:00:30.000Z' })).toBe(true);
    expect(sameSpec({ kind: 'once', at: '2026-10-06T07:00:00.000Z' }, { kind: 'once', at: '2026-10-06T07:01:00.000Z' })).toBe(false);
  });

  it('reads the options', () => {
    expect(optionsFromForm(form())).toEqual({ ok: true, value: { overlap: 'skip', maxRuns: null } });
    expect(optionsFromForm(form({ overlap: 'allow', catchUp: 'run-once', maxRuns: '5' }))).toEqual({ ok: true, value: { overlap: 'allow', catchUp: 'run-once', maxRuns: 5 } });
    expect(optionsFromForm(form({ maxRuns: '0' }))).toMatchObject({ ok: false });
    expect(optionsFromForm(form({ maxRuns: '2.5' }))).toMatchObject({ ok: false });
  });

  it('describes a schedule in words', () => {
    expect(whenText({ kind: 'interval', every: '6h' })).toBe('every 6h');
    expect(whenText({ kind: 'cron', expr: '0 9 * * *', timezone: 'Asia/Tokyo' })).toBe("on cron '0 9 * * *' (Asia/Tokyo)");
    expect(whenText({ kind: 'cron', expr: '0 9 * * *' }, 'Europe/Paris')).toBe("on cron '0 9 * * *' (server time, Europe/Paris)");
  });
});

describe('how a firing reads', () => {
  it('has words and a colour for every outcome the server can report', () => {
    const outcomes: RunOutcome[] = ['running', 'completed', 'suspended', 'failed', 'rejected', 'cancelled', 'expired', 'skipped', 'missed'];
    for (const outcome of outcomes) expect(outcomeLabel(outcome).label, outcome).toBeTruthy();
    expect(outcomeLabel('suspended')).toEqual({ label: 'Waiting for approval', color: 'warning' });
    expect(outcomeLabel('failed').color).toBe('error');
    expect(outcomeLabel(null).label).toBe('Not run yet');
  });

  it('says how long ago or from now', () => {
    const now = Date.parse('2026-10-05T12:00:00Z');
    expect(relativeTime('2026-10-05T15:00:00Z', now)).toBe('in 3 hours');
    expect(relativeTime('2026-10-05T11:55:00Z', now)).toBe('5 minutes ago');
    expect(relativeTime('2026-10-07T12:00:00Z', now)).toBe('in 2 days');
    expect(relativeTime('2026-10-05T12:00:03Z', now)).toBe('now');
    expect(relativeTime(null, now)).toBe('never');
  });
});

describe('what a schedule fires', () => {
  it('is a task without an id, shaped as the board shapes one', () => {
    expect(templateFromTask({ prompt: '  Check dependencies\nthen report ', targetDirectory: ' ', highImpact: true, budgetUsd: 5000, workspaceRoot: 'C:/repo', referenceArtifactIds: ['a1'] })).toEqual({
      title: 'Check dependencies',
      description: 'Check dependencies\nthen report',
      requestedBy: 'Studio Orchestrator Operator',
      isHighImpact: true,
      allocatedBudgetUsd: 5000,
      targetDirectory: 'src',
      workspaceRoot: 'C:/repo',
      referenceArtifactIds: ['a1'],
    });
    const plain = templateFromTask({ prompt: 'Do it', title: 'My title' });
    expect(plain).toMatchObject({ title: 'My title', isHighImpact: false });
    expect(plain).not.toHaveProperty('initiativeId');
    expect(plain).not.toHaveProperty('workspaceRoot');
    expect(plain).not.toHaveProperty('referenceArtifactIds');
    expect(String(templateFromTask({ prompt: 'x'.repeat(200) }).title)).toHaveLength(80);
  });
});

describe('ScheduleBridge against a server', () => {
  let workspace: string;
  let server: ReturnType<typeof createServer>;
  let plain: ReturnType<typeof createServer>;
  let base: string;
  let store: ScheduleStore;
  const asked: string[] = [];

  const listen = (s: ReturnType<typeof createServer>) =>
    new Promise<string>((resolve) => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api`)));
  const close = (s: ReturnType<typeof createServer>) => new Promise((resolve) => s.close(resolve));
  const state = () => useScheduleStore.getState();
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) {
      await new Promise((r) => setTimeout(r, 25));
      await ScheduleBridge.load();
    }
    expect(done()).toBe(true);
  };
  const template = (extra: Record<string, unknown> = {}) => ({
    title: 'Scheduled change',
    description: 'Runs through the real pipeline with a stubbed model',
    targetDirectory: 'src',
    workspaceRoot: workspace,
    fileMutations: [{ filePath: 'src/hello.ts', content: 'export const hello = 1;' }],
    ...extra,
  });

  beforeAll(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'sched-ui-'));
    setWorkspaceRoot(workspace);
    setRepoPath(workspace);
    const runAgent = async (agent: LlmAgent) => (asked.push(agent.name), replyFor(agent.name, `[${agent.name}] ok`));
    store = new ScheduleStore(':memory:');
    // serafort, which has a Human Approval gate, for the test about a firing that waits for a decision
    server = createServer(serafort.createInitiativeService({ runAgent }), { schedules: { store, autoStart: false } });
    plain = createServer(serafort.createInitiativeService({ runAgent }));
    base = await listen(server);
  });
  afterAll(async () => {
    await close(server);
    await close(plain);
    store.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  beforeEach(async () => {
    setApiBase(base);
    setActiveProfile(null);
    useScheduleStore.setState({ schedules: [], status: 'idle', error: null, active: true, serverZone: '' });
    for (const s of store.list()) store.remove(s.id);
    asked.length = 0;
  });

  it('lists, creates, pauses, runs and deletes a schedule', async () => {
    await ScheduleBridge.load();
    expect(state()).toMatchObject({ status: 'ready', schedules: [] });
    expect(state().serverZone).not.toBe('');

    const spec = specOf({ frequency: 'weekdays', time: '09:00' });
    const created = await ScheduleBridge.create({ name: 'Weekday report', schedule: spec, initiative: templateFromTask({ prompt: 'Write the report' }), overlap: 'skip', maxRuns: null });
    expect(created).toMatchObject({ name: 'Weekday report', enabled: true, when: "cron '0 9 * * 1-5' (Europe/Paris)" });
    expect(state().schedules.map((s) => s.id)).toEqual([created.id]);

    const paused = await ScheduleBridge.update(created.id, { enabled: false });
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null });
    expect(state().schedules[0].enabled).toBe(false);

    const started = await ScheduleBridge.runNow(created.id);
    expect(started.initiativeId).toMatch(new RegExp(`^${created.id}-`));
    await until(() => state().schedules[0].lastStatus === 'completed');
    expect(hasLiveFiring(state().schedules)).toBe(false);

    const withHistory = await ScheduleBridge.get(created.id);
    expect(withHistory.history?.[0]).toMatchObject({ status: 'completed', initiativeId: started.initiativeId });
    // A refresh keeps the history an open card already loaded
    await ScheduleBridge.load();
    expect(state().schedules[0].history).toHaveLength(1);

    await ScheduleBridge.remove(created.id);
    expect(state().schedules).toEqual([]);
    expect(store.list()).toEqual([]);
  });

  it('makes a schedule for the profile in use', async () => {
    setActiveProfile('default');
    const created = await ScheduleBridge.create({ name: 'For default', schedule: { kind: 'interval', every: '1h' }, initiative: templateFromTask({ prompt: 'x' }) });
    expect(created.app).toBe('default');

    setActiveProfile('ghost');
    await expect(ScheduleBridge.create({ name: 'Nowhere', schedule: { kind: 'interval', every: '1h' }, initiative: templateFromTask({ prompt: 'x' }) })).rejects.toMatchObject({ status: 404 });
  });

  it('passes on the server\'s reason when it refuses a schedule', async () => {
    const error = await ScheduleBridge.create({ name: 'Too often', schedule: { kind: 'interval', every: '10s' }, initiative: templateFromTask({ prompt: 'x' }) }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/at least/);
  });

  it('lets the Co-CEO decide a firing that stopped at the gate, and shows how it ended', async () => {
    const created = await ScheduleBridge.create({ name: 'Needs sign-off', schedule: { kind: 'interval', every: '1h' }, initiative: templateFromTask({ prompt: 'Change things', highImpact: true, workspaceRoot: workspace }) });
    const { initiativeId } = await ScheduleBridge.runNow(created.id);
    await until(() => state().schedules[0].lastStatus === 'suspended');
    expect(hasLiveFiring(state().schedules)).toBe(true);

    await ScheduleBridge.decide(initiativeId, 'REJECTED', 'not this week');
    await until(() => state().schedules[0].lastStatus === 'rejected');
    expect(state().schedules[0].failures).toBe(0);
  });

  it('reports a server with scheduling turned off as off, not as an error', async () => {
    setApiBase(await listen(plain));
    await ScheduleBridge.load();
    expect(state()).toMatchObject({ status: 'off', error: null });
  });

  it('reports an unreachable server as an error and keeps the list it had', async () => {
    await ScheduleBridge.create({ name: 'Kept', schedule: { kind: 'interval', every: '1h' }, initiative: templateFromTask({ prompt: 'x' }) });
    setApiBase('http://127.0.0.1:1/api');
    await ScheduleBridge.load();
    expect(state().status).toBe('ready');
    expect(state().error).toMatch(/not reachable/);
    expect(state().schedules).toHaveLength(1);
  });
});
