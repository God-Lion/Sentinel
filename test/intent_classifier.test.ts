import { describe, it, expect, vi } from 'vitest';
import { getSlmScheduler, resetSlmScheduler } from '../src/core/models/slm_lanes.js';
import {
  ChannelGateway,
  LocalSlmClassifier,
  WebhookAdapter,
  classifierFromEnv,
  parseClassification,
  classifyPrefersSecondary,
  resolveIntent,
  type InboundMessage,
  type IntentClassification,
  type IntentClassifier,
} from '../src/core/channels/index.js';

const msg = (text: string): InboundMessage => ({
  channel: 'telegram',
  threadId: 'chat-1',
  userId: 'u-1',
  userName: 'alice',
  text,
  kind: 'text',
  raw: {},
  timestamp: 0,
});

const fixed = (result: IntentClassification | undefined) => {
  const classify = vi.fn(async (_text: string) => result);
  return { classifier: { classify } as IntentClassifier, classify };
};

const completion = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('Tier-1 intent classifier (local SLM)', () => {
  describe('parseClassification', () => {
    it('accepts plain, fenced and prose-wrapped JSON', () => {
      expect(parseClassification('{"intent":"chat","command":null}')).toEqual({ intent: 'chat' });
      expect(parseClassification('```json\n{"intent":"initiative","command":null}\n```')).toEqual({ intent: 'initiative' });
      expect(parseClassification('Sure! {"intent":"command","command":"Status"} hope that helps')).toEqual({
        intent: 'command',
        command: 'status',
      });
      expect(parseClassification('<think>User is asking for status</think>{"intent":"command","command":"status"}')).toEqual({
        intent: 'command',
        command: 'status',
      });
    });

    it('rejects malformed output, unknown intents and state-changing commands', () => {
      expect(parseClassification(undefined)).toBeUndefined();
      expect(parseClassification('no json here')).toBeUndefined();
      expect(parseClassification('{"intent": chat}')).toBeUndefined();
      expect(parseClassification('{"intent":"deploy"}')).toBeUndefined();
      expect(parseClassification('{"intent":"command","command":"approve"}')).toBeUndefined();
      expect(parseClassification('{"intent":"command","command":"run"}')).toBeUndefined();
      expect(parseClassification('{"intent":"command","command":null}')).toBeUndefined();
    });
  });

  describe('LocalSlmClassifier', () => {
    it('calls the OpenAI-compatible endpoint with a JSON schema and parses the reply', async () => {
      const fetch = vi.fn(async () => completion('{"intent":"command","command":"tasks"}'));
      const c = new LocalSlmClassifier({ baseUrl: 'http://localhost:1234/v1/', model: 'gemma-4-e2b-it-qat', fetch: fetch as any, log: () => {} });

      await expect(c.classify('give me the lay of the land')).resolves.toEqual({ intent: 'command', command: 'tasks' });
      const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('http://localhost:1234/v1/chat/completions');
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe('gemma-4-e2b-it-qat');
      expect(body.temperature).toBe(0);
      expect(body.reasoning_effort).toBe('none');
      expect(body.enable_thinking).toBe(false);
      expect(body.response_format.type).toBe('json_schema');
      expect(body.messages[1].content).toContain('give me the lay of the land');
    });

    it('retries once without response_format when the server rejects it, then stops sending it', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('response_format not supported', { status: 400 }))
        .mockResolvedValue(completion('{"intent":"chat"}'));
      const c = new LocalSlmClassifier({ baseUrl: 'http://x/v1', model: 'm', fetch: fetch as any, log: () => {} });

      await expect(c.classify('what do you make of the gateway design')).resolves.toEqual({ intent: 'chat' });
      await c.classify('and the second one, what about it');
      const bodies = fetch.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)));
      expect(bodies.map((b) => 'response_format' in b)).toEqual([true, false, false]);
    });

    it('returns undefined (regex fallback) on server errors, network errors and timeouts', async () => {
      const log = vi.fn();
      const down = new LocalSlmClassifier({ baseUrl: 'http://x/v1', model: 'm', log, fetch: (async () => new Response('', { status: 500 })) as any });
      await expect(down.classify('fix the login bug')).resolves.toBeUndefined();

      const refused = new LocalSlmClassifier({ baseUrl: 'http://x/v1', model: 'm', log, fetch: (async () => { throw new Error('ECONNREFUSED'); }) as any });
      await expect(refused.classify('fix the login bug')).resolves.toBeUndefined();

      const hanging = (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
      const slow = new LocalSlmClassifier({ baseUrl: 'http://x/v1', model: 'm', log, timeoutMs: 20, fetch: hanging as any });
      await expect(slow.classify('fix the login bug')).resolves.toBeUndefined();

      expect(log).toHaveBeenCalledTimes(3);
      expect(log.mock.calls.every(([level]) => level === 'warn')).toBe(true);
    });

    it('classifies empty text as noise without calling the server', async () => {
      const fetch = vi.fn();
      const c = new LocalSlmClassifier({ baseUrl: 'http://x/v1', model: 'm', fetch: fetch as any });
      await expect(c.classify('   ')).resolves.toEqual({ intent: 'ignore' });
      expect(fetch).not.toHaveBeenCalled();
    });

    it('sends a typed classify to the secondary first when one is configured, sparing the reply model its KV-cache', async () => {
      vi.stubEnv('SECONDARY_SLM_MODEL', 'fake-llama');
      vi.stubEnv('SECONDARY_SLM_BASE_URL', 'http://small.test/v1');
      try {
        const calls: string[] = [];
        const fetch = vi.fn(async (url: string) => {
          calls.push(String(url));
          return completion('{"intent":"chat","command":null}');
        });
        const c = new LocalSlmClassifier({ baseUrl: 'http://localhost:1234/v1', model: 'gemma-4-e2b-it-qat', fetch: fetch as any, log: () => {} });
        await expect(c.classify('what do you make of the gateway design')).resolves.toEqual({ intent: 'chat' });
        expect(calls[0]).toBe('http://small.test/v1/chat/completions');
        expect(calls.some((u) => u.startsWith('http://localhost:1234'))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('falls through to the primary when the configured secondary fails on a typed classify', async () => {
      vi.stubEnv('SECONDARY_SLM_MODEL', 'fake-llama');
      vi.stubEnv('SECONDARY_SLM_BASE_URL', 'http://small.test/v1');
      try {
        const calls: string[] = [];
        const fetch = vi.fn(async (url: string) => {
          calls.push(String(url));
          if (String(url).startsWith('http://small.test')) return new Response('nope', { status: 500 });
          return completion('{"intent":"chat","command":null}');
        });
        const c = new LocalSlmClassifier({ baseUrl: 'http://localhost:1234/v1', model: 'gemma-4-e2b-it-qat', fetch: fetch as any, log: () => {} });
        await expect(c.classify('what do you make of the gateway design')).resolves.toEqual({ intent: 'chat' });
        expect(calls[0]).toBe('http://small.test/v1/chat/completions');
        expect(calls.some((u) => u.startsWith('http://localhost:1234'))).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('releases the secondary scheduler lease after both successful and failing classifies', async () => {
      vi.stubEnv('SECONDARY_SLM_MODEL', 'fake-llama');
      vi.stubEnv('SECONDARY_SLM_BASE_URL', 'http://small.test/v1');
      resetSlmScheduler({ slots: { secondary: 2 } });
      try {
        let secCalls = 0;
        const fetch = vi.fn(async (url: string) => {
          if (String(url).startsWith('http://small.test')) {
            secCalls++;
            if (secCalls === 1) return completion('{"intent":"chat","command":null}');
            if (secCalls === 2) return new Response('err', { status: 500 });
            if (secCalls === 3) throw new DOMException('timed out', 'TimeoutError');
            return completion('{"intent":"chat","command":null}');
          }
          return new Response('primary-down', { status: 500 });
        });
        const c = new LocalSlmClassifier({ baseUrl: 'http://localhost:1234/v1', model: 'gemma-4-e2b-it-qat', fetch: fetch as any, log: () => {} });
        await expect(c.classify('first question about the schedule')).resolves.toEqual({ intent: 'chat' });
        await expect(c.classify('second question about the architecture')).resolves.toBeUndefined();
        await expect(c.classify('third question about deployment')).resolves.toBeUndefined();
        await expect(c.classify('fourth question about monitoring')).resolves.toEqual({ intent: 'chat' });
        expect(secCalls).toBe(4);
        expect(getSlmScheduler().snapshot().engines.secondary.inFlight).toHaveLength(0);
      } finally {
        vi.unstubAllEnvs();
        resetSlmScheduler();
      }
    });
  });

  describe('classifierFromEnv', () => {
    it('is off unless WORKER_SLM_MODEL is set', () => {
      expect(classifierFromEnv({})).toBeUndefined();
      expect(classifierFromEnv({ WORKER_SLM_MODEL: 'off' })).toBeUndefined();
      expect(classifierFromEnv({ WORKER_SLM_MODEL: 'gemma-4-e2b-it-qat' })).toBeInstanceOf(LocalSlmClassifier);
    });
  });

  describe('resolveIntent', () => {
    it('never sends slash commands to the model', async () => {
      const { classifier, classify } = fixed({ intent: 'chat' });
      const intent = await resolveIntent(msg('/approve init-1 ship it'), 'godlion', classifier);
      expect(classify).not.toHaveBeenCalled();
      expect(intent.action).toMatchObject({ kind: 'command', command: 'approve' });
    });

    it('maps chat, ignore and read-only commands', async () => {
      expect((await resolveIntent(msg('thanks so much, great work!'), 'g', fixed({ intent: 'chat' }).classifier)).action).toEqual({
        kind: 'reply',
        text: 'thanks so much, great work!',
      });
      expect((await resolveIntent(msg('asdkjh qwe zzz'), 'g', fixed({ intent: 'ignore' }).classifier)).action).toEqual({ kind: 'ignore' });
      expect((await resolveIntent(msg("what's running right now?"), 'g', fixed({ intent: 'command', command: 'status' }).classifier)).action).toEqual({
        kind: 'command',
        command: 'status',
        args: {},
      });
    });

    it('keeps the sender text verbatim for initiatives, including short ones the regex would treat as replies', async () => {
      const long = await resolveIntent(msg('Fix memory leak\nRelease stale buffers'), 'godlion', fixed({ intent: 'initiative' }).classifier);
      expect(long.action).toMatchObject({ kind: 'initiative', app: 'godlion', initiative: { title: 'Fix memory leak', description: 'Release stale buffers' } });

      const short = await resolveIntent(msg('fix CI'), 'godlion', fixed({ intent: 'initiative' }).classifier);
      expect(short.action).toMatchObject({ kind: 'initiative', initiative: { title: 'fix CI', requestedBy: 'telegram:alice' } });
    });

    it('falls back to the regex result when the classifier gives up or there is no text', async () => {
      const { classifier } = fixed(undefined);
      expect((await resolveIntent(msg('Refactor the auth service to JWT'), 'g', classifier)).action.kind).toBe('initiative');
      expect((await resolveIntent(msg('ok thanks'), 'g', classifier)).action.kind).toBe('reply');

      const spy = fixed({ intent: 'ignore' });
      expect((await resolveIntent(msg(''), 'g', spy.classifier)).action.kind).toBe('initiative');
      expect(spy.classify).not.toHaveBeenCalled();
    });
  });

  describe('ChannelGateway with a classifier', () => {
    const setup = (classifier: IntentClassifier) => {
      const board = {
        snapshot: vi.fn(() => ({ tasks: [{ id: 't-1', title: 'Audit', status: 'running' }] })),
        create: vi.fn((app: string, input: any) => ({ id: 't-9', app, ...input })),
        run: vi.fn(),
        decide: vi.fn(),
      };
      const adapter = new WebhookAdapter({ allowUnsigned: true });
      const gateway = new ChannelGateway({ adapters: [adapter], board: board as any, defaultApp: 'godlion', intentClassifier: classifier, log: () => {} });
      return { board, adapter, gateway };
    };
    const flush = () => new Promise((r) => setTimeout(r, 0));

    it('answers a plain-language status question without creating a task', async () => {
      const { board, adapter, gateway } = setup(fixed({ intent: 'command', command: 'status' }).classifier);
      await gateway.start();
      await adapter.handlePayload({ text: "hey, what's running right now?", threadId: 't' });
      await flush();
      expect(board.create).not.toHaveBeenCalled();
      expect(adapter.sentHistory[0].message.text).toContain('Status:');
    });

    it('does not turn small talk into a board task, and stays silent on noise', async () => {
      const chat = setup(fixed({ intent: 'chat' }).classifier);
      await chat.gateway.start();
      await chat.adapter.handlePayload({ text: 'thanks, that looks great!', threadId: 't' });
      await flush();
      expect(chat.board.create).not.toHaveBeenCalled();
      expect(chat.adapter.sentHistory[0].message.text).toContain('Message received');

      const noise = setup(fixed({ intent: 'ignore' }).classifier);
      await noise.gateway.start();
      await noise.adapter.handlePayload({ text: '🔥🔥🔥🔥🔥🔥🔥🔥🔥🔥', threadId: 't' });
      await flush();
      expect(noise.board.create).not.toHaveBeenCalled();
      expect(noise.adapter.sentHistory).toHaveLength(0);
    });

    it('queues the task through the regex path when the local model is down', async () => {
      const { board, adapter, gateway } = setup(fixed(undefined).classifier);
      await gateway.start();
      await adapter.handlePayload({ text: 'Refactor authentication service\nMigrate sessions to signed JWTs', user: 'eve', threadId: 't' });
      await flush();
      expect(board.create).toHaveBeenCalledWith('godlion', expect.objectContaining({ title: 'Refactor authentication service' }));
    });
  });

  describe('classifyPrefersSecondary', () => {
    it('honors CLASSIFY_SLM_PROVIDER overrides', () => {
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'colibri' })).toBe(false);
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'primary' })).toBe(false);
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'lmstudio' })).toBe(false);
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'secondary' })).toBe(true);
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'ollama' })).toBe(true);
    });

    it('falls back to checking whether SECONDARY_SLM_MODEL is active when auto or unset', () => {
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'auto', SECONDARY_SLM_MODEL: 'llama-3.2' })).toBe(true);
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'auto', SECONDARY_SLM_MODEL: 'none' })).toBe(false);
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'auto', SECONDARY_SLM_MODEL: 'off' })).toBe(false);
      expect(classifyPrefersSecondary({ CLASSIFY_SLM_PROVIDER: 'auto' })).toBe(false);
    });
  });
});
