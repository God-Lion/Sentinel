import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';
import { NoteStore, useNoteStore } from '../src/core/assistant/notes.js';
import { buildSystemSnapshot, resetSnapshotSources, useSnapshotSources } from '../src/core/channels/system_snapshot.js';
import { ActivityWatcher } from '../src/core/channels/activity.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { DEFAULT_TIMEOUT_MS, LocalSlmClassifier, classifierFromEnv } from '../src/core/channels/intent_classifier.js';
import { classifyReflex } from '../src/core/channels/reflex.js';
import { SensoryResponder, recalledForQuestion } from '../src/core/channels/sensory_responder.js';
import { buildBaseSnapshot, buildFocus, focusBudget, primarySystem, primarySystemAsSent, turnMessage, CHAT_DIRECTIVE } from '../src/core/channels/chat_prompt.js';
import { ChatPrimer, lmStudioPrime, primingEnabled, type PrimeMessages } from '../src/core/channels/chat_primer.js';
import { getSlmScheduler, resetSlmScheduler } from '../src/core/models/slm_lanes.js';
import { TurnStatus, STAGE_TEXT } from '../src/core/channels/turn_status.js';
import { chatTierSummary, recordChatTier, resetChatMetrics, tierTargets } from '../src/core/channels/chat_metrics.js';
import * as slmDispatcher from '../src/core/channels/slm_dispatcher.js';
import { PresenceBus } from '../src/core/presence/bus.js';
import { SituationModel } from '../src/core/presence/situation.js';
import { route as metricsRoute } from '../src/core/server/routes/chat_metrics.js';

/**
 * Phase 2 of Seraph's presence: three speeds of answer. A reflex needs no model (the classifier no longer asks one whether a question
 * is a question), a conversation starts as soon as the model has read the new part of its prompt (the start of the prompt is the same
 * every time, and is read ahead of time), and work for the team is acknowledged at once. Every speed is timed.
 */

let clock: number;
let store: BoardStore;
let board: BoardService;

const make = (title: string, patch: Record<string, unknown> = {}) => {
  clock += 60_000;
  const task = board.create('serafort', { title, description: `${title} description`, assignee: { kind: 'team' }, status: 'todo' });
  if (Object.keys(patch).length) store.update(task.id, patch as any, clock);
  return task;
};

const savedToon = process.env.PIPELINE_TOON;

