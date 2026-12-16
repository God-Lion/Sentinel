import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchPrompt, resetSlmDispatcherForTesting } from '../src/core/channels/slm_dispatcher.js';
import { IdleWorkController } from '../src/core/runtime/idle_work.js';
import { DeepSeekLlm } from '../src/core/utils/deepseek_llm.js';
import {
  SlmPreemptedError,
  getSlmScheduler,
  isQueuedForModel,
  resetSlmScheduler,
  runInLane,
} from '../src/core/models/slm_lanes.js';

const json = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });

/** A fake model server: `1234` is LM Studio, `11434` is Ollama. A request to LM Studio stays open until released (or aborted). */
function servers() {
  const log: string[] = [];
  const open: Array<{ release: (text?: string) => void }> = [];
  const impl = async (url: any, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('11434')) {
      if (u.includes('/models')) return new Response(JSON.stringify({ data: [{ id: 'llama_3.2_1b_intruct_tool_calling_v2' }] }), { status: 200 });
      log.push('ollama');
      return json('small model');
    }
    if (u.includes('1234') && u.includes('/chat/completions')) {
      log.push('lmstudio');
      return await new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(signal!.reason ?? new Error('aborted'));
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        open.push({ release: (text = 'big model') => resolve(json(text)) });
      });
    }
    return new Response('Not found', { status: 404 });
  };
  return { log, open, impl };
}

const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], config: {} } as any;
const drain = async (gen: AsyncGenerator<any, void>) => {
  let last: any;
  for await (const r of gen) last = r;
  return last;
};
const settle = () => new Promise((r) => setTimeout(r, 5));

describe('lanes in front of the real call paths', () => {
  let fake: ReturnType<typeof servers>;

  beforeEach(() => {
    resetSlmDispatcherForTesting();
    fake = servers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(fake.impl as any);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetSlmScheduler();
  });

  it('a person\'s message goes to the small model at once while an agent turn holds the main one', async () => {
    const agent = drain(new DeepSeekLlm({ provider: 'local', model: 'm', baseUrl: 'http://localhost:1234/v1' }).generateContentAsync(request, false));
    await settle();
    expect(getSlmScheduler().snapshot().engines.primary.inFlight.map((h) => h.lane)).toEqual(['agent']);

    const reply = await dispatchPrompt('hello', { directResponse: true });
    expect(reply).toMatchObject({ provider: 'ollama', routedToSecondary: true, reason: 'primary_busy', content: 'small model' });

    fake.open[0].release();
    await agent;
  });

  it('background work is cut off for a person, who then gets the main model', async () => {
    const llm = new DeepSeekLlm({ provider: 'local', model: 'm', baseUrl: 'http://localhost:1234/v1' });
    const background = runInLane('background', () => drain(llm.generateContentAsync(request, false)));
    const caught = background.then(() => undefined, (e) => e);
    await settle();

    const chat = dispatchPrompt('hello', { directResponse: true });
    await settle();
    // the background call was aborted, and the chat now holds the slot
    expect(await caught).toBeInstanceOf(SlmPreemptedError);
    expect(getSlmScheduler().snapshot().engines.primary.inFlight.map((h) => h.lane)).toEqual(['decision']);
    fake.open[fake.open.length - 1].release('the big model answers');
    expect(await chat).toMatchObject({ provider: 'lmstudio', routedToSecondary: false, content: 'the big model answers' });
  });

  it('agent turns share the main model one call at a time, in order', async () => {
    const llm = new DeepSeekLlm({ provider: 'local', model: 'm', baseUrl: 'http://localhost:1234/v1' });
    const first = drain(llm.generateContentAsync(request, false));
    const second = drain(llm.generateContentAsync(request, false));
    await settle();
    expect(fake.open).toHaveLength(1); // the second has not reached the server
    expect(getSlmScheduler().snapshot().engines.primary.queued.agent).toBe(1);

    fake.open[0].release('one');
    await first;
    await settle();
    expect(fake.open).toHaveLength(2);
    fake.open[1].release('two');
    await second;
    expect(getSlmScheduler().snapshot().engines.primary.inFlight).toHaveLength(0);
  });

  it('a queued turn is marked as waiting, and a turn stopped while queued leaves the queue', async () => {
    const llm = new DeepSeekLlm({ provider: 'local', model: 'm', baseUrl: 'http://localhost:1234/v1' });
    const holder = drain(llm.generateContentAsync(request, false));
    await settle();

    const stop = new AbortController();
    const queued = drain(llm.generateContentAsync(request, false, stop.signal)).catch((e) => e);
    await settle();
    expect(isQueuedForModel(stop.signal)).toBe(true);
    stop.abort(new Error('stopped'));
    expect((await queued).message).toBe('stopped');
    expect(isQueuedForModel(stop.signal)).toBe(false);
    expect(getSlmScheduler().snapshot().engines.primary.queued.agent).toBe(0);

    fake.open[0].release();
    await holder;
  });

  it('the lease is released when the consumer stops reading', async () => {
    const llm = new DeepSeekLlm({ provider: 'local', model: 'm', baseUrl: 'http://localhost:1234/v1' });
    const gen = llm.generateContentAsync(request, false);
    const pending = gen.next();
    await settle();
    expect(getSlmScheduler().snapshot().engines.primary.inFlight).toHaveLength(1);
    fake.open[0].release();
    await pending;
    await gen.return();
    expect(getSlmScheduler().snapshot().engines.primary.inFlight).toHaveLength(0);
  });

  it('an address is served by the engine it belongs to: the scout (Ollama) does not queue behind LM Studio', async () => {
    const agent = drain(new DeepSeekLlm({ provider: 'local', model: 'm', baseUrl: 'http://localhost:1234/v1' }).generateContentAsync(request, false));
    await settle();
    const scout = await drain(new DeepSeekLlm({ provider: 'local', model: 'm', baseUrl: 'http://localhost:11434/v1' }).generateContentAsync(request, false));
    expect(scout.content.parts[0].text).toBe('small model');
    fake.open[0].release();
    await agent;
  });

  it('the legacy "latched busy flag" path still sends a message to the small model', async () => {
    const { setPrimarySlmBusy } = await import('../src/core/channels/slm_dispatcher.js');
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: any) => {
      const u = String(url);
      if (u.includes('1234') && u.includes('/models')) throw new Error('down');
      return fake.impl(url);
    }) as any);
    setPrimarySlmBusy(true);
    try {
      expect(await dispatchPrompt('hello', { directResponse: true })).toMatchObject({ provider: 'ollama', reason: 'primary_busy' });
    } finally {
      setPrimarySlmBusy(false);
    }
  });
});

describe('idle work and lanes', () => {
  afterEach(() => resetSlmScheduler());

  it('a background job cut off for a person is "interrupted", not "failed", and owed another try', async () => {
    const quiet = { idleForMs: () => 10 * 60_000, touch: () => undefined, onActivity: () => () => undefined } as any;
    const controller = new IdleWorkController({ activity: quiet, idleAfterMs: 1000, pollMs: 10_000, log: () => undefined });
    let lane: string | undefined;
    controller.register({
      id: 'job',
      engine: 'architect',
      cooldownMs: 60_000,
      async run() {
        lane = (await import('../src/core/models/slm_lanes.js')).currentLane();
        throw new SlmPreemptedError('primary', 'decision');
      },
    });
    await controller.tick();
    await controller.whenSettled();
    expect(lane).toBe('background');
    const status = controller.status().jobs[0];
    expect(status).toMatchObject({ interrupted: 1, failed: 0, state: 'idle' });
  });
});
