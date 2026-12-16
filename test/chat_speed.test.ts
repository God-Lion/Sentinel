import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';
import { NoteStore, useNoteStore } from '../src/core/assistant/notes.js';
import { resetSnapshotSources } from '../src/core/channels/system_snapshot.js';
import { ChannelGateway, LocalSlmClassifier, WebAdapter, classifyByRules } from '../src/core/channels/index.js';
import { SensoryResponder, sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { isStateLookup, pleasantryReply } from '../src/core/channels/data_first.js';
import { chatMetricsSummary, recordChatStage, resetChatMetrics } from '../src/core/channels/chat_metrics.js';
import * as slmDispatcher from '../src/core/channels/slm_dispatcher.js';
import { route as chatRoute } from '../src/core/server/routes/chat.js';
import { route as metricsRoute } from '../src/core/server/routes/chat_metrics.js';

/**
 * Chat speed: rules decide the easy intents without a model, state questions are answered from the stores without one,
 * the reply streams to the web UI, and every stage is timed.
 */

describe('classifyByRules (B2)', () => {
  it('decides noise and pleasantries without a model', () => {
    expect(classifyByRules('🔥🔥🔥')).toEqual({ intent: 'ignore', via: 'rules' });
    expect(classifyByRules('...')).toEqual({ intent: 'ignore', via: 'rules' });
    for (const text of ['hello', 'Hi there!', 'good morning', 'thanks', 'Thank you so much!', 'ok', 'got it', 'bye', 'cheers']) {
      expect(classifyByRules(text), text).toEqual({ intent: 'chat', via: 'rules' });
    }
  });

  it('maps plain requests to SEE a list onto the read-only command that shows it', () => {
    expect(classifyByRules('what is on the board?')).toMatchObject({ intent: 'command', command: 'board' });
    expect(classifyByRules('show me the board')).toMatchObject({ intent: 'command', command: 'board' });
    expect(classifyByRules('list my tasks')).toMatchObject({ intent: 'command', command: 'tasks' });
    expect(classifyByRules('what tasks do we have?')).toMatchObject({ intent: 'command', command: 'tasks' });
    expect(classifyByRules('what are the schedules')).toMatchObject({ intent: 'command', command: 'schedule' });
    expect(classifyByRules('help')).toMatchObject({ intent: 'command', command: 'help' });
  });

  it('never decides a work request, and leaves anything ambiguous to the model', () => {
    // A work verb next to a board word is still work: a wrong guess here would skip or start real work
    expect(classifyByRules('fix the board layout')).toBeUndefined();
    expect(classifyByRules('delete all tasks')).toBeUndefined();
    expect(classifyByRules('approve the board changes')).toBeUndefined();
    expect(classifyByRules('thanks, but the build is still red')).toBeUndefined();
    expect(classifyByRules('what do you make of the gateway design')).toBeUndefined();
    expect(classifyByRules('Refactor the auth service to JWT')).toBeUndefined();
  });

  it('LocalSlmClassifier skips the model for those cases and asks it for the rest', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"intent":"initiative","command":null}' } }] }), { status: 200 }));
    const c = new LocalSlmClassifier({ baseUrl: 'http://x/v1', model: 'm', fetch: fetch as any, log: () => {} });

    await expect(c.classify('thanks!')).resolves.toMatchObject({ intent: 'chat' });
    await expect(c.classify('show me the board')).resolves.toMatchObject({ intent: 'command', command: 'board' });
    expect(fetch).not.toHaveBeenCalled();

    await expect(c.classify('Refactor the auth service to JWT')).resolves.toMatchObject({ intent: 'initiative' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('isStateLookup and pleasantryReply (B1)', () => {
  it('treats a short lookup about named state as answerable from data', () => {
    expect(isStateLookup('which tasks are queued?', ['queue'])).toBe(true);
    expect(isStateLookup('any failures today?', ['failures'])).toBe(true);
    expect(isStateLookup('hey, what is running right now?', ['running'])).toBe(true);
    expect(isStateLookup('list the schedules', ['schedules'])).toBe(true);
  });

  it('sends open-ended, long, multi-part or topicless questions to the model', () => {
    expect(isStateLookup('why did the deploy fail?', ['failures'])).toBe(false);
    expect(isStateLookup('how should we fix the failing tests?', ['failures'])).toBe(false);
    expect(isStateLookup('can you summarize and plan the queue', ['queue'])).toBe(false);
    expect(isStateLookup('what is queued? And draft an email about it.', ['queue'])).toBe(false);
    expect(isStateLookup('what is the capital of France', [])).toBe(false);
    expect(isStateLookup(`what is queued ${'x'.repeat(200)}`, ['queue'])).toBe(false);
  });

  it('answers greetings, thanks and goodbyes at once, and only those', () => {
    expect(pleasantryReply('hello')).toMatch(/personal assistant/);
    expect(pleasantryReply('thanks!')).toMatch(/welcome/i);
    expect(pleasantryReply('bye')).toMatch(/goodbye/i);
    expect(pleasantryReply('hello, what is running?')).toBeUndefined();
    expect(pleasantryReply('thanks, but the build is still red')).toBeUndefined();
    expect(pleasantryReply('thanks, that looks great!')).toBeUndefined();
    expect(pleasantryReply('thanks, can you also check the queue?')).toBeUndefined();
    expect(pleasantryReply('hello '.repeat(20))).toBeUndefined();
  });
});

describe('chat metrics (A)', () => {
  beforeEach(() => resetChatMetrics());

  it('summarizes each stage by count, median, tail and max', () => {
    for (const ms of [10, 20, 30, 40, 50, 60, 70, 80, 90, 1000]) recordChatStage('reply:model', ms);
    recordChatStage('classify:rules', 1);
    const summary = chatMetricsSummary();
    expect(summary.map((s) => s.stage)).toEqual(['classify:rules', 'reply:model']);
    expect(summary[1]).toMatchObject({ count: 10, p50Ms: 50, p95Ms: 1000, maxMs: 1000 });
  });

  it('ignores impossible durations and keeps only the newest samples', () => {
    recordChatStage('x', -5);
    recordChatStage('x', Number.NaN);
    expect(chatMetricsSummary()).toEqual([]);
    for (let i = 0; i < 600; i++) recordChatStage('x', i);
    expect(chatMetricsSummary()[0]).toMatchObject({ count: 500, maxMs: 599 });
  });

  it('is served at GET /api/chat/metrics', () => {
    recordChatStage('snapshot', 5);
    let body: any;
    metricsRoute.handler({ res: {}, sendJson: (_res: unknown, _status: number, b: unknown) => (body = b) } as any);
    expect(body.stages[0]).toMatchObject({ stage: 'snapshot', count: 1 });
  });
});

describe('readChatCompletionStream (B3)', () => {
  const streamOf = (...chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
  const frame = (delta: Record<string, string>) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

  it('hands each piece of the answer to the listener, even when a frame is split across chunks', async () => {
    const pieces: string[] = [];
    const whole = frame({ content: 'Hel' }) + frame({ content: 'lo' }) + 'data: [DONE]\n\n';
    const result = await slmDispatcher.readChatCompletionStream(streamOf(whole.slice(0, 30), whole.slice(30)), (d) => pieces.push(d));
    expect(pieces).toEqual(['Hel', 'lo']);
    expect(result.content).toBe('Hello');
  });

  it('never sends reasoning tokens to the listener', async () => {
    const pieces: string[] = [];
    const result = await slmDispatcher.readChatCompletionStream(
      streamOf(frame({ reasoning_content: 'let me think' }), frame({ content: 'Done.' }), 'data: [DONE]\n\n'),
      (d) => pieces.push(d)
    );
    expect(pieces).toEqual(['Done.']);
    expect(result.reasoning).toBe('let me think');
  });

  it('returns what arrived when the stream is cut after the model started answering, and throws when nothing arrived', async () => {
    // Errors on the pull AFTER the chunks (erroring in `start` would discard what was queued)
    const cut = (...chunks: string[]) => {
      let next = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (next < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[next++]));
          else controller.error(new Error('connection reset'));
        },
      });
    };
    await expect(slmDispatcher.readChatCompletionStream(cut(frame({ content: 'Partial' })), () => {})).resolves.toMatchObject({ content: 'Partial' });
    await expect(slmDispatcher.readChatCompletionStream(cut(), () => {})).rejects.toThrow('connection reset');
  });

  it('survives a listener that throws', async () => {
    const result = await slmDispatcher.readChatCompletionStream(streamOf(frame({ content: 'ok' }), 'data: [DONE]\n\n'), () => {
      throw new Error('listener bug');
    });
    expect(result.content).toBe('ok');
  });
});

describe('data-first replies from the live stores (B1, with a golden question set)', () => {
  let clock: number;
  let store: BoardStore;
  let board: BoardService;
  const savedToon = process.env.PIPELINE_TOON;

  const make = (title: string, patch: Record<string, unknown> = {}) => {
    clock += 60_000;
    const task = board.create('serafort', { title, description: `${title} description`, assignee: { kind: 'team' }, status: 'todo' });
    if (Object.keys(patch).length) store.update(task.id, patch as any, clock);
    return task;
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.PIPELINE_TOON;
    clock = new Date(2026, 9, 6, 10, 0, 0).getTime();
    store = new BoardStore(':memory:');
    board = new BoardService({ store, launcher: {} as any, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    useBoardService(board);
    useLessonStore(new LessonStore(':memory:'));
    useNoteStore(new NoteStore(':memory:'));
    resetSnapshotSources();
    resetChatMetrics();
  });

  afterEach(() => {
    if (savedToon === undefined) delete process.env.PIPELINE_TOON;
    else process.env.PIPELINE_TOON = savedToon;
    useBoardService(undefined);
    resetSnapshotSources();
    vi.unstubAllEnvs();
  });

  it('answers each golden question from the data, instantly, with no model call', async () => {
    const running = make('Refactor login', { status: 'running', startedAt: clock });
    const queued = make('Add rate limiting');
    const failed = make('Deploy canary', { status: 'failed', note: 'health check timed out', finishedAt: clock });
    const responder = new SensoryResponder();
    const dispatch = vi.spyOn(slmDispatcher, 'dispatchPrompt');
    // Pretend a model is configured: the data-first answer must come BEFORE it is asked
    vi.stubEnv('VITEST', '');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma-4-e2b-it-qat');

    const golden: Array<[string, string[]]> = [
      ['which tasks are queued?', [queued.id, 'Add rate limiting']],
      ['any failures today?', [failed.id, 'Deploy canary', 'health check timed out']],
      ['what is running?', ['Refactor login']],
      ["what's running right now", [running.id]],
    ];
    for (const [question, expected] of golden) {
      const started = performance.now();
      const reply = await responder.generateReply({ channel: 'web', senderName: 'Alex', text: question });
      expect(performance.now() - started, question).toBeLessThan(1000);
      for (const fact of expected) expect(reply, `${question} -> ${fact}`).toContain(fact);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(chatMetricsSummary().find((s) => s.stage === 'reply:data')?.count).toBeGreaterThanOrEqual(1);
  });

  it('answers cross-profile questions from every profile, naming the profile of each task (Seraph knows the whole system)', async () => {
    const onGodlion = board.create('godlion', { title: 'Fix the login bug', description: 'details', assignee: { kind: 'team' }, status: 'todo' });
    store.update(onGodlion.id, { status: 'done', note: 'merged to main', finishedAt: clock } as any, clock);
    const onSerafort = board.create('serafort', { title: 'Assess the cloud move', description: 'details', assignee: { kind: 'team' }, status: 'todo' });
    store.update(onSerafort.id, { status: 'failed', note: 'no budget approved', finishedAt: clock } as any, clock);
    const queuedOnAssistant = board.create('assistant', { title: 'Plan my week', description: 'details', assignee: { kind: 'team' }, status: 'todo' });
    const dispatch = vi.spyOn(slmDispatcher, 'dispatchPrompt');
    vi.stubEnv('VITEST', '');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma-4-e2b-it-qat');
    const responder = new SensoryResponder();

    const finished = await responder.generateReply({ channel: 'web', text: 'what did the team finish?' });
    expect(finished).toContain(onGodlion.id);
    expect(finished).toContain('godlion');
    expect(finished).toContain('merged to main');

    const failures = await responder.generateReply({ channel: 'web', text: 'any failures?' });
    expect(failures).toContain(onSerafort.id);
    expect(failures).toContain('serafort');
    expect(failures).toContain('no budget approved');

    const queued = await responder.generateReply({ channel: 'web', text: 'which tasks are queued?' });
    expect(queued).toContain(queuedOnAssistant.id);
    expect(queued).toContain('assistant');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('still asks the model for what needs reasoning, and passes it the token listener', async () => {
    make('Deploy canary', { status: 'failed', note: 'health check timed out', finishedAt: clock });
    const responder = new SensoryResponder();
    const dispatch = vi.spyOn(slmDispatcher, 'dispatchPrompt').mockResolvedValue({
      content: 'The canary failed because its health check timed out.',
      model: 'gemma-4-e2b-it-qat',
      provider: 'lmstudio',
      routedToSecondary: false,
    });
    vi.stubEnv('VITEST', '');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma-4-e2b-it-qat');
    const onToken = vi.fn();

    const reply = await responder.generateReply({ channel: 'web', senderName: 'Alex', text: 'why did the deploy fail?', onToken });

    expect(reply).toContain('health check timed out');
    expect(dispatch).toHaveBeenCalledTimes(1);
    // The listener is wrapped to time the first word, and still receives every piece
    const passed = (dispatch.mock.calls[0][1] as any).onToken as (delta: string) => void;
    passed('The canary');
    passed(' failed');
    expect(onToken.mock.calls).toEqual([['The canary'], [' failed']]);
    expect(chatMetricsSummary().filter((s) => s.stage === 'ttft')).toMatchObject([{ count: 1 }]);
    expect(chatMetricsSummary().some((s) => s.stage === 'reply:model')).toBe(true);
  });

  it('greets and thanks without reading any store or calling any model', async () => {
    const dispatch = vi.spyOn(slmDispatcher, 'dispatchPrompt');
    const responder = new SensoryResponder();
    expect(await responder.generateReply({ channel: 'web', text: 'thanks!' })).toMatch(/welcome/i);
    expect(await responder.generateReply({ channel: 'web', text: 'good morning' })).toMatch(/personal assistant/);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('streaming through the web adapter and POST /api/chat (B3)', () => {
  let webAdapter: WebAdapter;
  let gateway: ChannelGateway;

  beforeEach(async () => {
    vi.restoreAllMocks();
    webAdapter = new WebAdapter({ timeoutMs: 5000 });
    gateway = new ChannelGateway({ adapters: [webAdapter], board: { snapshot: () => ({ tasks: [] }) } as any, defaultApp: 'default' });
    await gateway.start();
    vi.spyOn(sensoryResponder, 'generateReply').mockImplementation(async (ctx) => {
      ctx.onToken?.('Hel');
      ctx.onToken?.('lo');
      return 'Hello there';
    });
  });

  afterEach(async () => {
    await gateway.stop();
  });

  it('gives the listener the pieces as they are written and still resolves with the full reply', async () => {
    const pieces: string[] = [];
    const reply = await webAdapter.dispatch('tell me about the gateway design', 'alice', { onToken: (d: string) => pieces.push(d) });
    expect(pieces).toEqual(['Hel', 'lo']);
    expect(reply.text).toBe('Hello there');
  });

  it('passes no listener when the sender did not ask to stream', async () => {
    const reply = await webAdapter.dispatch('tell me about the gateway design', 'alice');
    expect(reply.text).toBe('Hello there');
    expect((sensoryResponder.generateReply as any).mock.calls[0][0].onToken).toBeUndefined();
  });

  it('streams token events then one done event over server-sent events', async () => {
    const writes: string[] = [];
    let head: { status: number; headers: Record<string, string> } | undefined;
    const res: any = {
      writeHead: (status: number, headers: Record<string, string>) => (head = { status, headers }),
      write: (chunk: string) => writes.push(chunk),
      end: vi.fn(),
      on: vi.fn(),
    };
    await chatRoute.handler({
      req: { method: 'POST', url: '/api/chat', headers: { accept: 'text/event-stream' } },
      res,
      services: { channels: gateway },
      readJson: vi.fn().mockResolvedValue({ message: 'tell me about the gateway design', stream: true }),
      sendJson: vi.fn(),
    } as any);

    expect(head?.status).toBe(200);
    expect(head?.headers['content-type']).toBe('text/event-stream');
    const events = writes.join('').split('\n\n').filter((f) => f.startsWith('event:'));
    expect(events.map((e) => e.split('\n')[0])).toEqual(['event: token', 'event: token', 'event: done']);
    expect(events[2]).toContain('"reply":"Hello there"');
    expect(res.end).toHaveBeenCalled();
  });

  it('keeps the plain JSON answer for a client that does not ask to stream', async () => {
    let body: any;
    await chatRoute.handler({
      req: { method: 'POST', url: '/api/chat', headers: {} },
      res: { writeHead: vi.fn() },
      services: { channels: gateway },
      readJson: vi.fn().mockResolvedValue({ message: 'tell me about the gateway design' }),
      sendJson: (_res: unknown, _status: number, b: unknown) => (body = b),
    } as any);
    expect(body.reply).toBe('Hello there');
  });
});
