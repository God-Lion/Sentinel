import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdleStateStore, idleStoreFromEnv } from '../src/core/runtime/idle_store.js';
import { IdleWorkController, type IdleJob } from '../src/core/runtime/idle_work.js';
import { ActivityWatcher } from '../src/core/channels/activity.js';
import { createFailurePostmortemJobs, type LocalModelCall } from '../src/core/runtime/idle_jobs.js';
import { BRIEFS, basisOf, briefFrom, createBoardGroomingJob, groomingPrompt, listBriefs, type TaskBrief } from '../src/core/runtime/idle_board.js';
import { LessonStore } from '../src/core/memory/lessons.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';
import type { BoardTask } from '../src/core/board/types.js';
import type { RunStat } from '../src/core/improvement/store.js';

const tmp: string[] = [];
const tempFile = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-store-'));
  tmp.push(dir);
  return path.join(dir, 'idle.db');
};
afterEach(() => {
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ctx = (signal = new AbortController().signal) => ({ signal, log: () => {} });

describe('IdleStateStore', () => {
  it('round-trips a job\'s state, and updates it in place', () => {
    const store = new IdleStateStore();
    expect(store.loadJob('a')).toBeUndefined();
    store.saveJob('a', { lastFinishedAt: 5, lastOutcome: 'completed', lastSummary: 'did it', counts: { completed: 1, interrupted: 0, failed: 0 } });
    store.saveJob('a', { lastFinishedAt: 9, lastOutcome: 'failed', lastError: 'boom', counts: { completed: 1, interrupted: 0, failed: 1 } });
    expect(store.loadJob('a')).toEqual({ lastFinishedAt: 9, lastOutcome: 'failed', lastError: 'boom', counts: { completed: 1, interrupted: 0, failed: 1 } });
  });

  it('keeps documents by namespace, newest first, and prunes to the newest', () => {
    let t = 1;
    const store = new IdleStateStore(':memory:', () => t++);
    for (const k of ['a', 'b', 'c', 'd']) store.put('ns', k, { k });
    store.put('other', 'a', 1);
    expect(store.list('ns').map((d) => d.key)).toEqual(['d', 'c', 'b', 'a']);
    expect(store.get('ns', 'b')).toEqual({ k: 'b' });
    expect(store.has('ns', 'zz')).toBe(false);
    store.put('ns', 'a', { k: 'a2' }); // rewriting makes it the newest
    expect(store.list('ns')[0]).toMatchObject({ key: 'a', value: { k: 'a2' } });
    expect(store.prune('ns', 2)).toBe(2);
    expect(store.count('ns')).toBe(2);
    expect(store.count('other')).toBe(1);
    expect(store.delete('ns', 'a')).toBe(true);
    expect(store.delete('ns', 'a')).toBe(false);
  });

  it('survives a restart when it is a file', () => {
    const file = tempFile();
    const first = new IdleStateStore(file);
    first.put('ns', 'k', { v: 1 });
    first.saveJob('j', { lastFinishedAt: 1, lastOutcome: 'completed', counts: { completed: 3, interrupted: 0, failed: 0 } });
    first.close();
    const second = new IdleStateStore(file);
    expect(second.get('ns', 'k')).toEqual({ v: 1 });
    expect(second.loadJob('j')?.counts.completed).toBe(3);
    second.close();
  });

  it('is in the process when the setting says off, and a file otherwise', () => {
    const off = idleStoreFromEnv({ PIPELINE_IDLE_DB: 'off' } as any);
    off.put('ns', 'k', 1);
    expect(off.get('ns', 'k')).toBe(1);
    const file = tempFile();
    const onDisk = idleStoreFromEnv({ PIPELINE_IDLE_DB: file } as any);
    onDisk.put('ns', 'k', 2);
    expect(fs.existsSync(file)).toBe(true);
    onDisk.close(); // Windows will not delete a database file that is still open
  });
});

describe('the controller across a restart', () => {
  const quietWorld = () => {
    let t = 1_000_000;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };
  const counting = (cooldownMs = 600_000) => {
    const state = { runs: 0 };
    const job: IdleJob = { id: 'counted', engine: 'architect', cooldownMs, run: async () => (state.runs++, 'ok') };
    return { job, state };
  };

  it('keeps a job\'s cooldown and history after the server restarts', async () => {
    const w = quietWorld();
    const store = new IdleStateStore(':memory:');
    const first = counting();
    const c1 = new IdleWorkController({ activity: new ActivityWatcher(w.now), now: w.now, idleAfterMs: 1000, store, log: () => {} });
    c1.register(first.job);
    w.advance(5_000);
    await c1.tick();
    await c1.whenSettled();
    expect(first.state.runs).toBe(1);

    // a new process: new controller and watcher, the same store
    const second = counting();
    const c2 = new IdleWorkController({ activity: new ActivityWatcher(w.now), now: w.now, idleAfterMs: 1000, store, log: () => {} });
    c2.register(second.job);
    expect(c2.status().jobs[0]).toMatchObject({ completed: 1, lastOutcome: 'completed', state: 'cooling' });
    w.advance(5_000);
    await c2.tick();
    expect(second.state.runs).toBe(0); // still cooling: a restart did not make everything due at once
    w.advance(600_000);
    await c2.tick();
    await c2.whenSettled();
    expect(second.state.runs).toBe(1);
    expect(c2.status().jobs[0].completed).toBe(2);
  });

  it('works on when the store fails: it is a convenience, not a condition', async () => {
    const w = quietWorld();
    const logs: string[] = [];
    const broken = {
      loadJob: () => {
        throw new Error('disk full');
      },
      saveJob: () => {
        throw new Error('disk full');
      },
    };
    const c = new IdleWorkController({ activity: new ActivityWatcher(w.now), now: w.now, idleAfterMs: 1000, store: broken, log: (_l, m) => logs.push(m) });
    const { job, state } = counting();
    c.register(job);
    w.advance(5_000);
    await c.tick();
    await c.whenSettled();
    expect(state.runs).toBe(1);
    expect(c.status().jobs[0].lastOutcome).toBe('completed');
    expect(logs.filter((l) => l.includes('disk full'))).toHaveLength(2);
  });
});

describe('post-mortem work across a restart', () => {
  const run = (id: number): RunStat => ({
    id,
    createdAt: 1,
    initiativeId: `i${id}`,
    profile: 'godlion',
    workspace: 'C:/work/app',
    title: `Task ${id}`,
    archetype: 'ENGINEERING_FEATURE',
    activeAgents: [],
    status: 'FAILED_EXECUTION',
    durationMs: 1,
    error: 'software-engineer failed: TypeError: x is undefined',
  });

  it('does not make the models read the same errors again', async () => {
    const store = new IdleStateStore(':memory:');
    const lessons = new LessonStore(':memory:');
    let scoutAsks = 0;
    let architectAsks = 0;
    const scout: LocalModelCall = async () => (scoutAsks++, '{"component":"se","errorClass":"TypeError","cause":"x was undefined"}');
    const architect: LocalModelCall = async () => (architectAsks++, '{"skip": true}'); // nothing to teach: settled
    const make = () => createFailurePostmortemJobs({ runs: () => [run(1)], lessons: () => lessons, scout, architect, store });

    const [triage1, lessons1] = make();
    await triage1.run(ctx());
    await lessons1.run(ctx());
    expect([scoutAsks, architectAsks]).toEqual([1, 1]);

    // after a restart the jobs are new objects over the same store
    const [triage2, lessons2] = make();
    expect(await triage2.due!()).toBe(false);
    expect(await lessons2.due!()).toBe(false);
    expect([scoutAsks, architectAsks]).toEqual([1, 1]);
  });

  it('picks up where it stopped: facts the scout kept are there for the architect', async () => {
    const store = new IdleStateStore(':memory:');
    const lessons = new LessonStore(':memory:');
    const scout: LocalModelCall = async () => '{"component":"se","errorClass":"TypeError","cause":"x was undefined in the list"}';
    const architect: LocalModelCall = async (_s, p) =>
      p.includes('x was undefined in the list') ? '{"title":"Guard lists","lesson":"Check a list exists before mapping it, as the failed run did not."}' : '{"skip":true}';
    const [triageBefore] = createFailurePostmortemJobs({ runs: () => [run(1)], lessons: () => lessons, scout, architect, store });
    await triageBefore.run(ctx()); // then the server stops

    const [, lessonsAfter] = createFailurePostmortemJobs({ runs: () => [run(1)], lessons: () => lessons, scout, architect, store });
    expect(await lessonsAfter.due!()).toBe(true);
    await lessonsAfter.run(ctx());
    expect(lessons.recent('C:/work/app', 5)).toHaveLength(1);
  });
});

describe('board grooming', () => {
  const task = (id: string, extra: Partial<BoardTask> = {}): BoardTask =>
    ({
      id,
      app: 'godlion',
      title: `Task ${id}`,
      description: 'Add pagination to the users list in src/ui/users.ts',
      status: 'backlog',
      assignee: null,
      priority: 1,
      highImpact: false,
      targetDirectory: '.',
      budgetUsd: 1,
      origin: 'human',
      createdBy: 'operator',
      parentTaskId: null,
      rootTaskId: id,
      depth: 0,
      sourceArtifactIds: [],
      createdAt: '',
      updatedAt: '',
      artifactIds: [],
      totalTokens: 0,
      costUsd: 0,
      ...extra,
    }) as BoardTask;

  const good = JSON.stringify({
    summary: 'Paginate the users list.',
    risk: 'low',
    riskReason: 'A read-only UI change.',
    steps: ['Add page state', 'Slice the list'],
    likelyFiles: ['src/ui/users.ts'],
    openQuestions: ['What page size?'],
  });

  it('writes a brief for each backlog task, with a hash of what it was written for, and changes nothing on the board', async () => {
    const store = new IdleStateStore(':memory:');
    const tasks = [task('T1'), task('T2', { status: 'todo' }), task('T3', { status: 'running' })];
    const before = JSON.stringify(tasks);
    const prompts: string[] = [];
    const job = createBoardGroomingJob({ backlog: () => tasks, architect: async (_s, p) => (prompts.push(p), good), store, now: () => 42 });

    expect(await job.due!()).toBe(true);
    expect(await job.run(ctx())).toBe('1 brief(s) written');
    expect(prompts).toHaveLength(1); // only the backlog task was read
    expect(prompts[0]).toContain('Add pagination to the users list');
    const brief = store.get<TaskBrief>(BRIEFS, 'T1')!;
    expect(brief).toMatchObject({ taskId: 'T1', risk: 'low', steps: ['Add page state', 'Slice the list'], likelyFiles: ['src/ui/users.ts'], origin: 'automatic', preparedAt: 42, basis: basisOf(tasks[0]) });
    expect(JSON.stringify(tasks)).toBe(before); // the operator's task is as it was
    expect(await job.due!()).toBe(false);
  });

  it('writes the brief again when the task\'s text changes', async () => {
    const store = new IdleStateStore(':memory:');
    const t = task('T1');
    const job = createBoardGroomingJob({ backlog: () => [t], architect: async () => good, store });
    await job.run(ctx());
    expect(await job.due!()).toBe(false);
    t.description = 'Now also add sorting.';
    expect(await job.due!()).toBe(true);
    expect(listBriefs(store, [t])[0].stale).toBe(true);
    await job.run(ctx());
    expect(listBriefs(store, [t])[0].stale).toBe(false);
  });

  it('never rates a high-impact task lower than high, whatever the model says', () => {
    const brief = briefFrom(task('T1', { highImpact: true }), JSON.parse(good), 1)!;
    expect(brief.risk).toBe('high');
    expect(briefFrom(task('T2'), JSON.parse(good), 1)!.risk).toBe('low');
    expect(groomingPrompt(task('T1', { highImpact: true }))).toContain('flagged this task as high impact');
  });

  it('refuses an answer with no summary or an invented risk', () => {
    expect(briefFrom(task('T1'), { risk: 'low' }, 1)).toBeUndefined();
    expect(briefFrom(task('T1'), { summary: 'x', risk: 'catastrophic' }, 1)).toBeUndefined();
    expect(briefFrom(task('T1'), undefined, 1)).toBeUndefined();
  });

  it('tries an unusable answer twice, then leaves that task alone until it changes', async () => {
    const store = new IdleStateStore(':memory:');
    const t = task('T1');
    let asks = 0;
    const job = createBoardGroomingJob({ backlog: () => [t], architect: async () => (asks++, 'I cannot do that'), store });
    await job.run(ctx());
    await job.run(ctx());
    expect(asks).toBe(2);
    expect(await job.due!()).toBe(false);
    t.title = 'A clearer title';
    expect(await job.due!()).toBe(true);
  });

  it('works through a small batch, and stops when someone speaks', async () => {
    const store = new IdleStateStore(':memory:');
    const abort = new AbortController();
    const tasks = ['A', 'B', 'C', 'D'].map((id) => task(id, { description: `work ${id}` }));
    let asks = 0;
    const job = createBoardGroomingJob({ backlog: () => tasks, architect: async () => (asks++, abort.abort(), good), store });
    await job.run(ctx(abort.signal));
    expect(asks).toBe(1); // aborted after the first
    expect(store.count(BRIEFS)).toBe(1);

    const fresh = createBoardGroomingJob({ backlog: () => tasks, architect: async () => (asks++, good), store });
    await fresh.run(ctx());
    expect(asks).toBe(3); // the batch is two
  });

  it('lists briefs newest first and marks the ones whose task is gone', () => {
    const store = new IdleStateStore(':memory:');
    const t = task('T1');
    store.put(BRIEFS, 'T1', briefFrom(t, JSON.parse(good), 1));
    store.put(BRIEFS, 'GONE', { ...briefFrom(task('GONE'), JSON.parse(good), 2)! });
    const out = listBriefs(store, [t]);
    expect(out.map((b) => [b.taskId, b.status, b.stale])).toEqual([
      ['GONE', 'gone', true],
      ['T1', 'backlog', false],
    ]);
  });
});

describe('the server: HTTP activity and the briefs route', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const start = async (env: Record<string, string> = {}) => {
    // Off unless the test asks: a developer's own .env may turn quiet-hours work on
    Object.assign(process.env, { PIPELINE_IDLE_DB: 'off', PIPELINE_IDLE_WORK: '0', ...env });
    const gateway = new ChannelGateway({ log: () => {} });
    const service = new InitiativeService({ runInitiative: vi.fn(), allowedRoots: [process.cwd()] });
    const server = createServer(service, { channels: { gateway, autoStart: false } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const call = (method: string, p: string, headers: Record<string, string> = { 'x-pipeline-client': 'ui' }) => fetch(base + p, { method, headers });
    return { gateway, call, close: () => new Promise((r) => server.close(r)) };
  };

  it('counts a person acting in the UI as someone speaking, and the UI polling not at all', async () => {
    const { gateway, call, close } = await start();
    try {
      for (const p of ['/api/channels', '/api/apps', '/api/health']) await call('GET', p);
      expect(gateway.activity.lastInteractionAt).toBeNull();

      await call('POST', '/api/schedules/nothing/run');
      expect(gateway.activity.lastChannel).toBe('http');
      expect(gateway.activity.idleForMs()).toBeLessThan(1000);
    } finally {
      await close();
    }
  });

  it('does not count a request the guard refuses, or an external webhook as a UI action', async () => {
    const { gateway, call, close } = await start();
    try {
      await call('POST', '/api/schedules/nothing/run', {}); // no UI header: refused
      expect(gateway.activity.lastInteractionAt).toBeNull();
      await call('POST', '/api/daemon/github/webhook', {}); // a machine, not a person
      expect(gateway.activity.lastInteractionAt).toBeNull();
    } finally {
      await close();
    }
  });

  it('serves the status and the briefs only when quiet-hours work is on', async () => {
    const off = await start();
    try {
      expect((await off.call('GET', '/api/idle-work')).status).toBe(404);
      expect((await off.call('GET', '/api/idle-work/briefs')).status).toBe(404);
    } finally {
      await off.close();
    }

    const on = await start({ PIPELINE_IDLE_WORK: '1' });
    try {
      const status = (await (await on.call('GET', '/api/idle-work')).json()) as any;
      expect(status.jobs.map((j: any) => j.id)).toEqual(['failure-triage', 'failure-lessons', 'lesson-synthesis', 'ast-refresh', 'model-warmup', 'memory-compaction']); // no board here, so no grooming job
      expect(status.idleAfterMs).toBe(300_000);
      expect(await (await on.call('GET', '/api/idle-work/briefs')).json()).toEqual({ briefs: [] });
    } finally {
      await on.close();
    }
  });
});
