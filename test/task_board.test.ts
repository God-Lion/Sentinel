import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { useTaskBoardStore, LEGACY_BOARD_KEY } from '../src/ui/hooks/useTaskBoardStore.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { BoardApi } from '../src/ui/services/boardApi.js';
import { createServer } from '../src/core/server/index.js';
import { serafort } from './support/apps.js';
import { startBoardServer, resetBoardView, type BoardServer } from './support/board_server.js';
import { setWorkspaceRoot } from '../src/core/index.js';

// The board is kept by the server, so these drive the real HTTP backend; only the LLM is stubbed so the suite stays offline.
let backend: BoardServer;
let workspace: string;
let hold: Promise<void> | undefined;
let release: () => void = () => undefined;

const board = () => useTaskBoardStore.getState();
const statusOf = (id: string) => board().tasks.find((t) => t.id === id)?.status;

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-board-'));
  setWorkspaceRoot(workspace);
  backend = await startBoardServer(
    serafort.createInitiativeService({
      runAgent: async (agent) => {
        if (hold) await hold;
        return `[${agent.name}] ok`;
      },
    })
  );
  useAgentPipelineStore.setState({ connectedProjectFolder: workspace });
  // The steps of the pipeline come from the workflow the backend describes
  useAgentPipelineStore.getState().setCatalog(serafort.catalog());
});

afterAll(async () => {
  await backend.close();
  await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
});

beforeEach(() => {
  setApiBase(backend.apiBase);
  // Each test starts from an empty board, on the server as well as in the page
  for (const task of backend.store.list()) backend.store.remove(task.id);
  backend.store.saveSettings({ autopilotEnabled: false, autoDerive: false });
  resetBoardView();
  hold = undefined;
});

