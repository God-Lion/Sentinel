import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** What the next scripted model call does. It gets the abort signal the runner would stop it with, and the run config. */
let script: (signal: AbortSignal) => AsyncGenerator<any>;
let seenRunConfig: any;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

vi.mock('@google/adk', async (orig) => {
  const actual: any = await orig();
  class FakeRunner {
    constructor(private opts: { agent: any }) {}
    sessionService = { createSession: async () => ({ id: 's1' }) };
    async *runAsync(args: { abortSignal: AbortSignal; runConfig: any }) {
      seenRunConfig = args.runConfig;
      yield* script(args.abortSignal);
    }
  }
  return { ...actual, InMemoryRunner: FakeRunner, isFinalResponse: (e: any) => !e.partial };
});

import { runLlmAgent, localStreamBudgets } from '../src/core/server/agent_runner.js';
import { DeepSeekLlm } from '../src/core/utils/deepseek_llm.js';

const partial = (text = 'tok') => ({ content: { parts: [{ text }] }, partial: true });
const final = (text: string) => ({ content: { parts: [{ text }] }, partial: false });

const localAgent = () => ({ name: 'Triage', model: new DeepSeekLlm({ provider: 'local', model: 'gemma' }), tools: [] }) as any;
const frontierAgent = () => ({ name: 'Architect', model: 'gemini-flash-latest', tools: [] }) as any;

describe('local turns are judged by tokens, not by the clock', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    vi.useFakeTimers();
    for (const k of ['PRIMARY_SLM_TIMEOUT_MS', 'PRIMARY_SLM_STALL_MS', 'PRIMARY_SLM_FIRST_TOKEN_MS', 'PRIMARY_SLM_MAX_TURN_MS', 'LLM_PROVIDER_OVERRIDE']) delete process.env[k];
    process.env.LLM_FALLBACK = 'off'; // the failure itself is under test, not where it goes next
    seenRunConfig = undefined;
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...saved };
  });

  it('has defaults that give a slow model room: 60 s to start, 30 s between tokens, 15 min at most', () => {
    expect(localStreamBudgets({})).toEqual({ firstTokenMs: 60_000, stallMs: 30_000, maxTurnMs: 900_000 });
    expect(localStreamBudgets({ PRIMARY_SLM_STALL_MS: '90000' } as any).firstTokenMs).toBe(90_000); // the start is never stricter than the stall
    expect(localStreamBudgets({ PRIMARY_SLM_STALL_MS: 'soon', PRIMARY_SLM_MAX_TURN_MS: '-1' } as any)).toEqual({ firstTokenMs: 60_000, stallMs: 30_000, maxTurnMs: 900_000 });
  });

  it('asks the model to stream, and lets a turn run for minutes while tokens keep coming (the old 20 s wall clock would have killed it)', async () => {
    script = async function* (signal) {
      for (let i = 0; i < 15; i++) {
        await sleep(20_000, signal); // 20 s between tokens: slow, but alive. 5 minutes in all
        yield partial(`t${i}`);
      }
      yield final('the whole answer');
    };
    const run = runLlmAgent(localAgent(), 'go');
    await vi.advanceTimersByTimeAsync(400_000);
    expect(await run).toBe('the whole answer');
    expect(seenRunConfig.streamingMode).toBe('sse');
  });

  it('answers with the final response, not with the partial tokens', async () => {
    script = async function* () {
      yield partial('par');
      yield partial('tial');
      yield final('complete');
    };
    const run = runLlmAgent(localAgent(), 'go');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await run).toBe('complete');
  });

  it('allows a long wait for the first token (a big prompt on a CPU)', async () => {
    script = async function* (signal) {
      await sleep(55_000, signal);
      yield partial();
      yield final('late but fine');
    };
    const run = runLlmAgent(localAgent(), 'go');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await run).toBe('late but fine');
  });

  it('stops a model that never produces a token, after the first-token budget', async () => {
    script = async function* (signal) {
      await sleep(10 * 60_000, signal);
    };
    const run = runLlmAgent(localAgent(), 'go');
    const assertion = expect(run).rejects.toThrow(/timed out: no progress for 60s/);
    await vi.advanceTimersByTimeAsync(70_000);
    await assertion;
  });

  it('stops a model that starts and then goes quiet, after the (shorter) stall budget', async () => {
    script = async function* (signal) {
      yield partial();
      await sleep(10 * 60_000, signal);
    };
    const run = runLlmAgent(localAgent(), 'go');
    const assertion = expect(run).rejects.toThrow(/timed out: no progress for 30s/);
    await vi.advanceTimersByTimeAsync(40_000);
    await assertion;
  });

  it('gives the next model call its own first-token allowance after a tool result', async () => {
    script = async function* (signal) {
      yield partial();
      yield { content: { parts: [{ functionCall: { name: 'read_file', args: {} } }] }, partial: false };
      yield { content: { parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] }, partial: false };
      await sleep(50_000, signal); // 50 s to the next call's first token: over the stall budget, inside the first-token one
      yield partial();
      yield final('after the tool');
    };
    const run = runLlmAgent(localAgent(), 'go');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await run).toBe('after the tool');
  });

  it('keeps a safety net: a model that never stops is cut off at the turn cap even while it streams', async () => {
    process.env.PRIMARY_SLM_MAX_TURN_MS = '100000';
    script = async function* (signal) {
      for (;;) {
        await sleep(10_000, signal);
        if (signal.aborted) return;
        yield partial();
      }
    };
    const run = runLlmAgent(localAgent(), 'go');
    const assertion = expect(run).rejects.toThrow(/timed out.*over the 100s ceiling/);
    await vi.advanceTimersByTimeAsync(120_000);
    await assertion;
  });

  it('honours the settings', async () => {
    process.env.PRIMARY_SLM_STALL_MS = '5000';
    process.env.PRIMARY_SLM_FIRST_TOKEN_MS = '5000';
    script = async function* (signal) {
      yield partial();
      await sleep(60_000, signal);
    };
    const run = runLlmAgent(localAgent(), 'go');
    const assertion = expect(run).rejects.toThrow(/no progress for 5s/);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  it('leaves frontier turns as they were: no streaming, the idle budget and the hard ceiling', async () => {
    script = async function* () {
      yield final('frontier answer');
    };
    const run = runLlmAgent(frontierAgent(), 'go');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await run).toBe('frontier answer');
    expect(seenRunConfig.streamingMode).toBeUndefined();
  });
});
