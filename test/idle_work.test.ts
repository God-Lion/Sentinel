import { describe, it, expect, vi, afterEach } from 'vitest';
import { ActivityWatcher } from '../src/core/channels/activity.js';
import { IdleWorkController, idleWorkSettings, type IdleJob, type IdleJobContext } from '../src/core/runtime/idle_work.js';

/** A clock the test moves, so "five minutes of quiet" takes no time. */
function world() {
  let t = 1_000_000;
  const now = () => t;
  const activity = new ActivityWatcher(now);
  return { activity, now, advance: (ms: number) => (t += ms) };
}

/** A job that runs until it is aborted or `finish()` is called, and records how it ended. */
function controllable(id: string, extra: Partial<IdleJob> = {}) {
  const state = { starts: 0, signals: [] as AbortSignal[], finish: undefined as undefined | (() => void) };
  const job: IdleJob = {
    id,
    engine: 'architect',
    cooldownMs: 60_000,
    async run({ signal }: IdleJobContext) {
      state.starts++;
      state.signals.push(signal);
      await new Promise<void>((resolve, reject) => {
        state.finish = resolve;
        signal.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true });
      });
      return 'did a thing';
    },
    ...extra,
  };
  return { job, state };
}

describe('ActivityWatcher', () => {
  it('counts the quiet from when it started until someone speaks, then from the last message', () => {
    const { activity, advance } = world();
    advance(120_000);
    expect(activity.idleForMs()).toBe(120_000);
    expect(activity.lastInteractionAt).toBeNull();
    activity.touch('web');
    expect(activity.idleForMs()).toBe(0);
    expect(activity.lastChannel).toBe('web');
    advance(30_000);
    expect(activity.idleForMs()).toBe(30_000);
  });

  it('tells listeners at once, survives one that throws, and lets one go', () => {
    const { activity } = world();
    const heard: string[] = [];
    activity.onActivity(() => {
      throw new Error('bad listener');
    });
    const off = activity.onActivity((i) => heard.push(i.channel));
    activity.touch('telegram');
    off();
    activity.touch('slack');
    expect(heard).toEqual(['telegram']);
  });
});

