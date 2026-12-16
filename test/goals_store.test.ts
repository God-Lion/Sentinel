import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { useTaskBoardStore } from '../src/ui/hooks/useTaskBoardStore.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { setApiBase } from '../src/ui/services/agentPipelineBridge.js';
import { serafort } from './support/apps.js';
import { startBoardServer, resetBoardView, type BoardServer } from './support/board_server.js';
import { setWorkspaceRoot } from '../src/core/index.js';

// The goals the screen shows are the server's, so these drive the real HTTP backend; only the LLM is stubbed.
let backend: BoardServer;
let workspace: string;
const goalPlannerSays: string[] = [];

const board = () => useTaskBoardStore.getState();

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-goals-'));
  setWorkspaceRoot(workspace);
  backend = await startBoardServer(
    serafort.createInitiativeService({
      runAgent: async (agent) => {
        if (agent.name === 'GoalPlannerAgent') return goalPlannerSays.shift() ?? JSON.stringify({ verdict: 'complete', progress: 'Nothing is left.', tasks: [] });
        return `[${agent.name}] ok`;
      },
    })
  );
  useAgentPipelineStore.setState({ connectedProjectFolder: workspace });
});

afterAll(async () => {
  await backend.close();
  await fs.rm(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  setApiBase(backend.apiBase);
  for (const goal of backend.store.listGoals()) backend.store.removeGoal(goal.id, Date.now());
  for (const task of backend.store.list()) backend.store.remove(task.id);
  backend.store.saveSettings({ autopilotEnabled: false, autoDerive: false });
  resetBoardView();
  useTaskBoardStore.setState({ goals: [] });
  goalPlannerSays.length = 0;
});

describe('goals in the task board store', () => {
  it('adds a goal for the connected folder, and shows what the server holds', async () => {
    const id = await board().addGoal({ objective: 'Customers can pay', successCriteria: 'Paying marks it paid', budgetUsd: 3 });
    expect(id).toMatch(/^GOAL-/);
    expect(board().goals).toHaveLength(1);
    expect(board().goals[0]).toMatchObject({ id, status: 'active', budgetUsd: 3, successCriteria: 'Paying marks it paid' });
    expect(backend.store.getGoal(id)).toMatchObject({ workspaceRoot: workspace });
  });

  it('shows why the server refused a goal, and keeps the list as the server has it', async () => {
    const id = await board().addGoal({ objective: '   ' });
    expect(id).toBe('');
    expect(board().error).toMatch(/objective is required/);
    expect(board().goals).toEqual([]);
  });

  it('pauses, resumes and deletes a goal', async () => {
    const id = await board().addGoal({ objective: 'Customers can pay' });
    await board().updateGoal(id, { status: 'paused' });
    expect(board().goals[0].status).toBe('paused');
    await board().updateGoal(id, { status: 'active', budgetUsd: 9 });
    expect(board().goals[0]).toMatchObject({ status: 'active', budgetUsd: 9 });
    await board().removeGoal(id);
    expect(board().goals).toEqual([]);
  });

  it('asks for the next step, and shows the tasks the planner added to the board', async () => {
    const id = await board().addGoal({ objective: 'Add a health endpoint', targetDirectory: 'src' });
    goalPlannerSays.push(
      JSON.stringify({
        verdict: 'continue',
        progress: 'Start with the route.',
        tasks: [{ title: 'Add the route', description: 'Add GET /health', rationale: 'The goal needs it', assignee: 'team', dedupKey: 'route' }],
      })
    );
    await board().planGoal(id);
    expect(board().goals[0]).toMatchObject({ rounds: 1, open: 1, progress: 'Start with the route.' });
    expect(board().tasks.map((t) => [t.title, t.status, t.origin, t.goalId])).toEqual([['Add the route', 'backlog', 'goal', id]]);
  });

  it('shows the planner\'s refusal when the goal cannot be planned', async () => {
    const id = await board().addGoal({ objective: 'Customers can pay' });
    await board().updateGoal(id, { status: 'paused' });
    await board().planGoal(id);
    expect(board().error).toMatch(/paused is not planned/);
  });
});
