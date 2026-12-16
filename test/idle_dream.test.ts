import { describe, it, expect } from 'vitest';
import { LessonStore } from '../src/core/memory/lessons.js';
import { MnemoryClient } from '../src/core/memory/mnemory/client.js';
import { IdleStateStore } from '../src/core/runtime/idle_store.js';
import { IdleWorkController } from '../src/core/runtime/idle_work.js';
import { ActivityWatcher } from '../src/core/channels/activity.js';
import { createAstRefreshJob, createLessonSynthesisJob, createMemoryCompactionJob, createModelWarmupJob, clusterLessons, SYNTHESIS_ROUTE, type RunCommand } from '../src/core/runtime/idle_dream.js';
import type { RunStat } from '../src/core/improvement/store.js';
import type { LmsModelItem } from '../src/core/config/lms.js';

const ctx = (signal = new AbortController().signal) => ({ signal, log: () => undefined });
const WS = 'C:/work/app';

// ---------------------------------------------------------------------------------------------------------------------------------
describe('lesson-synthesis', () => {
  const lesson = (store: LessonStore, n: number, extra: Record<string, unknown> = {}) =>
    store.record({ workspace: WS, outcome: 'failed', route: 'ENGINEERING_FEATURE', title: `Lesson ${n}`, text: `Run ${n} failed because imports lacked the .js extension in module ${n}`, ...extra } as any);
  const answer = (over: Record<string, unknown> = {}) => JSON.stringify({ title: 'Always use .js import extensions', directive: 'ESM imports in this workspace must end in .js; check every new import before finishing.', ...over });

  const setup = (reply = answer()) => {
    const lessons = new LessonStore(':memory:');
    const store = new IdleStateStore(':memory:');
    const asked: string[] = [];
    const job = createLessonSynthesisJob({
      lessons: () => lessons,
      store,
      architect: async (_system, prompt) => (asked.push(prompt), reply),
    });
    return { lessons, store, job, asked };
  };

  it('is not due until three lessons are about the same thing', async () => {
    const { lessons, job } = setup();
    lesson(lessons, 1);
    lesson(lessons, 2);
    expect(await job.due!()).toBe(false);
    lesson(lessons, 3);
    expect(await job.due!()).toBe(true);
  });

  it('writes one directive from the cluster, marked as unverified, and keeps the lessons it came from', async () => {
    const { lessons, job, asked } = setup();
    for (const n of [1, 2, 3]) lesson(lessons, n);
    const summary = await job.run(ctx());

    expect(summary).toContain('1 directive written from 3 lessons');
    expect(asked[0]).toContain('Lesson 1');
    expect(asked[0]).toContain('Lesson 3');
    const all = lessons.recent(WS, 50);
    expect(all).toHaveLength(4);
    const directive = all.find((l) => l.route === SYNTHESIS_ROUTE)!;
    expect(directive.title).toContain('[synthesis]');
    expect(directive.text).toContain('(unverified)');
    expect(directive.text).toContain('.js');
    expect(all.filter((l) => l.route !== SYNTHESIS_ROUTE)).toHaveLength(3);
  });

  it('does not ask again about a cluster it settled, and does when a new lesson arrives; its own directives are never evidence', async () => {
    const { lessons, job, asked } = setup();
    for (const n of [1, 2, 3]) lesson(lessons, n);
    await job.run(ctx());
    expect(await job.due!()).toBe(false);

    lesson(lessons, 4);
    expect(await job.due!()).toBe(true);
    await job.run(ctx());
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toContain('synthesis');
    expect(clusterLessons(lessons.recent(WS, 50)).get('ENGINEERING_FEATURE')).toHaveLength(4);
  });

  it('settles a cluster the model finds nothing common in, without writing a lesson', async () => {
    const { lessons, job } = setup(JSON.stringify({ skip: true }));
    for (const n of [1, 2, 3]) lesson(lessons, n);
    expect(await job.run(ctx())).toContain('share no common advice');
    expect(lessons.recent(WS, 50)).toHaveLength(3);
    expect(await job.due!()).toBe(false);
  });

  it('does not settle anything when it is cut off mid-call', async () => {
    const lessons = new LessonStore(':memory:');
    const store = new IdleStateStore(':memory:');
    const abort = new AbortController();
    const job = createLessonSynthesisJob({
      lessons: () => lessons,
      store,
      architect: (_s, _p, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
          abort.abort();
        }),
    });
    for (const n of [1, 2, 3]) lesson(lessons, n);
    await expect(job.run(ctx(abort.signal))).rejects.toThrow('aborted');
    expect(await job.due!()).toBe(true);
  });

  it('keeps the workspaces apart', async () => {
    const { lessons, job, asked } = setup();
    for (const n of [1, 2, 3]) lesson(lessons, n, { workspace: 'C:/other' });
    lesson(lessons, 9);
    await job.run(ctx());
    expect(asked[0]).not.toContain('Lesson 9');
    expect(lessons.recent('C:/other', 50).some((l) => l.route === SYNTHESIS_ROUTE)).toBe(true);
    expect(lessons.recent(WS, 50).some((l) => l.route === SYNTHESIS_ROUTE)).toBe(false);
    expect(lessons.workspaces().sort()).toEqual(['C:/other', WS].sort());
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('ast-refresh', () => {
  const run = (extra: Partial<RunStat> = {}): RunStat => ({
    id: 1,
    createdAt: 5000,
    initiativeId: 'i',
    profile: 'godlion',
    workspace: WS,
    archetype: 'ENGINEERING_FEATURE',
    activeAgents: [],
    status: 'EXECUTED_SUCCESSFULLY',
    filesChanged: 3,
    durationMs: 1,
    ...extra,
  });

  const setup = (runs: RunStat[], exec?: RunCommand, hasGraph = () => true) => {
    const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
    const store = new IdleStateStore(':memory:');
    let now = 6000;
    const job = createAstRefreshJob({
      runs: () => runs,
      store,
      hasGraph,
      command: 'graphify',
      now: () => now,
      exec: exec ?? (async (command, args, { cwd }) => (calls.push({ command, args, cwd }), 'graph updated: 120 nodes')),
    });
    return { job, calls, store, setNow: (n: number) => (now = n) };
  };

  it('refreshes the graph of a workspace where a run kept its changes, in that workspace', async () => {
    const { job, calls } = setup([run()]);
    expect(await job.due!()).toBe(true);
    expect(await job.run(ctx())).toContain(WS);
    expect(calls).toEqual([{ command: 'graphify', args: ['update', '.'], cwd: WS }]);
    expect(await job.due!()).toBe(false);
  });

  it.each([
    ['a run that failed (its changes were rolled back)', { status: 'FAILED_EXECUTION' }],
    ['a run that changed no files', { filesChanged: 0 }],
    ['a run with no workspace', { workspace: '' }],
  ])('is not due for %s', async (_name, over) => {
    expect((await setup([run(over as Partial<RunStat>)]).job.due!())).toBe(false);
  });

  it('does not start a graph in a workspace that never had one', async () => {
    expect(await setup([run()], undefined, () => false).job.due!()).toBe(false);
  });

  it('is due again when a later run changed files, including one that finished while it was parsing', async () => {
    const runs = [run()];
    const { job, setNow } = setup(runs);
    setNow(6000);
    await job.run(ctx());
    expect(await job.due!()).toBe(false);
    runs.unshift(run({ id: 2, createdAt: 6500 }));
    expect(await job.due!()).toBe(true);
  });

  it('records nothing when the command fails or is cut off, so it is tried again', async () => {
    const { job } = setup([run()], async () => {
      throw new Error('graphify not found');
    });
    await expect(job.run(ctx())).rejects.toThrow('not found');
    expect(await job.due!()).toBe(true);
  });

  it('is stopped by a message: the command is killed through the signal, and the job counts as interrupted, not failed', async () => {
    let t = 1_000_000;
    const activity = new ActivityWatcher(() => t);
    let sawSignal: AbortSignal | undefined;
    const exec: RunCommand = (_c, _a, { signal }) =>
      new Promise((_, reject) => {
        sawSignal = signal;
        signal.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true });
      });
    const store = new IdleStateStore(':memory:');
    const job = createAstRefreshJob({ runs: () => [run()], store, hasGraph: () => true, exec, now: () => t });
    const controller = new IdleWorkController({ activity, idleAfterMs: 1000, now: () => t });
    controller.register(job);
    controller.start();
    t += 5000;
    await controller.tick();
    expect(controller.status().running).toEqual(['ast-refresh']);

    activity.touch('web');
    await controller.whenSettled();
    await controller.stop();
    expect(sawSignal?.aborted).toBe(true);
    const status = controller.status().jobs[0];
    expect(status.lastOutcome).toBe('interrupted');
    expect(status.failed).toBe(0);
    expect(await job.due!()).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('memory-compaction', () => {
  const HOUR = 3_600_000;
  const NOW = Date.parse('2026-10-05T12:00:00Z');
  const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();

  /** Puts entries straight into the client's store, with the ages and trust the test needs. */
  function seed(client: MnemoryClient, entries: Array<{ id: string; content: string; agentId: string; hoursAgo: number; confidence?: number; layer?: 'raw' | 'consolidated'; category?: string }>) {
    const store = (client as any).localStore as Map<string, any>;
    for (const e of entries) {
      store.set(e.id, { id: e.id, content: e.content, category: e.category ?? 'general', agentId: e.agentId, memoryLayer: e.layer ?? 'raw', confidence: e.confidence ?? 0.9, metadata: {}, createdAt: at(e.hoursAgo), updatedAt: at(e.hoursAgo) });
    }
    return store;
  }
  const FACT = 'the gateway keeps a twenty second ceiling for local model turns during interactive chat';

  it('merges the near-duplicates that different agents stored into the most trusted one, and says what it absorbed', () => {
    const client = new MnemoryClient();
    const store = seed(client, [
      { id: 'a', content: FACT, agentId: 'architect', hoursAgo: 20, confidence: 0.9 },
      { id: 'b', content: `${FACT} today`, agentId: 'engineer', hoursAgo: 19, confidence: 0.95 },
      { id: 'c', content: 'owner prefers pnpm over npm for installs in every project', agentId: 'architect', hoursAgo: 18 },
    ]);
    const result = client.compact({ now: NOW, similarity: 0.8 });

    expect(result).toMatchObject({ merged: 1, evicted: 0, rawBefore: 3 });
    expect([...store.keys()].sort()).toEqual(['b', 'c']);
    expect(store.get('b').memoryLayer).toBe('consolidated');
    expect(store.get('b').metadata.absorbed).toEqual(['a']);
    expect(store.get('c').memoryLayer).toBe('raw');
  });

  it('leaves recent entries, consolidated entries and different categories alone', () => {
    const client = new MnemoryClient();
    const store = seed(client, [
      { id: 'fresh1', content: FACT, agentId: 'a', hoursAgo: 1 },
      { id: 'fresh2', content: FACT, agentId: 'b', hoursAgo: 1 },
      { id: 'old', content: FACT, agentId: 'c', hoursAgo: 30, layer: 'consolidated' },
      { id: 'other1', content: FACT, agentId: 'a', hoursAgo: 30, category: 'decision' },
      { id: 'other2', content: FACT, agentId: 'b', hoursAgo: 30 },
    ]);
    expect(client.compact({ now: NOW })).toMatchObject({ merged: 0, evicted: 0 });
    expect(store.size).toBe(5);
  });

  it('caps the raw layer, dropping the least trusted and then the oldest', () => {
    const client = new MnemoryClient();
    const store = seed(client, [
      { id: 'keep-new', content: 'alpha one', agentId: 'a', hoursAgo: 1, confidence: 0.9 },
      { id: 'keep-old', content: 'beta two', agentId: 'a', hoursAgo: 40, confidence: 0.9 },
      { id: 'weak', content: 'gamma three', agentId: 'a', hoursAgo: 2, confidence: 0.3 },
      { id: 'weak-old', content: 'delta four', agentId: 'a', hoursAgo: 50, confidence: 0.3 },
    ]);
    const result = client.compact({ now: NOW, maxRaw: 2 });
    expect(result.evicted).toBe(2);
    expect([...store.keys()].sort()).toEqual(['keep-new', 'keep-old']);
  });

  it('stops when it is told to', () => {
    const client = new MnemoryClient();
    const store = seed(client, [
      { id: 'a', content: FACT, agentId: 'a', hoursAgo: 20 },
      { id: 'b', content: FACT, agentId: 'b', hoursAgo: 20 },
    ]);
    const abort = new AbortController();
    abort.abort();
    expect(client.compact({ now: NOW, signal: abort.signal }).merged).toBe(0);
    expect(store.size).toBe(2);
  });

  it('is due only once the raw layer is big enough to be worth tidying', async () => {
    const client = new MnemoryClient();
    const job = createMemoryCompactionJob({ memory: client, minRaw: 3 });
    seed(client, [{ id: 'a', content: 'one', agentId: 'a', hoursAgo: 1 }, { id: 'b', content: 'two', agentId: 'a', hoursAgo: 1 }]);
    expect(await job.due!()).toBe(false);
    seed(client, [{ id: 'c', content: 'three', agentId: 'a', hoursAgo: 1 }]);
    expect(await job.due!()).toBe(true);
    expect(await job.run(ctx())).toContain('duplicate memories merged');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('model-warmup', () => {
  const item = (identifier: string): LmsModelItem => ({ identifier });

  const setup = (overrides: {
    models?: string[];
    loaded?: LmsModelItem[];
    cliAvailable?: boolean;
    ping?: boolean;
    exec?: RunCommand;
  } = {}) => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const job = createModelWarmupJob({
      baseUrl: 'http://localhost:1234/v1',
      models: overrides.models ?? ['gemma-4-e2b-it-qat'],
      cliAvailable: () => overrides.cliAvailable ?? true,
      ping: async () => overrides.ping ?? true,
      loadedModels: () => overrides.loaded ?? [],
      command: 'lms',
      exec: overrides.exec ?? (async (command, args) => (calls.push({ command, args }), 'loaded')),
    });
    return { job, calls };
  };

  it('is not due when the lms CLI is unavailable', async () => {
    const { job } = setup({ cliAvailable: false });
    expect(await job.due!()).toBe(false);
  });

  it('is not due when the local server does not answer', async () => {
    const { job } = setup({ ping: false });
    expect(await job.due!()).toBe(false);
  });

  it('is not due against an Ollama endpoint', async () => {
    const job = createModelWarmupJob({ baseUrl: 'http://localhost:11434/v1', models: ['llama3.2'], cliAvailable: () => true, ping: async () => true, loadedModels: () => [] });
    expect(await job.due!()).toBe(false);
  });

  it('is not due once every required model is already loaded (matched fuzzily, not just by exact id)', async () => {
    const { job } = setup({ models: ['gemma'], loaded: [item('gemma:2')] });
    expect(await job.due!()).toBe(false);
  });

  it('is due when a required model is missing', async () => {
    const { job } = setup({ loaded: [] });
    expect(await job.due!()).toBe(true);
  });

  it('loads each missing model and reports what it loaded', async () => {
    const { job, calls } = setup({ models: ['gemma-4-e2b-it-qat', 'another-model'], loaded: [item('another-model')] });
    const summary = await job.run(ctx());
    expect(calls).toEqual([{ command: 'lms', args: ['load', 'gemma-4-e2b-it-qat', '-c', '32768', '-y'] }]);
    expect(summary).toContain('gemma-4-e2b-it-qat');
    expect(summary).not.toContain('another-model');
  });

  it('calls exec zero times and reports nothing to do when nothing is missing', async () => {
    const { job, calls } = setup({ loaded: [item('gemma-4-e2b-it-qat')] });
    expect(await job.run(ctx())).toContain('already loaded');
    expect(calls).toEqual([]);
  });

  it('is stopped by a message: the load is killed through the signal, and the job counts as interrupted, not failed', async () => {
    let t = 1_000_000;
    const activity = new ActivityWatcher(() => t);
    let sawSignal: AbortSignal | undefined;
    const exec: RunCommand = (_c, _a, { signal }) =>
      new Promise((_, reject) => {
        sawSignal = signal;
        signal.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true });
      });
    const { job } = setup({ loaded: [], exec });
    const controller = new IdleWorkController({ activity, idleAfterMs: 1000, now: () => t });
    controller.register(job);
    controller.start();
    t += 5000;
    await controller.tick();
    expect(controller.status().running).toEqual(['model-warmup']);

    activity.touch('web');
    await controller.whenSettled();
    await controller.stop();
    expect(sawSignal?.aborted).toBe(true);
    const status = controller.status().jobs[0];
    expect(status.lastOutcome).toBe('interrupted');
    expect(status.failed).toBe(0);
  });
});