describe('IdleWorkController', () => {
  const controllers: IdleWorkController[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(controllers.splice(0).map((c) => c.stop()));
  });
  const make = (w: ReturnType<typeof world>, options: Partial<ConstructorParameters<typeof IdleWorkController>[0]> = {}) => {
    const logs: string[] = [];
    const c = new IdleWorkController({ activity: w.activity, now: w.now, idleAfterMs: 300_000, log: (_l, m) => logs.push(m), ...options });
    controllers.push(c);
    return { c, logs };
  };

  it('does nothing until it has been quiet long enough', async () => {
    const w = world();
    const { c } = make(w);
    const { job, state } = controllable('a');
    c.register(job);
    w.advance(299_000);
    await c.tick();
    expect(state.starts).toBe(0);
    w.advance(1_000);
    await c.tick();
    expect(state.starts).toBe(1);
    expect(c.status().running).toEqual(['a']);
  });

  it('does not start while something else is using the models, and aborts running jobs if they become busy', async () => {
    const w = world();
    let busy = true;
    const { c } = make(w, { busy: () => busy });
    const { job, state } = controllable('a');
    c.register(job);
    w.advance(400_000);
    await c.tick();
    expect(state.starts).toBe(0);
    busy = false;
    await c.tick();
    expect(state.starts).toBe(1);
    busy = true;
    await c.tick();
    expect(state.signals[0].aborted).toBe(true);
    await c.whenSettled();
    expect(c.status().jobs[0]).toMatchObject({ lastOutcome: 'interrupted', interrupted: 1, failed: 0 });
  });

  it('stops a running job the instant someone speaks, and does not count that against it', async () => {
    const w = world();
    const { c } = make(w);
    c.start();
    const { job, state } = controllable('a');
    c.register(job);
    w.advance(400_000);
    await c.tick();
    expect(state.signals[0].aborted).toBe(false);

    w.activity.touch('web'); // synchronous: the abort is already out when touch returns
    expect(state.signals[0].aborted).toBe(true);
    expect((state.signals[0].reason as Error).message).toBe('someone spoke');
    await c.whenSettled();

    const s = c.status();
    expect(s.jobs[0]).toMatchObject({ lastOutcome: 'interrupted', interrupted: 1, completed: 0, failed: 0, state: 'idle' });
    expect(s.lastPreemptedAt).not.toBeNull();

    // owed another try, not a rest: it starts again at the next quiet, though its cooldown has not passed
    w.advance(400_000);
    await c.tick();
    expect(state.starts).toBe(2);
  });

  it('backs off a job that keeps being cut off: free the first time, then 1x, 2x ... the backoff, and a finished run clears it', async () => {
    const w = world();
    const { c } = make(w, { idleAfterMs: 10_000, interruptBackoffMs: 60_000 });
    c.start();
    const { job, state } = controllable('a');
    c.register(job);
    const cutOff = async () => {
      w.activity.touch('web');
      await c.whenSettled();
    };
    w.advance(20_000);
    await c.tick(); // start 1
    await cutOff();
    w.advance(20_000);
    await c.tick(); // the first cut-off is free: start 2
    expect(state.starts).toBe(2);
    await cutOff();

    w.advance(20_000);
    await c.tick(); // second in a row: 60 s to wait
    expect(state.starts).toBe(2);
    expect(c.status().jobs[0].state).toBe('cooling');
    w.advance(41_000);
    await c.tick();
    expect(state.starts).toBe(3);
    await cutOff();

    w.advance(100_000);
    await c.tick(); // third in a row: 120 s
    expect(state.starts).toBe(3);
    w.advance(21_000);
    await c.tick();
    expect(state.starts).toBe(4);

    state.finish?.(); // it finishes this time: the streak is gone and the ordinary cooldown applies
    await c.whenSettled();
    expect(c.status().jobs[0]).toMatchObject({ lastOutcome: 'completed', state: 'cooling' });
    w.advance(61_000);
    await c.tick();
    expect(state.starts).toBe(5);
    await cutOff();
    w.advance(20_000);
    await c.tick(); // a cut-off after a finish is a first one again
    expect(state.starts).toBe(6);
  });

  it('stays out of the way while people keep talking: each message restarts the quiet', async () => {
    const w = world();
    const { c } = make(w);
    c.start();
    const { job, state } = controllable('a');
    c.register(job);
    for (let i = 0; i < 5; i++) {
      w.advance(200_000);
      w.activity.touch('telegram');
      await c.tick();
    }
    expect(state.starts).toBe(0);
  });

  it('lets a finished job rest for its cooldown, and runs it again after', async () => {
    const w = world();
    const { c } = make(w);
    const { job, state } = controllable('a', { cooldownMs: 600_000 });
    c.register(job);
    w.advance(400_000);
    await c.tick();
    state.finish!();
    await c.whenSettled();
    expect(c.status().jobs[0]).toMatchObject({ lastOutcome: 'completed', completed: 1, lastSummary: 'did a thing', state: 'cooling' });

    await c.tick();
    expect(state.starts).toBe(1);
    w.advance(599_000);
    await c.tick();
    expect(state.starts).toBe(1);
    w.advance(1_000);
    await c.tick();
    expect(state.starts).toBe(2);
  });

  it('records a failure with its reason, logs it, and rests that job too', async () => {
    const w = world();
    const { c, logs } = make(w);
    c.register({ id: 'broken', engine: 'scout', cooldownMs: 60_000, run: async () => Promise.reject(new Error('model server is down')) });
    w.advance(400_000);
    await c.tick();
    await c.whenSettled();
    expect(c.status().jobs[0]).toMatchObject({ lastOutcome: 'failed', failed: 1, lastError: 'model server is down', state: 'cooling' });
    expect(logs.some((l) => l.includes('broken failed: model server is down'))).toBe(true);
  });

  it('gives each engine its own slots: the scout several at once, the architect one', async () => {
    const w = world();
    const { c } = make(w, { slots: { scout: 2, architect: 1 } });
    const scouts = ['s1', 's2', 's3'].map((id) => controllable(id, { engine: 'scout' }));
    const architects = ['a1', 'a2'].map((id) => controllable(id, { engine: 'architect' }));
    for (const x of [...scouts, ...architects]) c.register(x.job);
    w.advance(400_000);
    await c.tick();
    expect(c.status().running.sort()).toEqual(['a1', 's1', 's2']);
    scouts[0].state.finish!();
    await new Promise((r) => setTimeout(r, 0));
    await c.tick();
    expect(c.status().running.sort()).toEqual(['a1', 's2', 's3']);
  });

  it('skips a job with nothing to do, and one that cannot say', async () => {
    const w = world();
    const { c, logs } = make(w);
    const idle = controllable('nothing', { due: () => false });
    const unsure = controllable('unsure', {
      due: () => {
        throw new Error('store is locked');
      },
    });
    const ready = controllable('ready', { due: async () => true });
    for (const x of [idle, unsure, ready]) c.register(x.job);
    w.advance(400_000);
    await c.tick();
    expect(idle.state.starts).toBe(0);
    expect(unsure.state.starts).toBe(0);
    expect(ready.state.starts).toBe(1);
    expect(logs.some((l) => l.includes('could not tell whether it is due: store is locked'))).toBe(true);
  });

  it('does not start a job when someone spoke while it was working out whether it is due', async () => {
    const w = world();
    const { c } = make(w);
    const { job, state } = controllable('a', {
      due: async () => {
        w.activity.touch('web');
        return true;
      },
    });
    c.register(job);
    w.advance(400_000);
    await c.tick();
    expect(state.starts).toBe(0);
  });

  it('stops what is running when it is stopped, and refuses a job registered twice', async () => {
    const w = world();
    const { c } = make(w);
    c.start();
    const { job, state } = controllable('a');
    c.register(job);
    expect(() => c.register(job)).toThrow(/already registered/);
    w.advance(400_000);
    await c.tick();
    await c.stop();
    expect(state.signals[0].aborted).toBe(true);
    expect(c.status().running).toEqual([]);
    expect(c.status().enabled).toBe(false);
  });

  it('looks on a timer once started', async () => {
    vi.useFakeTimers();
    const w = world();
    const { c } = make(w, { pollMs: 1_000 });
    const { job, state } = controllable('a');
    c.register(job);
    c.start();
    w.advance(400_000);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(state.starts).toBe(1);
  });
});

