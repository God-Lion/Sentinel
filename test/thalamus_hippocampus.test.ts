import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { LessonStore, useLessonStore } from '../src/core/memory/lessons.js';
import { NoteStore, useNoteStore } from '../src/core/assistant/notes.js';
import { PREFERENCE_TAG } from '../src/core/assistant/notes.js';
import { mnemoryClient } from '../src/core/memory/mnemory/client.js';
import { HippocampusService } from '../src/core/memory/hippocampus.js';
import { SensoryResponder } from '../src/core/channels/sensory_responder.js';

vi.mock('../src/core/server/agent_runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/server/agent_runner.js')>()),
  runLlmAgent: vi.fn(),
}));
import { runLlmAgent } from '../src/core/server/agent_runner.js';

/**
 * The thalamic gateway (the chat answers from what the system knows, and escalates to the frontier model instead of
 * emitting a canned acknowledgement) and the hippocampal bus (one context slice over board, lessons, notes, Mnemory and
 * the code graph). Runs against a real in-memory board so the ordering contract of `snapshot()` is the real one.
 */

let clock: number;
let board: BoardService;
let workspace: string;

const makeTask = (title: string, extra: Record<string, unknown> = {}) => {
  clock += 1000;
  return board.create('serafort', { title, description: `${title} description`, ...extra });
};

const KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY'] as const;
let savedKeys: Record<string, string | undefined>;

beforeEach(() => {
  clock = new Date(2026, 9, 5, 10, 0, 0).getTime();
  board = new BoardService({
    store: new BoardStore(':memory:'),
    launcher: {} as any,
    now: () => clock,
    artifactsOf: async () => [],
    log: () => undefined,
  });
  useBoardService(board);
  useLessonStore(new LessonStore(':memory:'));
  useNoteStore(new NoteStore(':memory:'));
  workspace = mkdtempSync(join(tmpdir(), 'hippocampus-'));
  savedKeys = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  vi.mocked(runLlmAgent).mockReset();
});

afterEach(() => {
  useBoardService(undefined);
  rmSync(workspace, { recursive: true, force: true });
  for (const k of KEYS) {
    if (savedKeys[k] === undefined) delete process.env[k];
    else process.env[k] = savedKeys[k];
  }
  vi.restoreAllMocks();
});

