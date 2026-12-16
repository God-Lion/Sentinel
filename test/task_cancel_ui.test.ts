import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LlmAgent } from '@google/adk';
import { useTaskBoardStore } from '../src/ui/hooks/useTaskBoardStore.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { createInitiativeService } from './support/apps.js';
import { replyFor } from './support/replies.js';
import { startBoardServer, resetBoardView, type BoardServer } from './support/board_server.js';
import { setWorkspaceRoot, getRunScope } from '../src/core/index.js';

// Stopping a task from the board, through the real HTTP backend. Only the model is stubbed: it answers everyone except
// the DevOps agent, which it holds until the run's stop signal ends the turn (as a real model call does).
let backend: BoardServer;
let workspace: string;
let reached: () => void;
let arrived: Promise<void>;

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-stop-'));
  setWorkspaceRoot(workspace);
  const runAgent = async (agent: LlmAgent) => {
    if (agent.name !== 'DevOpsAgent') return replyFor(agent.name, `[${agent.name}] ok`);
    reached();
    const signal = getRunScope()?.signal;
    await new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new RunCancelledError()), { once: true }));
    return '';
  };
  backend = await startBoardServer(createInitiativeService({ runAgent: runAgent as any }));
});

afterAll(async () => {
  await backend.close();
  await fs.rm(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  setApiBase(backend.apiBase);
  arrived = new Promise<void>((r) => (reached = r));
  resetBoardView();
  useAgentPipelineStore.setState({ connectedProjectFolder: workspace });
});

const task = (id: string) => useTaskBoardStore.getState().tasks.find((t) => t.id === id)!;
/** Reads the board, so what the test sees is what the server has. */
const reread = () => useTaskBoardStore.getState().refresh(true);

describe('stopping a task from the board', () => {
  it('stops a running task and returns it to the backlog', async () => {
    const { addTask, runTask, cancelTask } = useTaskBoardStore.getState();
    const id = await addTask({ prompt: 'Long task' });

    const finished = runTask(id);
    await arrived;
    await reread();
    expect(task(id).status).toBe('running');

    await cancelTask(id);
    await finished;

    expect(task(id).status).toBe('backlog');
    expect(task(id).note).toMatch(/Stopped by you/);
    // a stop the operator asked for is not shown as a pipeline error
    expect(useAgentPipelineStore.getState().executionState).toBe('idle');
    expect(useAgentPipelineStore.getState().logs.some((l) => /was stopped/.test(l.message))).toBe(true);
    // and the server recorded it: nothing is left running there
    expect(backend.store.running()).toEqual([]);
  });

  it('can run the same task again after a stop', async () => {
    const { addTask, runTask, cancelTask } = useTaskBoardStore.getState();
    const id = await addTask({ prompt: 'Again' });
    const first = runTask(id);
    await arrived;
    await reread();
    await cancelTask(id);
    await first;
    expect(task(id).status).toBe('backlog');

    arrived = new Promise<void>((r) => (reached = r));
    const second = runTask(id);
    await arrived;
    await reread();
    expect(task(id).status).toBe('running');
    await cancelTask(id);
    await second;
    expect(task(id).status).toBe('backlog');
  });

  it('returns a stopped task that was assigned to To Do, not to the backlog', async () => {
    const { addTask, runTask, cancelTask } = useTaskBoardStore.getState();
    const id = await addTask({ prompt: 'Assigned', status: 'todo' });
    expect(task(id).status).toBe('todo');

    const finished = runTask(id);
    await arrived;
    await reread();
    await cancelTask(id);
    await finished;
    expect(task(id).status).toBe('todo');
  });

  it('releases a card the backend no longer holds a run for, instead of leaving it running forever', async () => {
    const { addTask, cancelTask } = useTaskBoardStore.getState();
    const id = await addTask({ prompt: 'Orphan' });
    // The server marks it running but holds no run for it (the process that ran it died)
    expect(backend.store.claim(id, 'dead-process', Date.now())).toBe(true);
    useTaskBoardStore.setState((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, status: 'running' as const } : t)) }));

    await cancelTask(id);

    expect(task(id).status).toBe('backlog');
    expect(task(id).note).toMatch(/no longer had this run/);
    expect(backend.store.running()).toEqual([]);
  });

  it('says so when the backend cannot be reached, and leaves the card as the server last had it', async () => {
    const { addTask, cancelTask } = useTaskBoardStore.getState();
    const id = await addTask({ prompt: 'Unreachable' });
    useTaskBoardStore.setState((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, status: 'running' as const } : t)) }));
    setApiBase('http://127.0.0.1:1/api');

    await cancelTask(id);

    // Nothing can be stopped from here, and the board is the server's to change: the screen says why
    expect(useTaskBoardStore.getState().error).toMatch(/not reachable/);
    expect(task(id).status).toBe('running');
    useTaskBoardStore.getState().clearError();
    expect(useTaskBoardStore.getState().error).toBeNull();
  });

  it('ignores a stop for a task that is not running', async () => {
    const { addTask, cancelTask } = useTaskBoardStore.getState();
    const id = await addTask({ prompt: 'Idle' });
    await cancelTask(id);
    expect(task(id).status).toBe('backlog');
    expect(task(id).note).toBeUndefined();
  });
});