describe('idleWorkSettings', () => {
  it('is off by default, with the quiet at five minutes and the scout on two slots', () => {
    expect(idleWorkSettings({})).toEqual({ enabled: false, idleAfterMs: 300_000, pollMs: 15_000, slots: { scout: 2, architect: 1 } });
  });

  it('reads the settings, and ignores nonsense', () => {
    const on = idleWorkSettings({ PIPELINE_IDLE_WORK: '1', PIPELINE_IDLE_AFTER_MS: '600000', PIPELINE_IDLE_SCOUT_SLOTS: '1' } as any);
    expect(on).toMatchObject({ enabled: true, idleAfterMs: 600_000, slots: { scout: 1, architect: 1 } });
    expect(idleWorkSettings({ PIPELINE_IDLE_AFTER_MS: 'soon', PIPELINE_IDLE_SCOUT_SLOTS: '0', PIPELINE_IDLE_POLL_MS: '5' } as any)).toMatchObject({
      idleAfterMs: 300_000,
      pollMs: 15_000,
      slots: { scout: 2 },
    });
    expect(idleWorkSettings({ PIPELINE_IDLE_WORK: 'true' } as any).enabled).toBe(true);
    expect(idleWorkSettings({ PIPELINE_IDLE_WORK: '0' } as any).enabled).toBe(false);
  });
});
