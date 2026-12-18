import { describe, expect, it } from 'vitest';
import {
  SlmPreemptedError,
  SlmRefusedError,
  SlmScheduler,
  currentLane,
  engineForBaseUrl,
  runInLane,
  slmSchedulerSettings,
  type SlmLease,
} from '../src/core/models/slm_lanes.js';

/** A clock the test moves by hand, so "this call usually takes 10 s" needs no waiting. */
function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

const lease = async (s: SlmScheduler, engine: 'primary' | 'secondary', lane: 'decision' | 'agent' | 'background', opts = {}): Promise<SlmLease> => {
  const a = await s.acquire(engine, lane, opts);
  if (!a.ok) throw new Error(`refused: ${a.reason}`);
  return a.lease;
};

describe('SlmScheduler: slots and priority', () => {
  it('grants a free slot at once and frees it on release (idempotent)', async () => {
    const s = new SlmScheduler();
    const a = await lease(s, 'primary', 'agent');
    expect(s.snapshot().engines.primary.inFlight).toHaveLength(1);
    a.release();
    a.release();
    expect(s.snapshot().engines.primary.inFlight).toHaveLength(0);
  });

  it('queues agent turns for the primary and runs them in order', async () => {
    const s = new SlmScheduler();
    const first = await lease(s, 'primary', 'agent');
    const order: string[] = [];
    const second = s.acquire('primary', 'agent').then((a) => (order.push('second'), a));
    const third = s.acquire('primary', 'agent').then((a) => (order.push('third'), a));
    await Promise.resolve();
    expect(s.snapshot().engines.primary.queued.agent).toBe(2);
    first.release();
    const b = await second;
    expect(order).toEqual(['second']);
    if (b.ok) b.lease.release();
    const c = await third;
    expect(c.ok).toBe(true);
    expect(order).toEqual(['second', 'third']);
  });

  it('gives a freed slot to a waiting decision before an agent that queued first', async () => {
    const s = new SlmScheduler();
    const holder = await lease(s, 'primary', 'agent');
    const order: string[] = [];
    const agent = s.acquire('primary', 'agent').then((a) => (order.push('agent'), a));
    const decision = s.acquire('primary', 'decision', { queue: true }).then((a) => (order.push('decision'), a));
    holder.release();
    const d = await decision;
    expect(order[0]).toBe('decision');
    if (d.ok) d.lease.release();
    await agent;
    expect(order).toEqual(['decision', 'agent']);
  });
});

