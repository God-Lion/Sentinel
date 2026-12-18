import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import {
  ChannelGateway,
  WebAdapter,
  clearThreadTasks,
  parseExecutionRequest,
  taskFingerprint,
  type IntentClassifier,
} from '../src/core/channels/index.js';
import { FakeLauncher } from './support/fake_launcher.js';

describe('Smart Execution, Backlog Runner & Task Deduplication', () => {
  let boardStore: BoardStore;
  let chatStore: ChatStore;
  let launcher: FakeLauncher;
  let board: BoardService;

  beforeEach(() => {
    clearThreadTasks();
    boardStore = new BoardStore(':memory:');
    chatStore = new ChatStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store: boardStore, launcher, artifactsOf: async () => [], log: () => {} });
    useBoardService(board);
    useChatStore(chatStore);
  });

  afterEach(() => {
    clearThreadTasks();
    useChatStore(undefined);
    useBoardService(undefined);
    boardStore.close();
    chatStore.close();
  });

  it('parses execute-now, backlog, and explicit task ID requests deterministically', () => {
    expect(parseExecutionRequest('execute it')).toEqual({ kind: 'execute_latest' });
    expect(parseExecutionRequest('started, I mean executed')).toEqual({ kind: 'execute_latest' });
    expect(parseExecutionRequest('run that now')).toEqual({ kind: 'execute_latest' });
    expect(parseExecutionRequest("execute what's in the backlog")).toEqual({ kind: 'run_backlog', pickFirst: false });
    expect(parseExecutionRequest('run top backlog item')).toEqual({ kind: 'run_backlog', pickFirst: true });
    expect(parseExecutionRequest('run TASK-MXS12345')).toEqual({ kind: 'run_task', taskId: 'TASK-MXS12345' });
    expect(parseExecutionRequest('auto-pick')).toEqual({ kind: 'auto_pick' });
    expect(parseExecutionRequest('pick the best ideation proposal and execute it')).toEqual({ kind: 'auto_pick' });
    expect(parseExecutionRequest('pick the best one and keep working autonomously')).toEqual({ kind: 'auto_pick' });
    expect(parseExecutionRequest('how is the board doing?')).toBeUndefined();
    expect(taskFingerprint('Could you analyse your own codebase?')).toBe(taskFingerprint('Analyze codebase'));
  });

  it('launches the exact task created in the thread on "execute it" without creating a duplicate', async () => {
    const runSpy = vi.spyOn(board, 'run');
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'godlion',
      log: () => {},
    });
    await gateway.start();

    const createdReply = await web.dispatch('/task Analyse your own codebase', 'owner', { threadId: 't-exec-1' });
    expect(boardStore.list()).toHaveLength(1);
    const taskId = boardStore.list()[0].id;
    expect(createdReply.text).toContain(taskId);

    const execReply = await web.dispatch('started, I mean executed', 'owner', { threadId: 't-exec-1' });
    expect(runSpy).toHaveBeenCalledWith(taskId, 'human');
    expect(execReply.text).toContain(taskId);
    expect(execReply.text).toMatch(/Started/i);
    expect(boardStore.list()).toHaveLength(1);

    await gateway.stop();
  });

  it('picks up a single backlog task on "execute what is in the backlog" and lists multiple when >1', async () => {
    const runSpy = vi.spyOn(board, 'run');
    const backlogTask = board.create('godlion', {
      title: 'Inspect src/core/channels routing',
      description: 'Read-only inspection of routing',
      status: 'backlog',
    });

    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'godlion',
      log: () => {},
    });
    await gateway.start();

    const reply = await web.dispatch('execute what is in the backlog', 'owner', { threadId: 't-backlog-1' });
    expect(runSpy).toHaveBeenCalledWith(backlogTask.id, 'human');
    expect(reply.text).toContain(backlogTask.id);
    expect(reply.text).toMatch(/Started/i);

    // Add two new backlog tasks -> should list them with IDs instead of guessing
    const b1 = board.create('godlion', { title: 'Audit authz rules', description: 'Check authz', status: 'backlog' });
    const b2 = board.create('godlion', { title: 'Review voice latency', description: 'Check voice', status: 'backlog' });
    const listReply = await web.dispatch('run what is in the backlog', 'owner', { threadId: 't-backlog-2' });
    expect(listReply.text).toContain(b1.id);
    expect(listReply.text).toContain(b2.id);

    await gateway.stop();
  });

  it('dedupes repeated analysis requests instead of spawning duplicate board cards', async () => {
    const existing = board.create('godlion', {
      title: 'Could you analyse your own codebase?',
      description: 'Read-only codebase analysis',
      status: 'backlog',
    });

    const classifier: IntentClassifier = {
      classify: async () => ({ intent: 'initiative', domain: 'engineering' }),
    };
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'godlion',
      intentClassifier: classifier,
      log: () => {},
    });
    await gateway.start();

    // Ask to queue the same analysis again -> reuses existing task immediately instead of duplicating
    const reused = await web.dispatch('Please analyze your codebase', 'owner', { threadId: 't-dedupe-1' });
    expect(reused.text).toContain(existing.id);
    expect(reused.text).toMatch(/Reusing existing task/i);
    expect(boardStore.list()).toHaveLength(1);

    await gateway.stop();
  });

  it('parses natural-language, multi-clause, and voice-transcribed graphify/execution commands', () => {
    expect(parseExecutionRequest('run graphify on yourself')).toEqual({ kind: 'run_graphify' });
    expect(parseExecutionRequest('Please refresh the code graph')).toEqual({ kind: 'run_graphify' });
    expect(parseExecutionRequest('build graphify now')).toEqual({ kind: 'run_graphify' });
    expect(parseExecutionRequest('hey, um, can you run graphify on yourself and tell me what you find?')).toEqual({ kind: 'run_graphify' });
    expect(parseExecutionRequest('okay seraph, graphify your own codebase please')).toEqual({ kind: 'run_graphify' });
    expect(parseExecutionRequest('uh, go ahead and run TASK-MXS12345 now')).toEqual({ kind: 'run_task', taskId: 'TASK-MXS12345' });
    expect(parseExecutionRequest('hey, yeah, execute it now')).toEqual({ kind: 'execute_latest' });
    expect(parseExecutionRequest('alright, kick it off', { hasRecentTask: true })).toEqual({ kind: 'execute_latest' });
    expect(parseExecutionRequest('hey seraph, pick the best task from the backlog and run it')).toEqual({ kind: 'auto_pick' });
    expect(parseExecutionRequest('what is graphify?')).toBeUndefined();
    expect(parseExecutionRequest('did graphify finish?')).toBeUndefined();
    expect(parseExecutionRequest('should we run graphify?')).toBeUndefined();
  });

  it('creates and immediately starts a board task on explicit create-and-run chat/voice commands', async () => {
    const runSpy = vi.spyOn(board, 'run');
    const web = new WebAdapter({ timeoutMs: 15_000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher,
      defaultApp: 'godlion',
      log: () => {},
    });
    await gateway.start();

    const reply = await web.dispatch(
      'hey, um, create a board task to fix the typecheck error in src/foo.ts and run it now',
      'owner',
      { threadId: 't-create-run-1' }
    );
    expect(boardStore.list()).toHaveLength(1);
    const created = boardStore.list()[0];
    expect(created.title).toBe('fix the typecheck error in src/foo.ts');
    expect(runSpy).toHaveBeenCalledWith(created.id, 'human');
    expect(reply.text).toContain(created.id);
    expect(reply.text).toMatch(/Created and started/i);

    // Repeating the same create-and-run request reuses the open task instead of duplicating
    const dupReply = await web.dispatch(
      'make and start a task to fix the typecheck error in src/foo.ts',
      'owner',
      { threadId: 't-create-run-2' }
    );
    expect(boardStore.list()).toHaveLength(1);
    expect(dupReply.text).toContain(created.id);
    expect(dupReply.text).toMatch(/Reusing existing task/i);

    await gateway.stop();
  });
});
