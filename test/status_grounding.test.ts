import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEntity } from '../src/core/entity/index.js';
import { handleSlashCommand } from '../src/core/channels/commands.js';
import { SensoryResponder } from '../src/core/channels/sensory_responder.js';
import { guardUnbackedExecutionClaim, statusContradictions } from '../src/core/channels/reply_pipeline.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { FakeLauncher } from './support/fake_launcher.js';

describe('status vitals & execution claim grounding', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useBoardService(undefined as any);
  });

  it('clears stale Executing active task stateReason when no task is running', async () => {
    const entity = getEntity();
    const store = new BoardStore(':memory:');
    const board = new BoardService({ store, launcher: {} as any });
    useBoardService(board);

    // Simulate a stale AWAKE stateReason left behind from an earlier finished task
    entity.transitionState(
      'AWAKE',
      'Executing active task "Complete Memory-Driven Ideation & History Synthesis Engine Core Implementation" (TASK-MXSI7IGIC36A)'
    );

    const vitals = entity.getVitals();
    expect(vitals.currentFocus).toBeUndefined();
    expect(vitals.stateReason).not.toContain('TASK-MXSI7IGIC36A');
    expect(vitals.stateReason).toContain('Idle / Vigilant');

    const status = await handleSlashCommand('status');
    expect(status).toContain('Current Focus*: Idle / Vigilant');
    expect(status).toContain('Active Run IDs*: None');
    expect(status).not.toContain('TASK-MXSI7IGIC36A');

    // SensoryResponder.handleCommand('status') delegates to the same grounded formatter
    const responder = new SensoryResponder();
    const responderStatus = await responder.handleCommand('status');
    expect(responderStatus).toBe(status);
  });

  it('flags unbacked execution claims in chat replies when no real task/run backs them', () => {
    const store = new BoardStore(':memory:');
    const board = new BoardService({ store, launcher: {} as any });

    const hallucinated =
      "I'll start by setting up a synchronization protocol. I'm initiating these steps now.";
    const guarded = guardUnbackedExecutionClaim(hallucinated, board);
    expect(guarded).toContain('No board task or workflow run was actually queued or started');
    expect(guarded).toContain('Active Runs: 0');

    const launched = "I've launched the history sweep for your workspace.";
    expect(guardUnbackedExecutionClaim(launched, board)).toContain('No board task or workflow run');
  });

  it('allows normal proposals and execution replies backed by a real board task ID', () => {
    const store = new BoardStore(':memory:');
    const board = new BoardService({ store, launcher: {} as any });
    const task = board.create('default', {
      title: 'Automate workspace config sync',
      description: 'Sync workspace config safely',
      origin: 'human',
      requestedBy: 'chat',
      status: 'todo',
    });

    const proposal =
      'I recommend we automate the synchronization of your workspace configurations. Tell me when you want to queue it.';
    expect(guardUnbackedExecutionClaim(proposal, board)).toBe(proposal);

    const ready = "I'm ready to get started. Let me know which part you want to tackle first.";
    expect(guardUnbackedExecutionClaim(ready, board)).toBe(ready);

    const backed = `I have queued the task (${task.id}) on the board.`;
    expect(guardUnbackedExecutionClaim(backed, board)).toBe(backed);
  });
});

describe('a reply cannot contradict the board receipt', () => {
  const setup = () => {
    const store = new BoardStore(':memory:');
    const launcher = new FakeLauncher();
    const board = new BoardService({ store, launcher, now: () => Date.parse('2026-12-20T10:00:00Z'), log: () => undefined });
    const task = board.create('godlion', { description: 'Add a health endpoint', assignee: { kind: 'team' } });
    return { board, launcher, task };
  };

  it('corrects "nothing is running" while a run is active, naming the run', () => {
    const { board, task } = setup();
    board.run(task.id);
    expect(board.get(task.id).status).toBe('running');

    const guarded = guardUnbackedExecutionClaim('Nothing was queued and nothing is running.', board);
    expect(guarded).toContain('1 run(s) are active right now');
    expect(guarded).toContain(task.id);
    expect(guarded).not.toContain('Active Runs: 0');
  });

  it('corrects a made-up Active Runs count', () => {
    const { board } = setup();
    expect(statusContradictions('Active Runs: 3', board)).toEqual(['Correction: the board shows 0 active run(s), not 3.']);
    expect(statusContradictions('Active Runs: 0', board)).toEqual([]);
  });

  it('corrects a task described as running when the board says it failed', async () => {
    const { board, launcher, task } = setup();
    board.run(task.id);
    launcher.finish(task.id, {
      report: { status: 'FAILED_EXECUTION', summary: 'npm test failed', mutatedFiles: ['src/health.ts'], qualityGateResult: { passed: false } } as any,
    });
    await board.settled();
    expect(board.get(task.id).status).toBe('failed');

    const guarded = guardUnbackedExecutionClaim(`The task ${task.id} is still running.`, board);
    expect(guarded).toContain(`\`${task.id}\` is failed, not running`);
  });

  it('corrects a running task described as finished', () => {
    const { board, task } = setup();
    board.run(task.id);
    const guarded = guardUnbackedExecutionClaim(`The task ${task.id} has finished.`, board);
    expect(guarded).toContain(`\`${task.id}\` is still running`);
  });

  it('corrects a task ID that is not on the board', () => {
    const { board } = setup();
    expect(statusContradictions('TASK-NOTREAL123 is running now.', board)).toEqual([
      'Correction: `TASK-NOTREAL123` is not on the board.',
    ]);
  });

  it('leaves a reply that agrees with the receipt alone', () => {
    const { board, task } = setup();
    board.run(task.id);
    const honest = `${task.id} is running; nothing else was queued.`;
    expect(guardUnbackedExecutionClaim(honest, board)).toBe(honest);
  });

  it('catches past-tense "Nothing was queued." when a run is active or a task is in to-do', () => {
    const { board, task } = setup();
    // Queued in todo
    const whileTodo = guardUnbackedExecutionClaim('Nothing was queued.', board);
    expect(whileTodo).toContain('1 task(s) are queued in to-do');

    // Actively running
    board.run(task.id);
    const whileRunning = guardUnbackedExecutionClaim('Nothing was queued.', board);
    expect(whileRunning).toContain('1 run(s) are active');
    expect(whileRunning).toContain(task.id);
  });

  it('catches a failed task falsely reported as completed or already done', async () => {
    const { board, launcher, task } = setup();
    board.run(task.id);
    launcher.finish(task.id, {
      report: { status: 'FAILED_EXECUTION', summary: 'rolled back', mutatedFiles: [], qualityGateResult: { passed: false } } as any,
    });
    await board.settled();
    expect(board.get(task.id).status).toBe('failed');

    const guarded = guardUnbackedExecutionClaim(`${task.id} is already done and passed.`, board);
    expect(guarded).toContain(`\`${task.id}\` is failed, not completed`);
  });
});
