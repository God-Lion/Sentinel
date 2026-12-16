import { describe, it, expect } from 'vitest';
import { createFailurePostmortemJobs, parseJsonObject, readErrorText, type LocalModelCall } from '../src/core/runtime/idle_jobs.js';
import { IdleWorkController, type IdleJob } from '../src/core/runtime/idle_work.js';
import { ActivityWatcher } from '../src/core/channels/activity.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { LessonStore } from '../src/core/memory/lessons.js';
import type { RunStat } from '../src/core/improvement/store.js';
import type { ChannelAdapter, InboundMessage, OutboundMessage } from '../src/core/channels/types.js';

const run = (id: number, extra: Partial<RunStat> = {}): RunStat => ({
  id,
  createdAt: 1,
  initiativeId: `init-${id}`,
  profile: 'godlion',
  workspace: 'C:/work/app',
  title: `Task ${id}`,
  archetype: 'ENGINEERING_FEATURE',
  activeAgents: [],
  status: 'FAILED_EXECUTION',
  durationMs: 1000,
  error: 'software-engineer failed: TypeError: Cannot read properties of undefined (reading "map") at src/app.ts:12',
  ...extra,
});

const signal = () => new AbortController().signal;
const ctx = (s = signal()) => ({ signal: s, log: () => {} });

const scoutAnswer = JSON.stringify({ component: 'software-engineer', errorClass: 'TypeError', cause: 'an undefined value was mapped in src/app.ts' });
const architectAnswer = JSON.stringify({ title: 'Guard undefined lists', lesson: 'Check that a list exists before calling map on it in src/app.ts.', files: ['src/app.ts'] });

function jobs(runs: RunStat[], scout: LocalModelCall, architect: LocalModelCall, store = new LessonStore(':memory:')) {
  const [triage, lessons] = createFailurePostmortemJobs({ runs: () => runs, lessons: () => store, scout, architect });
  return { triage, lessons, store };
}

describe('parseJsonObject', () => {
  it('finds the object in prose, fences, and thinking that holds braces of its own', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonObject('Here you go:\n```json\n{"a":1,"b":{"c":2}}\n```')).toEqual({ a: 1, b: { c: 2 } });
    expect(parseJsonObject('Thinking: a set looks like {x, y} here. Answer: {"a": 1}')).toEqual({ a: 1 });
  });

  it('says nothing when there is no object', () => {
    expect(parseJsonObject('no json here')).toBeUndefined();
    expect(parseJsonObject('[1,2]')).toBeUndefined();
    expect(parseJsonObject('{broken')).toBeUndefined();
  });
});

describe('readErrorText', () => {
  it('reads the runner\'s wording, and what it names', () => {
    expect(readErrorText('software-engineer failed: TypeError: x is undefined')).toEqual({ component: 'software-engineer', errorClass: 'TypeError', cause: 'TypeError: x is undefined' });
    expect(readErrorText('pm failed: the request timed out').errorClass).toBe('Timeout');
    expect(readErrorText('something odd')).toEqual({ component: 'unknown', errorClass: 'Unknown', cause: 'something odd' });
  });
});