describe('HippocampusService', () => {
  const hippocampus = new HippocampusService();

  it('reports the newest tasks as the recent ones, newest first', async () => {
    for (let i = 1; i <= 7; i++) makeTask(`Task number ${i}`);
    const ctx = await hippocampus.assembleContext({ workspace, limit: 5 });
    expect(ctx.recentTasks.map((t) => t.title)).toEqual([
      'Task number 7',
      'Task number 6',
      'Task number 5',
      'Task number 4',
      'Task number 3',
    ]);
  });

  it('resolves the target task by id, case-insensitively, and leaves it undefined for an unknown id', async () => {
    const task = makeTask('Audit the gateway');
    const found = await hippocampus.assembleContext({ workspace, taskId: task.id.toLowerCase() });
    expect(found.activeTask?.id).toBe(task.id);
    expect(found.summaryText).toContain(`[${task.id}]`);
    expect(found.summaryText).toContain('Audit the gateway');

    const missing = await hippocampus.assembleContext({ workspace, taskId: 'TASK-DOESNOTEXIST' });
    expect(missing.activeTask).toBeUndefined();
  });

  it('brings in lessons, owner preferences and Mnemory artifacts that match the question', async () => {
    useLessonStore(new LessonStore(':memory:'));
    const { getLessonStore } = await import('../src/core/memory/lessons.js');
    getLessonStore().record({
      workspace,
      outcome: 'failure',
      route: 'SECURITY_AUDIT',
      title: 'Gateway timeouts',
      text: 'The gateway audit timed out because the planner digest carried raw logs',
    });
    const { getNoteStore } = await import('../src/core/assistant/notes.js');
    getNoteStore().save({ title: 'Reply style', body: 'Keep gateway answers short', tags: [PREFERENCE_TAG] });
    await mnemoryClient.storeArtifact('art-hippo-1', 'Gateway audit report', 'The gateway audit found three issues', ['audit'], 'tester');

    const ctx = await hippocampus.assembleContext({ workspace, text: 'what did the gateway audit find' });
    expect(ctx.historicalLessons.map((l) => l.title)).toContain('Gateway timeouts');
    expect(ctx.ownerPreferences.map((n) => n.title)).toContain('Reply style');
    expect(ctx.semanticArtifacts.map((a) => a.artifactId)).toContain('art-hippo-1');
    expect(ctx.summaryText).toContain('Procedural Lessons Learned');
    expect(ctx.summaryText).toContain('Owner Preferences');
    expect(ctx.summaryText).toContain('Semantic Artifacts');
  });

  it('survives a lobe that throws and still returns the others', async () => {
    makeTask('Still visible');
    vi.spyOn(mnemoryClient, 'listArtifacts').mockRejectedValue(new Error('qdrant down'));
    vi.spyOn(mnemoryClient, 'recall').mockRejectedValue(new Error('qdrant down'));
    const ctx = await hippocampus.assembleContext({ workspace, text: 'anything at all' });
    expect(ctx.semanticArtifacts).toEqual([]);
    expect(ctx.recentTasks.map((t) => t.title)).toEqual(['Still visible']);
  });

  it('works with no board at all', async () => {
    useBoardService(undefined);
    const ctx = await hippocampus.assembleContext({ workspace, text: 'hello there' });
    expect(ctx.recentTasks).toEqual([]);
    expect(ctx.activeTask).toBeUndefined();
  });
});

describe('Thalamic gateway (SensoryResponder.generateReply)', () => {
  const responder = new SensoryResponder();
  const ask = (text: string) => responder.generateReply({ channel: 'web', senderName: 'Alex', text });

  it('answers a question about a task from the board instead of a canned acknowledgement', async () => {
    const task = makeTask('Audit the gateway');
    const reply = await ask(`summarize what ${task.id} has done`);
    expect(reply).toContain(task.id);
    expect(reply).toContain('Audit the gateway');
    expect(reply).not.toMatch(/awaiting your instructions/i);
    expect(runLlmAgent).not.toHaveBeenCalled();
  });

  it('escalates a task question to the frontier model with the task and its memory in the prompt', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const task = makeTask('Audit the gateway');
    vi.mocked(runLlmAgent).mockResolvedValue('  The audit found three issues.  ');

    const reply = await ask(`summarize what ${task.id} has done`);

    expect(reply).toBe('The audit found three issues.');
    expect(runLlmAgent).toHaveBeenCalledTimes(1);
    const prompt = String(vi.mocked(runLlmAgent).mock.calls[0][1]);
    expect(prompt).toContain(task.id);
    expect(prompt).toContain('Audit the gateway');
    expect(prompt).toContain('Associative Memory Context');
  });

  it('falls back to the deterministic task summary when the frontier model fails', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const task = makeTask('Audit the gateway');
    vi.mocked(runLlmAgent).mockRejectedValue(new Error('429 quota'));

    const reply = await ask(`summarize what ${task.id} has done`);

    expect(reply).toContain(task.id);
    expect(reply).toContain('Audit the gateway');
  });

  it('says so when the task id is not on the board', async () => {
    const reply = await ask('what happened in TASK-NOPE123?');
    expect(reply).toContain('TASK-NOPE123');
    expect(reply).toMatch(/could not find/i);
  });

  it('lists the newest tasks first when asked what was done recently', async () => {
    for (let i = 1; i <= 7; i++) makeTask(`Task number ${i}`);
    const reply = await ask('what tasks have been done recently?');
    const order = [7, 6, 5, 4, 3].map((n) => reply.indexOf(`Task number ${n}`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(reply).not.toContain('Task number 1');
    expect(reply).not.toContain('Task number 2');
  });
});
