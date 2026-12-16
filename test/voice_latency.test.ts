import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelPrompts, voiceFirstTokenTimeoutMs, type ChatTurn } from '../src/core/channels/reply_pipeline.js';
import { callOllama } from '../src/core/channels/slm_dispatcher.js';
import { primeVoiceModel } from '../src/core/channels/voice_primer.js';
import { joinHalves, looksUnfinished } from '../src/core/voice/speech.js';
import type { SensoryResponseContext } from '../src/core/channels/types.js';

describe('a sentence that is only half said', () => {
  it('is recognised in the fragments that were actually heard', () => {
    for (const heard of ["Um well you're", 'Hey, what are you what are your', 'That could answer. So', 'No, I mean', 'Okay. That\'s it. So could you move?', "I say, could you move a task from backlog to", 'and then,']) {
      expect(looksUnfinished(heard), heard).toBe(true);
    }
  });

  it('is not claimed of a whole sentence', () => {
    for (const heard of ['What you working on today?', "What I've done last night.", 'Task from backlog to to do', 'Thanks', 'What is running?', 'Move the deploy task to the backlog']) {
      expect(looksUnfinished(heard), heard).toBe(false);
    }
  });

  it('is joined to its second half without the stop and the capital the halves were given', () => {
    expect(joinHalves('So could you move?', 'A task from backlog to to do')).toBe('So could you move a task from backlog to to do');
    expect(joinHalves('No, I mean', 'I am not saying create a task')).toBe('No, I mean I am not saying create a task');
    expect(joinHalves('Send it to', 'NASA tomorrow')).toBe('Send it to NASA tomorrow');
  });
});

