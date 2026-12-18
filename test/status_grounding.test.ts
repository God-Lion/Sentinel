import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEntity } from '../src/core/entity/index.js';
import { handleSlashCommand } from '../src/core/channels/commands.js';
import { SensoryResponder } from '../src/core/channels/sensory_responder.js';
import { guardUnbackedExecutionClaim } from '../src/core/channels/reply_pipeline.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';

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
