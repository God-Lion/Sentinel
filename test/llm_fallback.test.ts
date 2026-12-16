import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

let mockError: string = '429 RESOURCE_EXHAUSTED: quota exceeded';
let mockStatus: number | undefined = undefined;
/** Providers whose model calls fail in the fake runner. */
let failing = new Set<string>(['gemini']);
/** Model calls per provider, in order. */
let calls: string[] = [];

/** The runner is replaced so each "model call" is scripted: it fails while the agent is on a provider in `failing`. */
vi.mock('@google/adk', async (orig) => {
  const actual: any = await orig();
  class FakeRunner {
    constructor(private opts: { agent: any }) {}
    sessionService = { createSession: async () => ({ id: 's1' }) };
    async *runAsync() {
      const { model, name } = this.opts.agent;
      const provider = typeof model === 'string' ? 'gemini' : model.provider;
      calls.push(provider);
      if (failing.has(provider)) {
        const err: any = new Error(mockError);
        if (mockStatus !== undefined) err.status = mockStatus;
        throw err;
      }
      yield { content: { parts: [{ text: `${name} answered on ${provider}` }] }, partial: false, turnComplete: true };
    }
  }
  return { ...actual, InMemoryRunner: FakeRunner, isFinalResponse: () => true };
});

import { runLlmAgent, LIMIT_ERROR } from '../src/core/server/agent_runner.js';
import { resolveFallback, resolveFallbackRing, modelForProvider, resolveProvider } from '../src/core/config/env.js';
import { DeepSeekLlm } from '../src/core/utils/deepseek_llm.js';
import { AnthropicLlm } from '../src/core/utils/anthropic_llm.js';

const agent = () => ({ name: 'Eng', model: 'gemini-flash-latest', tools: [] }) as any;