describe('SlmScheduler: a decision never waits behind the wrong thing', () => {
  it('cuts off a background holder and takes its slot', async () => {
    const s = new SlmScheduler();
    const bg = await lease(s, 'primary', 'background');
    const pending = s.acquire('primary', 'decision');
    expect(bg.signal.aborted).toBe(true);
    expect(bg.signal.reason).toBeInstanceOf(SlmPreemptedError);
    bg.release(); // the cut-off call let go
    const got = await pending;
    expect(got.ok).toBe(true);
    expect(s.snapshot().lanes.decision.preemptedOthers).toBe(1);
  });

  it('records how long each cut-off call had run, and says so in the log', async () => {
    const c = clock();
    const lines: string[] = [];
    const s = new SlmScheduler({ now: c.now, log: (m) => lines.push(m) });
    const first = await lease(s, 'primary', 'background');
    c.advance(83_000);
    const pending = s.acquire('primary', 'decision');
    first.release(); // the cut-off call let go; the decision takes the slot
    expect((await pending).ok).toBe(true);
    const bg = s.snapshot().lanes.background;
    expect(bg).toMatchObject({ cutOff: 1, cutOffRunMs: 83_000, cutOffLongestMs: 83_000 });
    expect(lines).toHaveLength(2); // the cut-off, then the release
    expect(lines[0]).toMatch(/cut off a background call on the primary .* after it had run 83\.0 s \(1 so far, longest 83\.0 s\)/);
  });

  it('measures how long a cut-off call takes to let go, and marks the decision that took its slot', async () => {
    const c = clock();
    const lines: string[] = [];
    const s = new SlmScheduler({ now: c.now, log: (m) => lines.push(m) });
    const bg = await lease(s, 'primary', 'background');
    c.advance(5_000);
    const pending = s.acquire('primary', 'decision');
    c.advance(700); // the server needed this long to stop generating
    bg.release();
    const got = await pending;
    expect(got.ok && got.lease.afterCutOff).toBe(true);
    expect(s.snapshot().lanes.background).toMatchObject({ cutOffReleased: 1, cutOffReleaseMs: 700, cutOffReleaseLongestMs: 700 });
    expect(lines.some((l) => /let go 700 ms after it was told to/.test(l))).toBe(true);
    // Only the first decision after a cut-off is the one it was for
    if (got.ok) got.lease.release();
    const next = await s.acquire('primary', 'decision');
    expect(next.ok && next.lease.afterCutOff).toBe(false);
  });

  it('does not mark a decision that found a free slot, or a cut-off that went stale', async () => {
    const c = clock();
    const s = new SlmScheduler({ now: c.now, preemptGraceMs: 20 });
    const free = await s.acquire('primary', 'decision');
    expect(free.ok && free.lease.afterCutOff).toBe(false);
    if (free.ok) free.lease.release();
    const bg = await lease(s, 'primary', 'background');
    void s.acquire('primary', 'decision');
    c.advance(60_000);
    bg.release();
    const late = await s.acquire('primary', 'decision');
    expect(late.ok && late.lease.afterCutOff).toBe(false);
  });

  it('does not wait for a background call that ignores the cut-off: it spills after the grace', async () => {
    const s = new SlmScheduler({ preemptGraceMs: 20 });
    await lease(s, 'primary', 'background');
    const got = await s.acquire('primary', 'decision');
    expect(got).toEqual({ ok: false, reason: 'spill' });
  });

  it('spills at once when the holder is another decision', async () => {
    const s = new SlmScheduler();
    await lease(s, 'primary', 'decision');
    expect(await s.acquire('primary', 'decision')).toEqual({ ok: false, reason: 'spill' });
    expect(s.snapshot().lanes.decision.spilled).toBe(1);
  });

  it('spills at once when the agent call in flight has no history or will take long', async () => {
    const c = clock();
    const s = new SlmScheduler({ now: c.now });
    const first = await lease(s, 'primary', 'agent');
    expect(await s.acquire('primary', 'decision')).toEqual({ ok: false, reason: 'spill' }); // no history: unknown counts as long

    c.advance(30_000);
    first.release(); // agent calls take about 30 s here
    const next = await lease(s, 'primary', 'agent');
    c.advance(1_000);
    expect(await s.acquire('primary', 'decision')).toEqual({ ok: false, reason: 'spill' }); // ~29 s to go
    next.release();
  });

  it('waits for an agent call that is about to finish', async () => {
    const c = clock();
    const s = new SlmScheduler({ now: c.now, decisionWaitMs: 1000 });
    const first = await lease(s, 'primary', 'agent');
    c.advance(10_000);
    first.release(); // agent calls take about 10 s here
    const next = await lease(s, 'primary', 'agent');
    c.advance(9_500); // 500 ms to go: within the decision's patience
    const waiting = s.acquire('primary', 'decision');
    next.release();
    const got = await waiting;
    expect(got.ok).toBe(true);
  });

  it('with queue: true it waits for the slot instead of spilling', async () => {
    const s = new SlmScheduler();
    const holder = await lease(s, 'primary', 'decision');
    const waiting = s.acquire('primary', 'decision', { queue: true });
    holder.release();
    expect((await waiting).ok).toBe(true);
  });
  it('cuts off a background holder when an agent turn needs the slot', async () => {
    const s = new SlmScheduler();
    const bg = await lease(s, 'primary', 'background');
    const pending = s.acquire('primary', 'agent');
    expect(bg.signal.aborted).toBe(true);
    expect(bg.signal.reason).toBeInstanceOf(SlmPreemptedError);
    bg.release();
    const got = await pending;
    expect(got.ok).toBe(true);
    expect(s.snapshot().lanes.agent.preemptedOthers).toBe(1);
  });
});

