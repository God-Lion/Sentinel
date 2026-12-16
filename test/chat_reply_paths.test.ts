import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';
import { NoteStore, useNoteStore } from '../src/core/assistant/notes.js';
import { resetSnapshotSources } from '../src/core/channels/system_snapshot.js';
import { SensoryResponder } from '../src/core/channels/sensory_responder.js';
import { resetChatMetrics } from '../src/core/channels/chat_metrics.js';
import * as slmDispatcher from '../src/core/channels/slm_dispatcher.js';

/**
 * The order in which a chat reply is worked out: commands and pleasantries first, then live data, then a model, then what can
 * be said without one. These pin each step, including how a model's own answer is treated and what happens when it fails.
 */
describe('how a chat reply is worked out', () => {
  let clock: number;
  let store: BoardStore;
  let board: BoardService;
  let responder: SensoryResponder;

  const make = (title: string, patch: Record<string, unknown> = {}) => {
    clock += 60_000;
    const task = board.create('serafort', { title, description: `${title} description`, assignee: { kind: 'team' }, status: 'todo' });
    if (Object.keys(patch).length) store.update(task.id, patch as any, clock);
    return task;
  };
  const modelSays = (content: string | undefined) =>
    vi.spyOn(slmDispatcher, 'dispatchPrompt').mockResolvedValue({ content, model: 'm', provider: 'lmstudio', routedToSecondary: false } as any);
  const reply = (text: string) => responder.generateReply({ channel: 'web', senderName: 'Alex', text });

  beforeEach(() => {
    vi.restoreAllMocks();
    clock = new Date(2026, 9, 6, 10, 0, 0).getTime();
    store = new BoardStore(':memory:');
    board = new BoardService({ store, launcher: {} as any, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    useBoardService(board);
    useLessonStore(new LessonStore(':memory:'));
    useNoteStore(new NoteStore(':memory:'));
    resetSnapshotSources();
    resetChatMetrics();
    responder = new SensoryResponder();
    // A model is configured, and the guard that keeps tests off it is lifted; each test says what the model answers
    vi.stubEnv('VITEST', '');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma-4-e2b-it-qat');
  });

  afterEach(() => {
    useBoardService(undefined);
    resetSnapshotSources();
    vi.unstubAllEnvs();
  });

  describe('before any context is read', () => {
    it('runs a slash command without a model', async () => {
      const dispatch = modelSays('never used');
      expect(await reply('/help')).toMatch(/\/status/);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('lists the team without a model, from the board when it names agents', async () => {
      const dispatch = modelSays('never used');
      const text = await reply('who is on your team?');
      expect(text).toMatch(/^Active team agents: .+\. I can call and coordinate with these specialists/);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('does not take "what did the team finish?" for a request for the roster: it is a question about work, answered from the board', async () => {
      make('Refactor login', { status: 'done', note: 'merged to main', finishedAt: clock });
      const dispatch = modelSays('never used');
      const text = await reply('what did the team finish?');
      expect(text).not.toMatch(/^Active team agents/);
      expect(text).toContain('Refactor login');
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  describe("how a model's answer is treated", () => {
    it('hands back what the model said when it is a plain answer', async () => {
      modelSays('  The queue is empty, so I would start with the backlog.  ');
      expect(await reply('what should we do first about the roadmap?')).toBe('The queue is empty, so I would start with the backlog.');
    });

    it('lists the team when the model asks for the board_list_agents tool by name', async () => {
      modelSays('I will call board_list_agents to see.');
      expect(await reply('what should we do first about the roadmap?')).toMatch(/^Active team agents: .+\.$/);
    });

    it('summarizes the task asked about when the model asks for board_get_task', async () => {
      const task = make('Refactor login', { status: 'done', note: 'merged to main', finishedAt: clock });
      modelSays('board_get_task');
      const text = await reply(`please look into ${task.id} for me`);
      expect(text).toContain('Refactor login');
    });

    it('escalates to the frontier model when the model says to, and returns what that answers', async () => {
      const escalate = vi.spyOn(responder as any, 'escalateToFrontier').mockResolvedValue('The frontier model answered.');
      modelSays('This needs more than I can do: [escalate]');
      expect(await reply('what should we do first about the roadmap?')).toBe('The frontier model answered.');
      expect(escalate).toHaveBeenCalledTimes(1);
    });

    it('escalates when it gives a canned acknowledgement to a question about a named task', async () => {
      const task = make('Deploy canary', { status: 'failed', note: 'health check timed out', finishedAt: clock });
      const escalate = vi.spyOn(responder as any, 'escalateToFrontier').mockResolvedValue('Escalated answer.');
      modelSays('Message received: "x". I am ready and awaiting your instructions.');
      expect(await reply(`please look into ${task.id} for me`)).toBe('Escalated answer.');
      expect(escalate).toHaveBeenCalledTimes(1);
    });

    it('prefers the live data to a canned acknowledgement when the question is about something the snapshot holds', async () => {
      make('Add rate limiting');
      modelSays('I am ready and awaiting your instructions.');
      const text = await reply('why is anything still queued?');
      expect(text).not.toMatch(/awaiting your instructions/);
      expect(text).toContain('Add rate limiting');
    });
  });

  describe('when no model answers', () => {
    it.each([
      ['it fails', () => vi.spyOn(slmDispatcher, 'dispatchPrompt').mockRejectedValue(new Error('connection refused'))],
      ['it answers nothing', () => modelSays(undefined)],
      ['it answers with blank text', () => modelSays('')],
    ])('says what it can without one when %s', async (_name, arrange) => {
      arrange();
      const text = await reply('what do you think about databases in general?');
      expect(text).toMatch(/^Message received: "what do you think about databases in general\?"\. I am currently ready and awaiting your instructions/);
    });

    it('does not ask a model that is switched off', async () => {
      vi.stubEnv('PRIMARY_SLM_MODEL', 'off');
      const dispatch = modelSays('never used');
      expect(await reply('what do you think about databases in general?')).toMatch(/^Message received:/);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('does not ask a model while under test unless the test lifts the guard', async () => {
      vi.stubEnv('VITEST', 'true');
      const dispatch = modelSays('never used');
      expect(await reply('what do you think about databases in general?')).toMatch(/^Message received:/);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('summarizes the task asked about from the board', async () => {
      vi.stubEnv('PRIMARY_SLM_MODEL', 'off');
      vi.stubEnv('GEMINI_API_KEY', '');
      vi.stubEnv('GOOGLE_API_KEY', '');
      vi.stubEnv('DEEPSEEK_API_KEY', '');
      const task = make('Refactor login', { status: 'done', note: 'merged to main', finishedAt: clock });
      expect(await reply(`summarize ${task.id}`)).toContain('Refactor login');
    });

    it('says so when the task asked about is not on the board', async () => {
      vi.stubEnv('PRIMARY_SLM_MODEL', 'off');
      expect(await reply('what happened with TASK-ZZZZZZZZ?')).toMatch(/looked up `TASK-ZZZZZZZZ` on the task board, but could not find a task/);
    });

    it('lists the most recent tasks when asked what was done', async () => {
      vi.stubEnv('PRIMARY_SLM_MODEL', 'off');
      make('Refactor login', { status: 'done', note: 'merged to main', finishedAt: clock });
      const text = await reply('what tasks have been done lately?');
      expect(text).toContain('Recent Tasks from the Board');
      expect(text).toContain('Refactor login');
    });

    it('confirms a stated preference was saved', async () => {
      vi.stubEnv('PRIMARY_SLM_MODEL', 'off');
      expect(await reply('I prefer short answers, remember that please')).toMatch(/recorded that preference|noted that preference/);
    });

    it('greets someone who greets it in a way no pleasantry rule catches', async () => {
      vi.stubEnv('PRIMARY_SLM_MODEL', 'off');
      expect(await reply('greetings')).toMatch(/personal assistant/);
    });
  });
});