describe('provider fallback on a limit', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The developer's real .env is loaded at import: pin what the ring may see
    for (const k of ['LLM_FALLBACK', 'ANTHROPIC_API_KEY', 'LLM_PROVIDER_OVERRIDE', 'PIPELINE_RETRY_AFTER_MAX_MS']) delete process.env[k];
    process.env.LLM_PROVIDER = 'gemini';
    process.env.GEMINI_API_KEY = 'g-test';
    process.env.DEEPSEEK_API_KEY = 'sk-test';
    failing = new Set(['gemini']);
    calls = [];
    mockError = '429 RESOURCE_EXHAUSTED: quota exceeded';
    mockStatus = undefined;
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...saved };
  });

  it('recognises quota, rate-limit, balance, overload and call-cap errors only', () => {
    for (const m of [
      '429 Too Many',
      'RESOURCE_EXHAUSTED',
      'quota exceeded',
      'rate limit',
      'DeepSeek API 402: {"error":{"message":"Insufficient Balance"}}',
      'Anthropic API 400: Your credit balance is too low',
      'Anthropic API 529: {"type":"overloaded_error"}',
      'Max number of llm calls limit of 50 exceeded',
      '402 Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.',
    ]) {
      expect(LIMIT_ERROR.test(m), m).toBe(true);
    }
    expect(LIMIT_ERROR.test('TypeError: x is undefined')).toBe(false);
  });

  it('retries on the other provider, reports it, and restores the original model', async () => {
    const a = agent();
    const events: string[] = [];
    const run = runLlmAgent(a, 'go', { onFallback: (from, to) => events.push(`${from}->${to}`) });
    await vi.runAllTimersAsync();
    expect(await run).toBe('Eng answered on deepseek');
    expect(events).toEqual(['gemini->deepseek / deepseek-chat']);
    expect(a.model).toBe('gemini-flash-latest');
  });

  it('really runs DeepSeek when the configured provider is Gemini (a provider is not a role)', async () => {
    // The fallback once asked resolveModel('deepseek'), which resolved a *role* of that name back to LLM_PROVIDER=gemini
    process.env.LLM_PROVIDER = 'gemini';
    expect(resolveProvider('deepseek')).toBe('gemini');
    expect(modelForProvider('deepseek')).toBeInstanceOf(DeepSeekLlm);
    expect(modelForProvider('anthropic')).toBeInstanceOf(AnthropicLlm);
    expect(modelForProvider('gemini')).toBeTypeOf('string');

    const run = runLlmAgent(agent(), 'go');
    await vi.runAllTimersAsync();
    expect(await run).toBe('Eng answered on deepseek');
    expect(calls.filter((p) => p === 'deepseek')).toHaveLength(1);
  });

  it('moves to DeepSeek when Gemini has run out of prepaid credit (402)', async () => {
    mockError = '402 Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.';
    mockStatus = undefined;
    const events: string[] = [];
    const run = runLlmAgent(agent(), 'go', { onFallback: (from, to) => events.push(`${from}->${to}`) });
    await vi.runAllTimersAsync();
    expect(await run).toBe('Eng answered on deepseek');
    expect(events).toEqual(['gemini->deepseek / deepseek-chat']);
  });

  it('retries on DeepSeek when Gemini returns 404 Model Not Found', async () => {
    mockError = '404 This model models/gemini-2.5-flash is no longer available to new users';
    mockStatus = 404;
    const a = agent();
    const events: string[] = [];
    const run = runLlmAgent(a, 'go', { onFallback: (from, to) => events.push(`${from}->${to}`) });
    await vi.runAllTimersAsync();
    expect(await run).toBe('Eng answered on deepseek');
    expect(events).toEqual(['gemini->deepseek / deepseek-chat']);
    expect(a.model).toBe('gemini-flash-latest');
  });

  it('fails as before when no other provider has a key or fallback is off', async () => {
    for (const setup of [() => delete process.env.DEEPSEEK_API_KEY, () => (process.env.LLM_FALLBACK = 'off')]) {
      setup();
      const run = runLlmAgent(agent(), 'go');
      const assertion = expect(run).rejects.toThrow(/Eng failed: .*RESOURCE_EXHAUSTED/);
      await vi.runAllTimersAsync();
      await assertion;
      process.env.DEEPSEEK_API_KEY = 'sk-test';
      delete process.env.LLM_FALLBACK;
    }
  });

  it('resolves the other providers, in order, for each provider', () => {
    expect(resolveFallback('gemini')?.model).toBeInstanceOf(DeepSeekLlm);
    expect(resolveFallbackRing('gemini').map((f) => f.provider)).toEqual(['deepseek']);

    process.env.ANTHROPIC_API_KEY = 'a-test';
    expect(resolveFallbackRing('gemini').map((f) => f.provider)).toEqual(['deepseek', 'anthropic']);
    expect(resolveFallbackRing('deepseek').map((f) => f.provider)).toEqual(['gemini', 'anthropic']);
    expect(resolveFallbackRing('anthropic').map((f) => f.provider)).toEqual(['gemini', 'deepseek']);
    expect(resolveFallbackRing('local').map((f) => f.provider)).toEqual(['gemini', 'deepseek', 'anthropic']);
    expect(resolveFallbackRing('gemini')[1].model).toBeInstanceOf(AnthropicLlm);

    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.GEMINI_API_KEY;
    expect(resolveFallback('deepseek')?.provider).toBe('anthropic');
    delete process.env.ANTHROPIC_API_KEY;
    expect(resolveFallback('gemini')).toBeUndefined();
    expect(resolveFallbackRing('gemini')).toEqual([]);

    process.env.ANTHROPIC_API_KEY = 'a-test';
    process.env.LLM_FALLBACK = 'off';
    expect(resolveFallbackRing('gemini')).toEqual([]);
  });

  describe('the three-way ring', () => {
    beforeEach(() => {
      process.env.ANTHROPIC_API_KEY = 'a-test';
    });

    it('moves on to Claude when Gemini and DeepSeek are both limited', async () => {
      failing = new Set(['gemini', 'deepseek']);
      const events: string[] = [];
      const run = runLlmAgent(agent(), 'go', { onFallback: (from, to) => events.push(`${from}->${to}`) });
      await vi.runAllTimersAsync();
      expect(await run).toBe('Eng answered on anthropic');
      expect(events).toEqual(['gemini->deepseek / deepseek-chat', expect.stringMatching(/^deepseek->anthropic \/ claude-/)]);
    });

    it('does not run a provider twice, and fails with the last provider\'s error when all are limited', async () => {
      failing = new Set(['gemini', 'deepseek', 'anthropic']);
      mockError = '429 RESOURCE_EXHAUSTED: all quotas gone';
      const run = runLlmAgent(agent(), 'go');
      const assertion = expect(run).rejects.toThrow(/Eng failed: 429 RESOURCE_EXHAUSTED: all quotas gone/);
      await vi.runAllTimersAsync();
      await assertion;
      const per = (p: string) => calls.filter((c) => c === p).length;
      // each provider gets the runner's bounded retries once; none is revisited
      expect([per('gemini'), per('deepseek'), per('anthropic')]).toEqual([3, 3, 3]);
    });

    it('stops at a failure no other provider could fix', async () => {
      failing = new Set(['gemini', 'deepseek']);
      mockError = 'TypeError: tool schema is invalid';
      const run = runLlmAgent(agent(), 'go');
      const assertion = expect(run).rejects.toThrow(/Eng failed: TypeError/);
      await vi.runAllTimersAsync();
      await assertion;
      expect(calls).toEqual(['gemini']);
    });

    it('starts from Claude when Claude is the configured provider', async () => {
      failing = new Set(['anthropic']);
      const a = { name: 'Eng', model: modelForProvider('anthropic'), tools: [] } as any;
      const events: string[] = [];
      const run = runLlmAgent(a, 'go', { onFallback: (from, to) => events.push(`${from}->${to}`) });
      await vi.runAllTimersAsync();
      expect(await run).toBe('Eng answered on gemini');
      expect(events).toEqual([expect.stringMatching(/^anthropic->gemini/)]);
    });
  });

  describe('retry-after', () => {
    it('moves to the next provider at once instead of sitting out the limit window', async () => {
      mockError = '429 RESOURCE_EXHAUSTED: Please retry in 21.907486728s';
      const run = runLlmAgent(agent(), 'go');
      await vi.runAllTimersAsync();
      expect(await run).toBe('Eng answered on deepseek');
      expect(calls).toEqual(['gemini', 'deepseek']);
    });

    it('waits out a short window when no other provider can take the turn', async () => {
      process.env.LLM_FALLBACK = 'off';
      mockError = '429 RESOURCE_EXHAUSTED: Please retry in 2s';
      const waits: number[] = [];
      const realSetTimeout = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
        if (ms) waits.push(ms);
        return realSetTimeout(fn, 0);
      }) as any);
      const run = runLlmAgent(agent(), 'go');
      const assertion = expect(run).rejects.toThrow(/Eng failed/);
      await vi.runAllTimersAsync();
      await assertion;
      spy.mockRestore();
      // the provider asked for 2s: each retry waited that, plus a margin, instead of the 1s/2s default backoff
      expect(waits.filter((ms) => ms === 2250)).toHaveLength(2);
      expect(calls).toEqual(['gemini', 'gemini', 'gemini']);
    });

    it('gives up at once on a window longer than the cap', async () => {
      process.env.LLM_FALLBACK = 'off';
      mockError = '429 RESOURCE_EXHAUSTED: Please retry in 120s';
      const run = runLlmAgent(agent(), 'go');
      const assertion = expect(run).rejects.toThrow(/Eng failed/);
      await vi.runAllTimersAsync();
      await assertion;
      expect(calls).toEqual(['gemini']);
    });
  });

  describe('offline air-gap local mode', () => {
    it('forces agent turns to local and refuses any frontier failover', async () => {
      process.env.OFFLINE_LOCAL_ONLY = 'true';
      failing = new Set();
      // Even if agent was initialized with gemini model
      const a = { name: 'TriageAgent', model: 'gemini-2.5-flash', tools: [] } as any;
      const run = runLlmAgent(a, 'go');
      await vi.runAllTimersAsync();
      expect(await run).toBe('TriageAgent answered on local');
      expect(calls).toEqual(['local']);
    });

    it('fails locally without cascading to cloud if local model throws', async () => {
      process.env.OFFLINE_LOCAL_ONLY = 'true';
      failing = new Set(['local']);
      mockError = '500 local inference crashed';
      const a = { name: 'TriageAgent', model: 'gemini-2.5-flash', tools: [] } as any;
      const run = runLlmAgent(a, 'go');
      const assertion = expect(run).rejects.toThrow(/TriageAgent failed/);
      await vi.runAllTimersAsync();
      await assertion;
      expect(calls).not.toContain('gemini');
      expect(calls).not.toContain('deepseek');
      expect(calls).not.toContain('anthropic');
    });
  });
});