describe('SlmScheduler: backpressure', () => {
  it('sheds background work when its queue is full', async () => {
    const s = new SlmScheduler({ maxQueued: { background: 1 } });
    await lease(s, 'primary', 'agent');
    void s.acquire('primary', 'background');
    expect(await s.acquire('primary', 'background')).toEqual({ ok: false, reason: 'shed' });
    expect(s.snapshot().lanes.background.shed).toBe(1);
  });

  it('refuses a waiter that has waited too long', async () => {
    const s = new SlmScheduler();
    await lease(s, 'primary', 'agent');
    expect(await s.acquire('primary', 'agent', { maxWaitMs: 15 })).toEqual({ ok: false, reason: 'timeout' });
    expect(s.snapshot().engines.primary.queued.agent).toBe(0);
  });

  it('leaves the queue when the caller gives up', async () => {
    const s = new SlmScheduler();
    await lease(s, 'primary', 'agent');
    const stop = new AbortController();
    const waiting = s.acquire('primary', 'agent', { signal: stop.signal });
    stop.abort();
    expect(await waiting).toEqual({ ok: false, reason: 'aborted' });
    expect(s.snapshot().engines.primary.queued.agent).toBe(0);
  });

  it('frees a lease that was never released once it is older than maxHoldMs', async () => {
    const c = clock();
    const s = new SlmScheduler({ now: c.now, maxHoldMs: 60_000 });
    const lost = await lease(s, 'primary', 'agent');
    const waiting = s.acquire('primary', 'agent');
    c.advance(61_000);
    s.snapshot(); // anything that looks at the scheduler reaps what expired, and the waiter gets the slot
    expect(lost.signal.aborted).toBe(true);
    expect((await waiting).ok).toBe(true);
    lost.release(); // the lost caller finally lets go: harmless, it does not free the new holder's slot
    expect(s.snapshot().engines.primary.inFlight).toHaveLength(1);
  });

  it('run() releases the lease when the work throws, and throws SlmRefusedError when refused', async () => {
    const s = new SlmScheduler({ maxQueued: { background: 1 } });
    await expect(s.run('primary', 'agent', {}, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(s.snapshot().engines.primary.inFlight).toHaveLength(0);

    const held = await lease(s, 'primary', 'agent');
    void s.acquire('primary', 'background');
    await expect(s.run('primary', 'background', {}, async () => 'x')).rejects.toBeInstanceOf(SlmRefusedError);
    held.release();
  });
});

describe('SlmScheduler: the secondary keeps a slot for chat', () => {
  it('lets background take only slots - reserve of the secondary', async () => {
    const s = new SlmScheduler({ slots: { secondary: 2 } });
    const bg = await lease(s, 'secondary', 'background');
    const second = s.acquire('secondary', 'background', { maxWaitMs: 15 });
    expect(await second).toEqual({ ok: false, reason: 'timeout' }); // the second slot is kept for a decision
    const chat = await lease(s, 'secondary', 'decision');
    expect(chat.lane).toBe('decision');
    bg.release();
    chat.release();
  });

  it('does not let one engine\'s load affect the other', async () => {
    const s = new SlmScheduler();
    await lease(s, 'primary', 'agent');
    expect((await s.acquire('secondary', 'agent')).ok).toBe(true);
  });
});

describe('SlmScheduler: switches and reporting', () => {
  it('SLM_LANES=off grants everything at once', async () => {
    const s = new SlmScheduler(slmSchedulerSettings({ SLM_LANES: 'off' } as NodeJS.ProcessEnv));
    await lease(s, 'primary', 'agent');
    expect((await s.acquire('primary', 'decision')).ok).toBe(true);
    expect((await s.acquire('primary', 'background')).ok).toBe(true);
  });

  it('reads its settings from the environment, and follows OLLAMA_NUM_PARALLEL', () => {
    const settings = slmSchedulerSettings({ SLM_PRIMARY_SLOTS: '2', OLLAMA_NUM_PARALLEL: '3', SLM_DECISION_WAIT_MS: '250' } as NodeJS.ProcessEnv);
    expect(settings.slots).toEqual({ primary: 2, secondary: 3 });
    expect(settings.decisionWaitMs).toBe(250);
    expect(slmSchedulerSettings({} as NodeJS.ProcessEnv).slots).toEqual({ primary: 1, secondary: 2 });
  });

  it('reports the wait of each lane and a one-line summary', async () => {
    const c = clock();
    const s = new SlmScheduler({ now: c.now });
    const first = await lease(s, 'primary', 'agent');
    const waiting = s.acquire('primary', 'agent');
    c.advance(400);
    first.release();
    await waiting;
    expect(s.snapshot().lanes.agent.waitP95Ms).toBe(400);
    expect(s.describe()).toMatch(/primary 1\/1 busy \(agent\)/);
  });
});

describe('lanes of a call', () => {
  it('a lane set by runInLane follows the call through awaits', async () => {
    expect(currentLane()).toBeUndefined();
    await runInLane('background', async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(currentLane()).toBe('background');
    });
    expect(currentLane()).toBeUndefined();
  });

  it('knows which engine serves an address', () => {
    const env = { SECONDARY_SLM_BASE_URL: 'http://localhost:11434/v1' } as NodeJS.ProcessEnv;
    expect(engineForBaseUrl('http://127.0.0.1:11434/v1', env)).toBe('secondary');
    expect(engineForBaseUrl('http://localhost:1234/v1', env)).toBe('primary');
    expect(engineForBaseUrl('not a url', env)).toBe('primary');

    const sharedOllamaEnv = {
      PRIMARY_SLM_BASE_URL: 'http://127.0.0.1:11434/v1',
      PRIMARY_SLM_MODEL: 'gemma4:12b',
      SECONDARY_SLM_BASE_URL: 'http://127.0.0.1:11434/v1',
      SECONDARY_SLM_MODEL: 'qwen3:8b',
    } as NodeJS.ProcessEnv;
    expect(engineForBaseUrl('http://127.0.0.1:11434/v1', sharedOllamaEnv, 'gemma4:12b')).toBe('primary');
    expect(engineForBaseUrl('http://127.0.0.1:11434/v1', sharedOllamaEnv, 'qwen3:8b')).toBe('secondary');
    expect(engineForBaseUrl('http://127.0.0.1:11434/v1', sharedOllamaEnv)).toBe('secondary');
    expect(slmSchedulerSettings({ ...sharedOllamaEnv, OLLAMA_NUM_PARALLEL: '2' } as NodeJS.ProcessEnv).sharedSlots).toBe(2);
  });

  it('enforces sharedSlots across primary and secondary when both share one local Ollama host', async () => {
    const s = new SlmScheduler({ slots: { primary: 1, secondary: 2 }, sharedSlots: 2 });
    const p1 = await lease(s, 'primary', 'agent');
    const s1 = await lease(s, 'secondary', 'decision');
    const blocked = await s.acquire('secondary', 'decision', { queue: true, maxWaitMs: 20 });
    expect(blocked).toEqual({ ok: false, reason: 'timeout' });
    const queued = s.acquire('secondary', 'decision', { queue: true, maxWaitMs: 200 });
    p1.release();
    const granted = await queued;
    expect(granted.ok).toBe(true);
    if (granted.ok) granted.lease.release();
    s1.release();
  });
});