describe('task board store', () => {
  it('adds tasks to the backlog with a title derived from the prompt, and keeps them on the server', async () => {
    const id = await board().addTask({ prompt: 'Add rate limiting\nand tests' });
    const task = board().tasks[0];
    expect(task.id).toBe(id);
    expect(task.title).toBe('Add rate limiting');
    expect(task.status).toBe('backlog');
    expect(task.origin).toBe('human');
    // It is on the server, not only in this page
    expect(backend.store.get(id)).toMatchObject({ title: 'Add rate limiting', workspaceRoot: workspace });
  });

  it('runs a standard task through to done', async () => {
    const id = await board().addTask({ prompt: 'Standard task' });
    await board().runTask(id);
    expect(statusOf(id)).toBe('done');
  });

  it('pauses high-impact tasks for approval, then completes on approve', async () => {
    const id = await board().addTask({ prompt: 'Risky task', highImpact: true });
    await board().runTask(id);
    expect(statusOf(id)).toBe('awaiting_approval');
    await board().decideTask(id, 'APPROVED', 'ok');
    expect(statusOf(id)).toBe('done');
  });

  it('sends an Autonomous Delegation task through the real backend with no checkpoint, and never alongside a sign-off request', async () => {
    const { addTask, runTask, updateTask } = board();
    const id = await addTask({ prompt: 'Delegated task', autonomous: true });
    expect(board().tasks[0].autonomous).toBe(true);
    await runTask(id);
    expect(statusOf(id)).toBe('done');

    // Asking for the gate afterwards cancels the delegation
    await updateTask(id, { highImpact: true });
    expect(board().tasks[0].autonomous).toBeUndefined();
    // and a task created with both is a sign-off task
    await addTask({ prompt: 'Both', highImpact: true, autonomous: true });
    expect(board().tasks[0].autonomous).toBeUndefined();
  });

  it('marks a rejected task failed and lets it be requeued', async () => {
    const id = await board().addTask({ prompt: 'Vetoed task', highImpact: true });
    await board().runTask(id);
    await board().decideTask(id, 'REJECTED', 'no');
    expect(statusOf(id)).toBe('failed');
    await board().requeueTask(id);
    expect(statusOf(id)).toBe('backlog');
  });

  it('moves a task between Backlog and To Do, and puts it on the team', async () => {
    const id = await board().addTask({ prompt: 'Queue me' });
    await board().moveTask(id, 'todo');
    expect(board().tasks.find((t) => t.id === id)).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    await board().moveTask(id, 'backlog');
    expect(statusOf(id)).toBe('backlog');

    const direct = await board().addTask({ prompt: 'Straight to To Do', status: 'todo' });
    expect(board().tasks.find((t) => t.id === direct)).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    // A To Do task can be run from there
    await board().runTask(direct);
    expect(statusOf(direct)).toBe('done');
  });

  it('runs a task assigned to one agent, and shows it in the pipeline view as that agent\'s step only', async () => {
    const id = await board().addTask({ prompt: 'Review the health endpoint', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
    expect(board().tasks.find((t) => t.id === id)).toMatchObject({ status: 'todo', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
    await board().runTask(id);
    expect(statusOf(id)).toBe('done');

    const { dagNodes, agentRuns } = useAgentPipelineStore.getState();
    // The agent's own lane ran; the team's other lanes are shown as not part of this run, never as done
    const reviewLane = dagNodes.find((n) => n.id === agentRuns.CodeReviewerAgent.dagId)!;
    expect(reviewLane.status).toBe('completed');
    const productLane = dagNodes.find((n) => n.stageIds?.includes('product_management'))!;
    expect(productLane.status).toBe('skipped');
    expect(productLane.outputSummary).toMatch(/one agent was assigned/);
    expect(dagNodes.some((n) => n.status === 'running')).toBe(false);
  });

  it('shows what the server refused instead of failing silently, and clears it on request', async () => {
    const first = await board().addTask({ prompt: 'First' });
    const second = await board().addTask({ prompt: 'Second' });
    hold = new Promise<void>((resolve) => (release = resolve));
    const running = board().runTask(first);
    await vi.waitFor(() => expect(backend.store.get(first)?.status).toBe('running'));

    // The team does one task at a time; the server says so and the board shows it
    await board().runTask(second);
    expect(board().error).toMatch(/one at a time/);
    expect(statusOf(second)).toBe('backlog');
    board().clearError();
    expect(board().error).toBeNull();

    release();
    await running;
    expect(statusOf(first)).toBe('done');
  });
});

describe('task results', () => {
  it('keeps a detailed write-up on finished tasks', async () => {
    const id = await board().addTask({ prompt: 'Write-up task' });
    await board().runTask(id);
    const r = board().tasks.find((t) => t.id === id)!.result;
    expect(r).toBeDefined();
    expect(r!.summary.length).toBeGreaterThan(0);
    expect(r!.steps.length).toBeGreaterThan(0);
    // The run was followed live, so its steps are the ones the pipeline view named
    expect(r!.steps).toHaveLength(useAgentPipelineStore.getState().dagNodes.length);
    expect(r!.activity.length).toBeGreaterThan(0);
    expect(r!.brief?.title).toBeTruthy();
    expect(r!.qualityGate).toBeDefined();
  });

  it('still has the write-up the server kept when the page did not follow the run', async () => {
    const created = await BoardApi.create({ description: 'Run elsewhere', workspaceRoot: workspace });
    await BoardApi.run(created.id);
    await vi.waitFor(() => expect(backend.store.get(created.id)?.status).toBe('done'), { timeout: 10_000 });

    // A fresh page reads the board: the write-up comes from the server's own record of the run
    resetBoardView();
    await board().refresh(true);
    const r = board().tasks.find((t) => t.id === created.id)!.result!;
    expect(r.summary.length).toBeGreaterThan(0);
    expect(r.steps.length).toBeGreaterThan(0);
    expect(r.steps.every((s) => s.stage === undefined)).toBe(true);
    expect(r.activity.length).toBeGreaterThan(0);
  });
});

describe('task reference artifacts', () => {
  it('keeps the attached artifact ids once each, and lets a backlog task change them', async () => {
    const { addTask, updateTask } = board();
    const id = await addTask({ prompt: 'Build on the PRD', referenceArtifactIds: ['art-a', 'art-b', 'art-a'] });
    expect(board().tasks[0].referenceArtifactIds).toEqual(['art-a', 'art-b']);
    await updateTask(id, { referenceArtifactIds: ['art-c', 'art-c'] });
    expect(board().tasks[0].referenceArtifactIds).toEqual(['art-c']);
    await updateTask(id, { referenceArtifactIds: [] });
    expect(board().tasks[0].referenceArtifactIds).toBeUndefined();
  });

  it('sends the attachments to the backend with the initiative, and a vanished artifact does not stop the run', async () => {
    const id = await board().addTask({ prompt: 'Uses a deleted artifact', referenceArtifactIds: ['art-does-not-exist'] });
    await board().runTask(id);
    expect(useAgentPipelineStore.getState().activeInitiative?.referenceArtifactIds).toEqual(['art-does-not-exist']);
    expect(board().tasks[0].status).toBe('done');
  });
});

describe('keeping the board current', () => {
  it('reads only what changed: an up-to-date client is told nothing changed, and a change is picked up', async () => {
    await board().addTask({ prompt: 'One' });
    await board().refresh(true);
    const revision = board().revision;
    const tasks = board().tasks;

    await board().refresh();
    expect(board().revision).toBe(revision);
    expect(board().tasks).toBe(tasks);

    // Another tab changes the board
    await BoardApi.create({ description: 'Two' });
    await board().refresh();
    expect(board().tasks).toHaveLength(2);
    expect(board().revision).toBeGreaterThan(revision);
  });

  it('follows a run started elsewhere (another tab, Autopilot), and records how it ended', async () => {
    const created = await BoardApi.create({ description: 'Started elsewhere', workspaceRoot: workspace });
    hold = new Promise<void>((resolve) => (release = resolve));
    await BoardApi.run(created.id);
    setTimeout(() => release(), 60);

    await board().refresh(true);
    expect(statusOf(created.id)).toBe('running');
    // The page attached to the run by itself: wait for it to finish
    await vi.waitFor(() => expect(statusOf(created.id)).toBe('done'), { timeout: 10_000 });
    expect(useAgentPipelineStore.getState().activeInitiative?.initiativeId).toBe(created.id);
  });

  it('polls while it is started, and stops when told to', async () => {
    const stop = board().startSync();
    try {
      await BoardApi.create({ description: 'Appears by itself' });
      await vi.waitFor(() => expect(board().tasks.some((t) => t.description === 'Appears by itself')).toBe(true), { timeout: 8000 });
    } finally {
      stop();
    }
    const seen = board().tasks.length;
    await BoardApi.create({ description: 'Appears after stop' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(board().tasks).toHaveLength(seen);
  });
});

describe('Autopilot as the page sees it', () => {
  it('reads how it stands, switches it on and off, and shows what the server refuses', async () => {
    await board().refreshAutopilot();
    expect(board().autopilot).toMatchObject({ enabled: false, active: true, paused: null, dailyBudgetUsd: 5 });

    await board().loadSettings();
    expect(board().settings).toMatchObject({ autopilotEnabled: false, maxDepth: 2, autoDerive: false });

    await board().saveSettings({ autopilotEnabled: true, dailyBudgetUsd: 3 });
    expect(board().autopilot).toMatchObject({ enabled: true, dailyBudgetUsd: 3 });
    expect(board().settings).toMatchObject({ autopilotEnabled: true, dailyBudgetUsd: 3 });

    await board().saveSettings({ autopilotEnabled: false });
    expect(board().autopilot?.enabled).toBe(false);

    await board().saveSettings({ dailyBudgetUsd: -1 });
    expect(board().error).toMatch(/0 or more/);
    // What was refused is not shown as saved
    expect(board().settings?.dailyBudgetUsd).toBe(3);
  });

  it('is read along with the board while it is kept current', async () => {
    const stop = board().startSync();
    try {
      await vi.waitFor(() => expect(board().autopilot).not.toBeNull(), { timeout: 8000 });
    } finally {
      stop();
    }
    expect(board().autopilot).toMatchObject({ active: true });
  });
});

describe('a board kept in the browser before it moved to the server', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is moved over once, and the old copy is kept aside as a backup', async () => {
    const old = {
      state: {
        tasks: [
          { id: 'TASK-LEGACY1', title: 'From the browser', description: 'Old card', highImpact: false, targetDirectory: 'src', budgetUsd: 100, status: 'done', note: 'Finished', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' },
        ],
      },
      version: 1,
    };
    store.set(LEGACY_BOARD_KEY, JSON.stringify(old));

    const stop = board().startSync();
    try {
      await vi.waitFor(() => expect(board().tasks.some((t) => t.id === 'TASK-LEGACY1')).toBe(true), { timeout: 8000 });
    } finally {
      stop();
    }
    expect(board().tasks.find((t) => t.id === 'TASK-LEGACY1')).toMatchObject({ status: 'done', origin: 'import', note: 'Finished' });
    expect(store.has(LEGACY_BOARD_KEY)).toBe(false);
    expect(JSON.parse(store.get(`${LEGACY_BOARD_KEY}.migrated`)!)).toEqual(old);
    expect(backend.store.get('TASK-LEGACY1')).toBeDefined();
  });
});

describe('a server that keeps no board', () => {
  it('says so, instead of showing an empty board that cannot save anything', async () => {
    const bare = createServer(serafort.createInitiativeService({ runAgent: async () => 'ok' }));
    await new Promise<void>((resolve) => bare.listen(0, '127.0.0.1', resolve));
    const port = (bare.address() as import('node:net').AddressInfo).port;
    setApiBase(`http://127.0.0.1:${port}/api`);
    try {
      resetBoardView();
      await board().refresh(true);
      expect(board().syncState).toBe('error');
      expect(board().error).toMatch(/PIPELINE_BOARD_DB/);
      expect(await board().addTask({ prompt: 'Cannot be saved' })).toBe('');
    } finally {
      await new Promise<void>((resolve) => bare.close(() => resolve()));
    }
  });
});