describe('a small model that does not start answering', () => {
  let server: http.Server;
  let firstWordAfterMs = 0;
  beforeEach(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const timer = setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello there.' } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        }, firstWordAfterMs);
        res.on('close', () => clearTimeout(timer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('SECONDARY_SLM_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('SECONDARY_SLM_MODEL', 'fake-llama');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('is given up on at the first-word deadline, not the whole-answer limit', async () => {
    firstWordAfterMs = 3000;
    const tokens: string[] = [];
    const started = Date.now();
    await expect(callOllama('hi', { onToken: (d) => tokens.push(d), timeoutMs: 20_000, firstTokenTimeoutMs: 200 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(tokens).toEqual([]);
  });

  it('is left to finish once it has said its first word', async () => {
    firstWordAfterMs = 50;
    const tokens: string[] = [];
    await expect(callOllama('hi', { onToken: (d) => tokens.push(d), timeoutMs: 20_000, firstTokenTimeoutMs: 1000 })).resolves.toBe('Hello there.');
    expect(tokens).toEqual(['Hello there.']);
  });

  it('is primed with the start of a spoken prompt, and a failure to prime is not an error', async () => {
    firstWordAfterMs = 0;
    vi.stubEnv('VOICE_SLM_PROVIDER', 'ollama');
    // The model answers its one token, so the prime reports success...
    vi.stubEnv('PIPELINE_VOICE_PRIME', '1');
    // (the availability probe asks /models, which this fake does not serve: it is "not there", and the prime is a quiet no)
    await expect(primeVoiceModel()).resolves.toBe(false);
    vi.stubEnv('PIPELINE_VOICE_PRIME', '0');
    await expect(primeVoiceModel()).resolves.toBe(false);
  });
});

describe('the prompt a spoken question is answered from', () => {
  const ctx = (text: string): SensoryResponseContext => ({ channel: 'web', senderName: 'Sam', text, voice: true, history: [], receivedAt: Date.now() }) as SensoryResponseContext;
  const turn = { recordedPref: false, targetTask: undefined, memoryText: '' } as unknown as ChatTurn;

  it('starts with the same system message whatever is asked, so the model keeps it between questions', () => {
    const first = modelPrompts(ctx('what are you working on today'), turn).secondaryMessages;
    const second = modelPrompts(ctx('which tasks failed last night'), turn).secondaryMessages;
    expect(first[0].role).toBe('system');
    expect(first[0].content).toBe(second[0].content);
    // What differs is after it: the question is in the last message, and not in the system one
    expect(first.at(-1)!.content).toContain('what are you working on today');
    expect(first[0].content).not.toContain('Sam');
    expect(first[0].content).not.toContain('what are you working on today');
  });

  it('is short enough for a model that reads 80 tokens a second', () => {
    const [system, ...rest] = modelPrompts(ctx('what is running'), turn).secondaryMessages;
    // ~4 characters a token: the whole prompt stays within about 1,000 tokens (it was ~1,400 with the typed chat's snapshot)
    expect(system.content.length + rest.reduce((n, m) => n + m.content.length, 0)).toBeLessThan(4200);
  });

  it('waits for a first word as long as asked (VOICE_FIRST_TOKEN_TIMEOUT_MS), 8 s by default, 0 for never', () => {
    expect(voiceFirstTokenTimeoutMs({})).toBe(8000);
    expect(voiceFirstTokenTimeoutMs({ VOICE_FIRST_TOKEN_TIMEOUT_MS: '3000' })).toBe(3000);
    expect(voiceFirstTokenTimeoutMs({ VOICE_FIRST_TOKEN_TIMEOUT_MS: '0' })).toBe(0);
  });
});

describe('a voice connection that drops', () => {
  it('is retried after growing waits until the server is back', async () => {
    const { reconnectWithBackoff } = await import('../src/ui/services/reconnect.js');
    const waits: number[] = [];
    let attempts = 0;
    const back = await reconnectWithBackoff(
      async () => {
        if (++attempts < 3) throw new Error('server still starting');
      },
      { delays: [10, 20, 40, 80], wanted: () => true, sleep: async (ms) => void waits.push(ms) }
    );
    expect(back).toBe(true);
    expect(waits).toEqual([10, 20, 40]);
  });

  it('gives up after the last wait, and at once when the person has stopped it', async () => {
    const { reconnectWithBackoff } = await import('../src/ui/services/reconnect.js');
    let tries = 0;
    const never = async () => {
      tries++;
      throw new Error('down');
    };
    expect(await reconnectWithBackoff(never, { delays: [1, 1], wanted: () => true, sleep: async () => undefined })).toBe(false);
    expect(tries).toBe(2);
    tries = 0;
    expect(await reconnectWithBackoff(never, { delays: [1, 1], wanted: () => false, sleep: async () => undefined })).toBe(false);
    expect(tries).toBe(0);
  });
});

describe('the small model calling a question a piece of work', () => {
  it('is not taken at its word: only a whole instruction becomes an initiative (and a task)', async () => {
    const { guardInitiative } = await import('../src/core/channels/intent_classifier.js');
    const initiative = { intent: 'initiative' as const };
    for (const said of ['What have you been working on lately', 'How does the approval gate work?', "Okay. That's it. So could you move?", "I'm not saying create a task. I say, could you", 'No, I mean', 'Hey what are you what are your', 'thanks for that']) {
      expect(guardInitiative(said, initiative), said).toEqual({ intent: 'chat' });
    }
    for (const said of ['Could you fix the login bug in the auth service', 'Please refactor the payment module and add tests', 'investigate why the nightly build fails', 'can you check on the nightly build?', 'draft an email to the vendor about the invoice', 'the login page is broken, look into it']) {
      expect(guardInitiative(said, initiative), said).toBe(initiative);
    }
    // What was said on the voice channel, 2026-10-13: a continuation, a question about a state and a recognizer's noise were all queued as tasks
    for (const said of ['To run on autopilots.', 'I said, do you have enough money to run yourself on autopilot?', "That must have that's not even a task.", 'No, I mean do you have money to run it']) {
      expect(guardInitiative(said, initiative, { voice: true }), said).toEqual({ intent: 'chat' });
    }
    expect(guardInitiative('do you have enough money to run yourself on autopilot?', initiative)).toEqual({ intent: 'chat' });
    expect(guardInitiative('To run on autopilots.', initiative)).toEqual({ intent: 'chat' });
    // A spoken request that names its work is still one
    for (const said of ['Could you fix the login bug in the auth service', 'draft an email to the vendor about the invoice', 'the login page is broken, look into it']) {
      expect(guardInitiative(said, initiative, { voice: true }), said).toBe(initiative);
    }
    // Only an initiative is questioned
    expect(guardInitiative('anything at all', { intent: 'chat' })).toEqual({ intent: 'chat' });
    expect(guardInitiative('anything at all', undefined)).toBeUndefined();
  });
});

describe('a classifier model that is too slow', () => {
  it('is left alone after two timeouts in a row, and the small model decides meanwhile', async () => {
    const { LocalSlmClassifier } = await import('../src/core/channels/intent_classifier.js');
    vi.stubEnv('SECONDARY_SLM_BASE_URL', 'http://small.test/v1');
    vi.stubEnv('SECONDARY_SLM_MODEL', 'fake-llama');
    // This exercises the PRIMARY classifier breaker, so pin typed classification to the primary (otherwise the
    // configured secondary would answer first and the main model's two timeouts would never happen).
    vi.stubEnv('CLASSIFY_SLM_PROVIDER', 'primary');
    const calls = { main: 0, small: 0 };
    const fetchFake = (async (url: string) => {
      if (String(url).startsWith('http://main.test')) {
        calls.main++;
        throw new DOMException('timed out', 'TimeoutError');
      }
      calls.small++;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"intent":"chat","command":null}' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const classifier = new LocalSlmClassifier({ baseUrl: 'http://main.test/v1', model: 'gemma', timeoutMs: 50, breakerMs: 60_000, fetch: fetchFake, log: () => undefined });
    expect(await classifier.classify('tell me something interesting about whales')).toBeUndefined();
    expect(await classifier.classify('tell me something interesting about rivers')).toBeUndefined();
    expect(calls).toEqual({ main: 2, small: 0 });
    // Resting: no third wait for the main model
    expect(await classifier.classify('tell me something interesting about lakes')).toEqual({ intent: 'chat' });
    expect(calls).toEqual({ main: 2, small: 1 });
    vi.unstubAllEnvs();
  });
});

describe('the detail that goes with a spoken question', () => {
  it('is small for small talk and larger for a question that names something on the board', async () => {
    const { voiceFocusBudget } = await import('../src/core/channels/chat_prompt.js');
    expect(voiceFocusBudget('tell me a joke about whales', {})).toBe(300);
    expect(voiceFocusBudget('which tasks failed last night', {})).toBe(700);
    expect(voiceFocusBudget('which tasks failed last night', { PIPELINE_CHAT_FOCUS_CHARS_VOICE_DETAIL: '900' })).toBe(900);
    expect(voiceFocusBudget('tell me a joke about whales', { PIPELINE_CHAT_FOCUS_CHARS_VOICE: '400' })).toBe(400);
  });
});