describe('failure post-mortems', () => {
  it('turns a failed run into a lesson, scout first and architect second, marked as automatic', async () => {
    const asked: string[] = [];
    const { triage, lessons, store } = jobs(
      [run(7)],
      async (_s, p) => (asked.push('scout'), scoutAnswer),
      async (_s, p) => (asked.push(`architect:${p}`), architectAnswer),
    );

    expect(await triage.due!()).toBe(true);
    expect(await lessons.due!()).toBe(false); // nothing for the architect until the scout has read it
    await triage.run(ctx());
    expect(await lessons.due!()).toBe(true);
    await lessons.run(ctx());

    const [lesson] = store.recent('C:/work/app', 5);
    expect(lesson.title).toBe('[run 7] Guard undefined lists');
    expect(lesson.text).toMatch(/^Automatic post-mortem \(unverified\): Check that a list exists/);
    expect(lesson).toMatchObject({ outcome: 'failed', route: 'ENGINEERING_FEATURE', files: ['src/app.ts'] });
    // the architect was given the scout's facts, not the raw error
    expect(asked[1]).toContain('Kind of error: TypeError');
    expect(asked[1]).toContain('an undefined value was mapped');

    // written up: nothing is due any more
    expect(await triage.due!()).toBe(false);
    expect(await lessons.due!()).toBe(false);
  });

  it('falls back to reading the error as text when the small model answers nonsense, so the next step never waits', async () => {
    const { triage, lessons, store } = jobs([run(1)], async () => 'sorry, I cannot help with that', async (_s, p) => (p.includes('Kind of error: TypeError') ? architectAnswer : '{"skip":true}'));
    await triage.run(ctx());
    await lessons.run(ctx());
    expect(store.recent('C:/work/app', 5)).toHaveLength(1);
  });

  it('skips what is no lesson: a provider outage, a stop, a run with no error', async () => {
    const { triage } = jobs(
      [
        run(1, { error: 'triage failed: 429 RESOURCE_EXHAUSTED: Please retry in 21s' }),
        run(2, { status: 'CANCELLED', error: 'RunCancelledError' }),
        run(3, { error: undefined }),
      ],
      async () => scoutAnswer,
      async () => architectAnswer,
    );
    expect(await triage.due!()).toBe(false);
  });

  it('does not write up a run that already has a lesson', async () => {
    const store = new LessonStore(':memory:');
    store.record({ workspace: 'C:/work/app', outcome: 'failed', route: 'x', title: '[run 7] earlier', text: 'An earlier lesson about this run.' });
    const { triage } = jobs([run(7)], async () => scoutAnswer, async () => architectAnswer, store);
    expect(await triage.due!()).toBe(false);
  });

  it('keeps no lesson when the architect sees nothing to teach, and does not ask about that run again', async () => {
    let asks = 0;
    const { triage, lessons, store } = jobs([run(1)], async () => scoutAnswer, async () => (asks++, '{"skip": true}'));
    await triage.run(ctx());
    await lessons.run(ctx());
    expect(store.recent('C:/work/app', 5)).toHaveLength(0);
    expect(await lessons.due!()).toBe(false);
    expect(asks).toBe(1);
  });

  it('refuses a lesson that is too thin to help', async () => {
    const { triage, lessons, store } = jobs([run(1)], async () => scoutAnswer, async () => '{"title":"x","lesson":"be careful"}');
    await triage.run(ctx());
    await lessons.run(ctx());
    expect(store.recent('C:/work/app', 5)).toHaveLength(0);
  });

  it('works through a small batch per run, so a unit is cheap to throw away', async () => {
    let asks = 0;
    const many = Array.from({ length: 8 }, (_, i) => run(i + 1, { error: `agent${i} failed: boom ${i}` }));
    const { triage } = jobs(many, async () => (asks++, scoutAnswer), async () => architectAnswer);
    await triage.run(ctx());
    expect(asks).toBe(3);
  });

  it('stops between runs when aborted, and keeps nothing half-done', async () => {
    const abort = new AbortController();
    let asks = 0;
    const { triage, lessons } = jobs([run(1), run(2), run(3)], async () => (asks++, abort.abort(), scoutAnswer), async () => architectAnswer);
    await triage.run(ctx(abort.signal));
    expect(asks).toBe(1);
    // the first run's facts were kept, the others are still to do
    expect(await lessons.due!()).toBe(true);
    expect(await triage.due!()).toBe(true);
  });

  it('is reported as interrupted, not failed, when the model call is cut off mid-answer', async () => {
    let w = 1_000_000;
    const activity = new ActivityWatcher(() => w);
    const c = new IdleWorkController({ activity, now: () => w, idleAfterMs: 1000, log: () => {} });
    const aborting: LocalModelCall = (_s, _p, sig) =>
      new Promise((_, reject) => sig.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true }));
    const { triage } = jobs([run(1)], aborting, async () => architectAnswer);
    c.register(triage);
    w += 5_000;
    await c.tick();
    expect(c.status().running).toEqual(['failure-triage']);
    expect(c.preempt()).toBe(1);
    await c.whenSettled();
    expect(c.status().jobs[0]).toMatchObject({ lastOutcome: 'interrupted', failed: 0 });
  });
});

describe('a message on a channel preempts background work', () => {
  it('reaches the running job through the gateway, before the message is even routed', async () => {
    const sent: OutboundMessage[] = [];
    const adapter: ChannelAdapter = {
      id: 'telegram',
      name: 'Telegram (test)',
      connected: true,
      onMessage: () => {},
      start: async () => {},
      stop: async () => {},
      send: async (_t, m) => void sent.push(m),
    };
    let now = 1_000_000;
    const gateway = new ChannelGateway({ adapters: [adapter], now: () => now, log: () => {} });
    const c = new IdleWorkController({ activity: gateway.activity, now: () => now, idleAfterMs: 1000, log: () => {} });
    c.start();

    let aborted = false;
    const job: IdleJob = {
      id: 'long',
      engine: 'architect',
      cooldownMs: 1000,
      run: ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          }),
        ),
    };
    c.register(job);
    now += 5_000;
    await c.tick();
    expect(c.status().running).toEqual(['long']);

    const message: InboundMessage = { channel: 'telegram', threadId: 't1', userId: 'u1', userName: 'alice', text: '/help', kind: 'command', raw: {}, timestamp: now };
    adapter.onMessage(message);
    expect(aborted).toBe(true); // synchronously: not after the message was handled
    expect(gateway.activity.lastChannel).toBe('telegram');
    await c.stop();
  });
});

describe('the patience of background model calls', () => {
  it('gives an idle-time call two minutes, unlike the seconds an interactive reply gets, and can be set', async () => {
    const { callTimeoutMs } = await import('../src/core/runtime/idle_jobs.js');
    expect(callTimeoutMs({})).toBe(120_000);
    expect(callTimeoutMs({ PIPELINE_IDLE_CALL_TIMEOUT_MS: '300000' } as any)).toBe(300_000);
    expect(callTimeoutMs({ PIPELINE_IDLE_CALL_TIMEOUT_MS: '10' } as any)).toBe(120_000); // too short to be meant
    expect(callTimeoutMs({ PIPELINE_IDLE_CALL_TIMEOUT_MS: 'soon' } as any)).toBe(120_000);
  });
});