beforeEach(() => {
  delete process.env.PIPELINE_TOON;
  clock = new Date(2026, 9, 7, 14, 0, 0).getTime();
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('reflex classification', () => {
  it('decides lookups and plain questions about the system without a model', () => {
    for (const text of [
      'what failed today?',
      'which tasks are queued?',
      'what is waiting for approval',
      'what did I miss?',
      'any alerts?',
      'which tests failed?',
      'what tasks are open?',
      'why did the build fail?',
      'how does the router choose a profile?',
      'who is on the team?',
      'hey, what is running right now?',
    ]) {
      expect(classifyReflex(text), text).toEqual({ intent: 'chat', via: 'rules' });
    }
  });

  it('never decides a request for work, and leaves unclear messages to the classifier', () => {
    for (const text of [
      'fix the failing tests',
      'show me the failed tasks and retry them',
      'what failed? rerun it',
      'can you investigate the failure?',
      'please deploy the fix',
      'what is queued? And draft an email about it.',
      'delete all the failed tasks',
      'restart the build',
      'tell me a joke',
      'the build is red',
      'what do you make of the gateway design',
      `what is queued ${'x'.repeat(200)}`,
      '',
    ]) {
      expect(classifyReflex(text), text).toBeUndefined();
    }
  });

  it('LocalSlmClassifier answers them without calling the model', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"intent":"initiative","command":null}' } }] }), { status: 200 }));
    const classifier = new LocalSlmClassifier({ baseUrl: 'http://x/v1', model: 'm', fetch: fetch as any, log: () => undefined });
    await expect(classifier.classify('what failed today?')).resolves.toMatchObject({ intent: 'chat', via: 'rules' });
    await expect(classifier.classify('why did the deploy fail?')).resolves.toMatchObject({ intent: 'chat' });
    expect(fetch).not.toHaveBeenCalled();
    await expect(classifier.classify('Refactor the auth service to JWT')).resolves.toMatchObject({ intent: 'initiative' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('waits for the model for 4 s, not for as long as the chat model may take', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(4000);
    const timeoutOf = (env: Record<string, string>) => (classifierFromEnv({ PRIMARY_SLM_MODEL: 'gemma', ...env }) as any).timeoutMs;
    expect(timeoutOf({})).toBe(4000);
    // The chat model's patience is for a whole answer; it is not the classifier's
    expect(timeoutOf({ PRIMARY_SLM_TIMEOUT_MS: '30000' })).toBe(4000);
    expect(timeoutOf({ INTENT_CLASSIFIER_TIMEOUT_MS: '12000' })).toBe(12000);
    expect(classifierFromEnv({})).toBeUndefined();
  });
});

describe('a prompt that starts the same way every time', () => {
  const sources = () => {
    const bus = new PresenceBus();
    const activity = new ActivityWatcher(() => clock);
    const situation = new SituationModel({ bus, activity, now: () => clock }).start();
    useSnapshotSources({ situation });
    return { bus, activity, situation };
  };

  it('a stable snapshot does not change with the time, and names times instead of ages', () => {
    make('Deploy canary', { status: 'running', startedAt: new Date(clock).toISOString() });
    make('Fix login', { status: 'failed', note: 'tests failed', finishedAt: new Date(clock).toISOString() });
    const at = (offsetMs: number, stable: boolean) => buildSystemSnapshot({ text: '', budgetChars: 6000, stable, now: () => clock + offsetMs }).text;

    expect(at(0, true)).toBe(at(37 * 60_000, true));
    expect(at(0, true)).not.toMatch(/Now:|\d+m ago|\d+s ago|\dh ago/);
    expect(at(0, true)).toMatch(/at \d\d:\d\d/);
    // The default form is unchanged: a clock line and ages
    expect(at(0, false)).toMatch(/Now:/);
    expect(at(0, false)).not.toBe(at(37 * 60_000, false));
  });

  it('can leave sections out, whatever the question', () => {
    const { bus } = sources();
    bus.publish({ kind: 'task.settled', taskId: 't-1', title: 'T', app: 'a', outcome: 'failed', trigger: 'human', transient: false });
    const withRecent = buildSystemSnapshot({ text: 'what did I miss?', budgetChars: 6000, stable: true, now: () => clock });
    expect(withRecent.sections.map((s) => s.key)).toContain('recent');
    const without = buildSystemSnapshot({ text: 'what did I miss?', budgetChars: 6000, stable: true, exclude: ['recent'], now: () => clock });
    expect(without.sections.map((s) => s.key)).not.toContain('recent');
  });

  it('the system message is the same for every question and every minute, and changes only when the system does', () => {
    make('Deploy canary', { status: 'running', startedAt: new Date(clock).toISOString() });
    const { bus, activity } = sources();
    const persona = 'You are SERAPH.';
    const system = (offsetMs = 0) => primarySystem({ persona, base: buildBaseSnapshot({ now: () => clock + offsetMs }) });

    const first = system();
    // Time passes, the owner speaks and bus events about other things arrive: still the same start
    activity.touch('web');
    bus.publish({ kind: 'task.settled', taskId: 'x', title: 'Noise', app: 'a', outcome: 'failed', trigger: 'human', transient: false });
    expect(system(45 * 60_000)).toBe(first);

    // The system changes: a new task is running
    make('Migrate database', { status: 'running', startedAt: new Date(clock).toISOString() });
    expect(system()).not.toBe(first);
    // The model server is sent the directive in front of it, which is the same text
    expect(primarySystemAsSent(first)).toBe(`${CHAT_DIRECTIVE}\n${first}`);
  });

  it('what is specific to a question goes after the conversation, and leaves out what the base already said', () => {
    make('Deploy canary', { status: 'failed', note: `${'health check timed out '.repeat(8)}ROOTCAUSE-TAIL`, finishedAt: new Date(clock).toISOString() });
    // A base with little room (a big system) cannot carry the failure in full; the question that is about it brings it
    const base = buildBaseSnapshot({ budgetChars: 700, now: () => clock });
    expect(base.text).not.toContain('ROOTCAUSE-TAIL');
    const focus = buildFocus({ text: 'why did the deploy fail?', base, budgetChars: 8000, now: () => clock });
    expect(focus.topics).toContain('failures');
    expect(focus.text).toContain('ROOTCAUSE-TAIL');
    // Nothing the question is not about, and no clock line (that comes with the turn)
    expect(focus.text).not.toMatch(/## System overview/);

    // A question that names nothing adds nothing to the base
    expect(buildFocus({ text: 'tell me a story about a dragon', base, budgetChars: 8000, now: () => clock }).text).toBe('');
    // And one whose answer the base already holds in full (a small system fits everything) adds nothing either
    const roomy = buildBaseSnapshot({ now: () => clock });
    expect(roomy.text).toContain('ROOTCAUSE-TAIL');
    expect(buildFocus({ text: 'why did the deploy fail?', base: roomy, budgetChars: 8000, now: () => clock }).text).toBe('');

    const message = turnMessage({ question: 'why did the deploy fail?', focus: focus.text, now: new Date(clock), channel: 'web', senderName: 'Alex' });
    expect(message).toMatch(/^=== MORE DETAIL ABOUT YOUR QUESTION/);
    expect(message).toContain('You are talking with Alex over web');
    expect(message.endsWith('Question: why did the deploy fail?')).toBe(true);
  });

  it('the detail for a turn is capped, because it is read again every turn, and the most specific part goes first', () => {
    for (let i = 0; i < 6; i++) make(`Failing job ${i}`, { status: 'failed', note: `${'cause '.repeat(35)}END${i}`, finishedAt: new Date(clock).toISOString() });
    const base = buildBaseSnapshot({ budgetChars: 700, now: () => clock });
    const open = buildFocus({ text: 'why did the jobs fail?', base, budgetChars: 5000, memoryText: '### Recalled Memories (Mnemory)\n- [fact] recalled thing', now: () => clock });
    const capped = buildFocus({ text: 'why did the jobs fail?', base, budgetChars: 400, memoryText: '### Recalled Memories (Mnemory)\n- [fact] recalled thing', now: () => clock });
    expect(open.text.length).toBeGreaterThan(1200);
    expect(capped.text.length).toBeLessThanOrEqual(400);
    // The sections the question is about come before memory when there is no room for both
    expect(capped.text).toMatch(/^## Recent failures/);
    expect(capped.text).not.toContain('recalled thing');
    expect(open.text.indexOf('## Recent failures')).toBeLessThan(open.text.indexOf('## Recalled memory'));
    expect(focusBudget({})).toBe(1500);
    expect(focusBudget({ PIPELINE_CHAT_FOCUS_CHARS: '900' } as any)).toBe(900);
    expect(focusBudget({ PIPELINE_CHAT_FOCUS_CHARS: '5' } as any)).toBe(1500);
  });

  it('memory recalled for a question leaves out the preferences the snapshot already has, and what repeats', () => {
    const memory = [
      '### Owner Preferences & Persistent Directives (notes.db)',
      '- [Preference: I prefer concise summaries at 1791427353653]: I prefer concise summaries at 1791427353653',
      '### Recalled Memories (Mnemory)',
      '- [decision] Use JWT for service auth',
      '- [decision] Use JWT for service auth',
      `- [fact] ${'long '.repeat(300)}`,
    ].join('\n');
    const recalled = recalledForQuestion(memory, 300);
    expect(recalled).not.toContain('Owner Preferences');
    expect(recalled).not.toContain('concise summaries');
    expect(recalled.match(/Use JWT/g)).toHaveLength(1);
    expect(recalled.length).toBeLessThanOrEqual(301);
    expect(recalledForQuestion('')).toBe('');
  });

  it('news since the owner last spoke is detail for the turn, not part of the reused start', () => {
    const { bus, activity } = sources();
    activity.touch('web');
    clock += 10 * 60_000;
    bus.publish({ kind: 'task.settled', taskId: 't-9', title: 'Review PR', app: 'software-engineering', outcome: 'suspended', trigger: 'autopilot', transient: false });
    const base = buildBaseSnapshot({ now: () => clock });
    expect(base.text).not.toContain('t-9');
    const focus = buildFocus({ text: 'ok so where were we', base, budgetChars: 8000, now: () => clock });
    expect(focus.text).toContain('/approve t-9');
  });

  it('the model gets the stable system message first and the question last', async () => {
    make('Deploy canary', { status: 'failed', note: `${'health check timed out '.repeat(8)}ROOTCAUSE-TAIL`, finishedAt: new Date(clock).toISOString() });
    const dispatch = vi.spyOn(slmDispatcher, 'dispatchPrompt').mockResolvedValue({ content: 'It timed out.', model: 'm', provider: 'lmstudio', routedToSecondary: false });
    vi.stubEnv('VITEST', '');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma-4-e2b-it-qat');
    const responder = new SensoryResponder();
    const history = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'Hello!' },
    ];

    await responder.generateReply({ channel: 'web', senderName: 'Alex', text: 'why did the deploy fail?', history });
    await responder.generateReply({ channel: 'web', senderName: 'Alex', text: 'and what about the other one?', history });

    const [first, second] = dispatch.mock.calls.map((c) => c[0] as Array<{ role: string; content: string }>);
    expect(first[0].role).toBe('system');
    // The system message does not depend on the question
    expect(first[0].content).toBe(second[0].content);
    expect(first.slice(1, 3)).toEqual(history);
    expect(first[first.length - 1].content).toMatch(/Question: why did the deploy fail\?$/);
    // The system message already carries the failure in full, so the turn does not repeat it
    expect(first[0].content).toContain('ROOTCAUSE-TAIL');
    expect(first[first.length - 1].content).not.toContain('ROOTCAUSE-TAIL');
    expect(second[second.length - 1].content).toMatch(/Question: and what about the other one\?$/);
  });
});

describe('the primer', () => {
  type Fixture = { system: string; calls: PrimeMessages[]; aborted: number; busy: boolean; fail: boolean; hold?: () => void };
  const setup = (overrides: Partial<ConstructorParameters<typeof ChatPrimer>[0]> = {}) => {
    const state: Fixture = { system: 'system v1', calls: [], aborted: 0, busy: false, fail: false };
    const activity = new ActivityWatcher(() => clock);
    const primer = new ChatPrimer({
      activity,
      system: () => state.system,
      call: async (messages, signal) => {
        state.calls.push(messages);
        if (state.fail) throw new Error('LM Studio is down');
        if (state.hold) await new Promise<void>((resolve, reject) => ((state.hold = resolve), signal.addEventListener('abort', () => (state.aborted++, reject(new Error('aborted'))), { once: true })));
      },
      busy: () => state.busy,
      now: () => clock,
      quietMs: 4000,
      minIntervalMs: 60_000,
      activeWindowMs: 2 * 3_600_000,
      log: () => undefined,
      ...overrides,
    });
    return { state, activity, primer };
  };

  it('reads the system message once, and again only when the system changed', async () => {
    const { state, primer } = setup();
    clock += 10_000;
    expect(await primer.tick()).toBe('primed');
    expect(state.calls).toHaveLength(1);
    // What it sent is the directive and the system message, then a one-word turn
    expect(state.calls[0][0]).toEqual({ role: 'system', content: `${CHAT_DIRECTIVE}\nsystem v1` });
    expect(state.calls[0][1].role).toBe('user');

    clock += 120_000;
    expect(await primer.tick()).toBe('unchanged');
    state.system = 'system v2';
    expect(await primer.tick()).toBe('primed');
    expect(state.calls).toHaveLength(2);
    expect(primer.status()).toMatchObject({ primes: 2, inFlight: false });
  });

  it('keeps out of the way: busy model, a conversation under way, and the minimum interval', async () => {
    const { state, activity, primer } = setup();
    clock += 10_000;
    state.busy = true;
    expect(await primer.tick()).toBe('busy');
    state.busy = false;
    activity.touch('web');
    clock += 1000;
    expect(await primer.tick()).toBe('not-quiet');
    clock += 10_000;
    expect(await primer.tick()).toBe('primed');
    state.system = 'system v2';
    clock += 5000;
    expect(await primer.tick()).toBe('cooldown');
    clock += 60_000;
    expect(await primer.tick()).toBe('primed');
  });

  it('stops when the owner has been away for hours, and starts again when they come back', async () => {
    const { state, activity, primer } = setup();
    clock += 10_000;
    await primer.tick();
    state.system = 'system v2';
    clock += 3 * 3_600_000;
    expect(await primer.tick()).toBe('inactive');
    activity.touch('web');
    clock += 10_000;
    expect(await primer.tick()).toBe('primed');
  });

  it('is cancelled when someone speaks, and reads the system again when it is quiet', async () => {
    const { state, activity, primer } = setup();
    state.hold = () => undefined;
    primer.start();
    clock += 10_000;
    const running = primer.tick();
    await vi.waitFor(() => expect(primer.status().inFlight).toBe(true));
    activity.touch('web');
    expect(await running).toBe('cancelled');
    expect(state.aborted).toBe(1);
    expect(primer.status().primes).toBe(0);

    state.hold = undefined;
    clock += 70_000;
    expect(await primer.tick()).toBe('primed');
    await primer.stop();
  });

  it('waits longer after each failure, and says so', async () => {
    const { state, primer } = setup();
    state.fail = true;
    clock += 10_000;
    expect(await primer.tick()).toBe('failed');
    expect(primer.status().lastError).toMatch(/LM Studio is down/);
    clock += 61_000;
    expect(await primer.tick()).toBe('cooldown'); // 2 minutes after the first failure
    clock += 61_000;
    expect(await primer.tick()).toBe('failed');
    state.fail = false;
    clock += 5 * 60_000;
    expect(await primer.tick()).toBe('primed');
    expect(primer.status().lastError).toBeUndefined();
  });

  it('looks soon after something changes in the system', async () => {
    vi.useFakeTimers({ now: clock });
    const bus = new PresenceBus();
    const { state, primer } = setup({ bus, quietMs: 0 });
    primer.start();
    await vi.advanceTimersByTimeAsync(3100);
    expect(state.calls).toHaveLength(1);
    state.system = 'system v2';
    bus.publish({ kind: 'run.event', initiativeId: 'i', type: 'node', name: 'x', status: 'started', summary: '' }); // chatter: ignored
    await vi.advanceTimersByTimeAsync(6000);
    expect(state.calls).toHaveLength(1);
    clock += 120_000;
    vi.setSystemTime(clock);
    bus.publish({ kind: 'task.settled', taskId: 't', title: 'T', app: 'a', outcome: 'failed', trigger: 'human', transient: false });
    await vi.advanceTimersByTimeAsync(5100);
    expect(state.calls).toHaveLength(2);
    await primer.stop();
  });

  it('is on only with a local chat model, and never in the tests', () => {
    expect(primingEnabled({ PRIMARY_SLM_MODEL: 'gemma' })).toBe(true);
    expect(primingEnabled({ PRIMARY_SLM_MODEL: 'gemma', PIPELINE_CHAT_PRIME: '0' })).toBe(false);
    expect(primingEnabled({ PRIMARY_SLM_MODEL: 'off' })).toBe(false);
    expect(primingEnabled({})).toBe(false);
    expect(primingEnabled({ PRIMARY_SLM_MODEL: 'gemma', VITEST: 'true' })).toBe(false);
  });

  it('acquires a background lane slot in lmStudioPrime and backs off cleanly without failing when primary is held', async () => {
    resetSlmScheduler({ slots: { primary: 1 } });
    try {
      const held = await getSlmScheduler().acquire('primary', 'agent');
      expect(held.ok).toBe(true);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const activity = new ActivityWatcher(() => clock);
      const warnings: string[] = [];
      const primer = new ChatPrimer({
        activity,
        system: () => 'system v1',
        call: lmStudioPrime({ PRIMARY_SLM_BASE_URL: 'http://localhost:8000/v1', PRIMARY_SLM_MODEL: 'colibri' }),
        busy: () => false,
        now: () => clock,
        quietMs: 0,
        log: (level, m) => level === 'warn' && warnings.push(m),
      });
      clock += 10_000;
      expect(await primer.tick()).toBe('busy');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(warnings).toEqual([]);
      if (held.ok) held.lease.release();
    } finally {
      resetSlmScheduler();
    }
  });
});

describe('the status of a turn', () => {
  it('says nothing about a turn that is over quickly', () => {
    vi.useFakeTimers();
    const sink = vi.fn();
    const status = new TurnStatus(sink, 300);
    status.set('understanding');
    vi.advanceTimersByTime(200);
    status.set('checking');
    status.done();
    vi.advanceTimersByTime(1000);
    expect(sink).not.toHaveBeenCalled();
  });

  it('names the stage once the turn is slow, and each new stage as it is reached', () => {
    vi.useFakeTimers();
    const sink = vi.fn();
    const status = new TurnStatus(sink, 300);
    status.set('understanding');
    vi.advanceTimersByTime(250);
    status.set('checking'); // the first announcement is the latest stage
    vi.advanceTimersByTime(100);
    expect(sink.mock.calls).toEqual([[{ stage: 'checking', text: STAGE_TEXT.checking }]]);
    status.set('checking'); // the same stage again: nothing new to say
    status.set('thinking');
    expect(sink).toHaveBeenLastCalledWith({ stage: 'thinking', text: STAGE_TEXT.thinking });
    expect(sink).toHaveBeenCalledTimes(2);
    status.done();
    status.set('understanding');
    expect(sink).toHaveBeenCalledTimes(2);
  });

  it('is silent without a sink, and survives one that throws', () => {
    vi.useFakeTimers();
    const quiet = new TurnStatus(undefined, 0);
    expect(() => (quiet.set('thinking'), vi.advanceTimersByTime(10))).not.toThrow();
    const broken = new TurnStatus(() => {
      throw new Error('page left');
    }, 0);
    expect(() => (broken.set('thinking'), vi.advanceTimersByTime(10), broken.set('checking'))).not.toThrow();
  });

  it('reaches the web page while a slow turn is still being understood, and not for a quick one', async () => {
    const web = new WebAdapter({ timeoutMs: 5000 });
    let classifyFor = 0;
    const gateway = new ChannelGateway({
      adapters: [web],
      intentClassifier: {
        classify: async () => {
          await new Promise((resolve) => setTimeout(resolve, classifyFor));
          return { intent: 'chat' };
        },
      },
      log: () => undefined,
    });
    await gateway.start();

    const slow: Array<{ stage: string; text: string }> = [];
    classifyFor = 450;
    await web.dispatch('tell me about your favourite colour', 'u1', { onToken: () => undefined, onStatus: (s: any) => slow.push(s) });
    expect(slow[0]).toEqual({ stage: 'understanding', text: STAGE_TEXT.understanding });

    const quick: unknown[] = [];
    classifyFor = 0;
    await web.dispatch('thanks!', 'u1', { onToken: () => undefined, onStatus: (s: unknown) => quick.push(s) });
    expect(quick).toEqual([]);
    await gateway.stop();
  });
});

describe('the three speeds are timed', () => {
  it('counts a reply that needed no model as a reflex, from the moment the message arrived', async () => {
    make('Deploy canary', { status: 'failed', note: 'health check timed out', finishedAt: new Date(clock).toISOString() });
    const responder = new SensoryResponder();
    await responder.generateReply({ channel: 'web', text: 'thanks!' });
    await responder.generateReply({ channel: 'web', text: 'which tasks failed?', receivedAt: Date.now() - 120 });
    const reflex = chatTierSummary().find((t) => t.tier === 'reflex')!;
    expect(reflex.count).toBe(2);
    expect(reflex.p95Ms).toBeGreaterThanOrEqual(120);
    expect(chatTierSummary().find((t) => t.tier === 'conversation')!.count).toBe(0);
  });

  it('counts a model reply by when its first words arrived, and the stages the page was told about', async () => {
    const dispatch = vi.spyOn(slmDispatcher, 'dispatchPrompt').mockImplementation(async (_prompt, options) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      options?.onToken?.('It');
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { content: 'It timed out.', model: 'm', provider: 'lmstudio', routedToSecondary: false };
    });
    vi.stubEnv('VITEST', '');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma-4-e2b-it-qat');
    const stages: string[] = [];
    await new SensoryResponder().generateReply({ channel: 'web', text: 'why did the deploy fail?', onToken: () => undefined, onStatus: (s) => stages.push(s), receivedAt: Date.now() - 500 });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(stages).toEqual(['checking', 'thinking']);
    const conversation = chatTierSummary().find((t) => t.tier === 'conversation')!;
    expect(conversation.count).toBe(1);
    // Counted from the arrival of the message (500 ms ago), up to the first word (60 ms into the model), not to the end of the reply
    expect(conversation.p50Ms).toBeGreaterThanOrEqual(540);
    expect(conversation.p50Ms).toBeLessThan(700);
  });

  it('reports the share of turns within target, with targets from the environment', async () => {
    for (const ms of [50, 120, 250, 900]) recordChatTier('reflex', ms);
    recordChatTier('deliberation', 400);
    const summary = chatTierSummary({ PIPELINE_CHAT_TARGET_REFLEX_MS: '300' } as any);
    expect(summary.find((t) => t.tier === 'reflex')).toMatchObject({ count: 4, targetMs: 300, withinTarget: 0.75 });
    expect(summary.find((t) => t.tier === 'deliberation')).toMatchObject({ count: 1, targetMs: 2000, withinTarget: 1 });
    expect(summary.find((t) => t.tier === 'conversation')).toMatchObject({ count: 0, withinTarget: null });
    expect(tierTargets({})).toEqual({ reflex: 300, conversation: 8000, deliberation: 2000, voice: 3000 });
    expect(tierTargets({ PIPELINE_CHAT_TARGET_CONVERSATION_MS: '1500', PIPELINE_CHAT_TARGET_REFLEX_MS: 'nope' } as any)).toMatchObject({ reflex: 300, conversation: 1500 });
  });

  it('serves them next to the per-stage numbers', () => {
    recordChatTier('reflex', 40);
    const out: { body?: any } = {};
    metricsRoute.handler({ sendJson: (_res: unknown, _status: number, body: unknown) => (out.body = body), res: {} } as any);
    expect(out.body.tiers.map((t: any) => t.tier)).toEqual(['reflex', 'conversation', 'deliberation', 'voice']);
    expect(out.body.stages.some((s: any) => s.stage === 'tier:reflex')).toBe(true);
  });

  it('counts the time to acknowledge work for the team as deliberation', async () => {
    const web = new WebAdapter({ timeoutMs: 5000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      defaultApp: 'serafort',
      intentClassifier: { classify: async () => ({ intent: 'initiative' }) },
      log: () => undefined,
    });
    await gateway.start();
    await web.dispatch('Refactor the auth service to use JWT', 'u1', {});
    // Counted just after the owner is told, so a moment after the reply
    await vi.waitFor(() => expect(chatTierSummary().find((t) => t.tier === 'deliberation')!.count).toBe(1));
    await gateway.stop();
  });
});
