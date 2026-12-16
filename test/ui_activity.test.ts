import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { useTaskBoardStore } from '../src/ui/hooks/useTaskBoardStore.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { createInitiativeService } from './support/apps.js';
import { startBoardServer, resetBoardView, type BoardServer } from './support/board_server.js';
import { godlion, serafort } from './support/apps.js';
import { setWorkspaceRoot } from '../src/core/index.js';

const pipeline = () => useAgentPipelineStore.getState();
const step = (id: string) => pipeline().dagNodes.find((n) => n.id === id)!;

describe('pipeline activity tracking', () => {
  // Which lane an agent belongs to comes from the backend catalog, so load the real one
  beforeEach(() => {
    pipeline().resetDagNodes();
    pipeline().setCatalog(godlion.catalog());
  });

  it('marks earlier steps done when a later step starts, so two steps never look busy at once', () => {
    pipeline().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'started' });
    expect(step('3').status).toBe('running');

    pipeline().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'completed', summary: 'wrote the PRD' });
    // Still "running" until the next step begins: another agent of the same step could follow.
    expect(step('3').status).toBe('running');
    expect(step('3').outputSummary).toBe('wrote the PRD');

    pipeline().recordNodeEvent({ name: 'SoftwareEngineerAgent', kind: 'agent', status: 'started' });
    expect(step('3').status).toBe('completed');
    expect(step('3').durationMs).toBeGreaterThanOrEqual(0);
    expect(step('6').status).toBe('running');
    expect(pipeline().dagNodes.filter((n) => n.status === 'running')).toHaveLength(1);
  });

  it('keeps an earlier step running while one of its agents is still working', () => {
    // The CTO, CISO and CFO deliberate side by side in one step
    pipeline().setCatalog(serafort.catalog());
    pipeline().resetDagNodes();
    pipeline().recordNodeEvent({ name: 'CtoAgent', kind: 'agent', status: 'started' });
    pipeline().recordNodeEvent({ name: 'CisoAgent', kind: 'agent', status: 'started' });
    pipeline().recordNodeEvent({ name: 'CtoAgent', kind: 'agent', status: 'completed', summary: 'plan' });
    pipeline().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'started' });
    const executives = pipeline().agentRuns.CtoAgent.dagId!;
    expect(step(executives).status).toBe('running'); // the CISO is still working
    expect(step(pipeline().agentRuns.ProductManagerAgent.dagId!).status).toBe('running');
  });

  it('marks the approval gate as skipped when a later step starts without it', () => {
    pipeline().setCatalog(serafort.catalog());
    pipeline().resetDagNodes();
    const gate = pipeline().dagNodes.find((n) => n.kind === 'approval')!;
    pipeline().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'started' });
    expect(step(gate.id).status).toBe('completed');
    expect(step(gate.id).outputSummary).toMatch(/Skipped: no approval needed/);
  });

  it('has no approval step to skip in a workflow without a gate', () => {
    pipeline().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'started' });
    expect(pipeline().dagNodes.some((n) => n.kind === 'approval')).toBe(false);
    expect(pipeline().dagNodes.filter((n) => n.status === 'completed').map((n) => n.name)).toEqual(['Triage', 'Workspace Analyst']);
  });

  it('keeps the progress it has when the same pipeline is loaded again, and starts over for another', () => {
    pipeline().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'started' });
    pipeline().setCatalog(godlion.catalog());
    expect(step('3').status).toBe('running');

    pipeline().setCatalog(serafort.catalog());
    expect(pipeline().dagNodes.every((n) => n.status === 'idle')).toBe(true);
    expect(pipeline().dagNodes.length).toBe(serafort.catalog().workflows.find((w) => w.id === 'enterprise')!.lanes!.length);
  });

  it('treats reused (cached) agent output as a finished step', () => {
    pipeline().recordNodeEvent({ name: 'ProductManagerAgent', kind: 'agent', status: 'completed', cached: true, summary: 'approved brief' });
    expect(step('3').status).toBe('completed');
    expect(step('3').outputSummary).toBe('approved brief');
    expect(pipeline().agentRuns.ProductManagerAgent.cached).toBe(true);
  });

  it('records tool calls and full output against the agent that made them', () => {
    pipeline().recordNodeEvent({ name: 'SoftwareEngineerAgent', kind: 'agent', status: 'started' });
    pipeline().recordToolCall('SoftwareEngineerAgent', 'write_workspace_file', '{"path":"a.ts"}');
    pipeline().recordNodeEvent({ name: 'SoftwareEngineerAgent', kind: 'agent', status: 'completed', summary: 'done', output: 'the whole answer' });

    const run = pipeline().agentRuns.SoftwareEngineerAgent;
    expect(run.status).toBe('completed');
    expect(run.toolCalls.map((c) => c.tool)).toEqual(['write_workspace_file']);
    expect(run.output).toBe('the whole answer');
  });

  it('counts repeat runs of the same agent and resets its tool calls', () => {
    pipeline().recordNodeEvent({ name: 'QualityGateNode', kind: 'node', status: 'started' });
    pipeline().recordToolCall('QualityGateNode', 'run_test_or_build', '{}');
    pipeline().recordNodeEvent({ name: 'QualityGateNode', kind: 'node', status: 'started' });
    const run = pipeline().agentRuns.QualityGateNode;
    expect(run.attempts).toBe(2);
    expect(run.toolCalls).toHaveLength(0);
  });

  it('fails everything still running when the run dies', () => {
    pipeline().recordNodeEvent({ name: 'LeadArchitectNode', kind: 'node', status: 'started' });
    pipeline().failRunningNodes('backend went away');
    expect(step('4').status).toBe('failed');
    expect(pipeline().agentRuns.LeadArchitectNode.status).toBe('failed');
  });

  it('ignores tool calls for an agent that has not started', () => {
    pipeline().recordToolCall('ProductManagerAgent', 'x', '{}');
    expect(pipeline().agentRuns.ProductManagerAgent).toBeUndefined();
  });
});

describe('task editing', () => {
  let backend: BoardServer;
  beforeAll(async () => {
    backend = await startBoardServer(createInitiativeService({ runAgent: async (agent) => `[${agent.name}] ok` }));
  });
  afterAll(() => backend.close());
  beforeEach(() => resetBoardView());
  const store = () => useTaskBoardStore.getState();

  it('uses an explicit title instead of the first prompt line', async () => {
    await store().addTask({ prompt: 'long description\nmore', title: 'Short title' });
    expect(store().tasks[0].title).toBe('Short title');
    expect(store().tasks[0].description).toBe('long description\nmore');
  });

  it('edits a queued task but never a running one', async () => {
    const id = await store().addTask({ prompt: 'first' });
    await store().updateTask(id, { title: 'Renamed', budgetUsd: 5000, highImpact: true, description: '  new text  ' });
    expect(store().tasks[0]).toMatchObject({ title: 'Renamed', budgetUsd: 5000, highImpact: true, description: 'new text' });

    // The server refuses an edit of a task that is running, too (see board_api.test.ts); here the card only says it is
    useTaskBoardStore.setState({ tasks: store().tasks.map((t) => ({ ...t, status: 'running' as const })) });
    await store().updateTask(id, { title: 'Sneaky' });
    expect(store().tasks[0].title).toBe('Renamed');
    expect(backend.store.get(id)?.title).toBe('Renamed');
  });

  it('ignores blank edits instead of erasing the task', async () => {
    const id = await store().addTask({ prompt: 'keep me' });
    await store().updateTask(id, { title: '   ', description: '' });
    expect(store().tasks[0].title).toBe('keep me');
    expect(store().tasks[0].description).toBe('keep me');
  });
});

describe('live activity from the backend stream', () => {
  let backend: BoardServer;
  let workspace: string;

  beforeAll(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-activity-'));
    setWorkspaceRoot(workspace);
    backend = await startBoardServer(
      createInitiativeService({
        runAgent: async (agent, _prompt, hooks) => {
          hooks?.onToolCall?.('read_workspace_file', '{"path":"package.json"}');
          return `[${agent.name}] finished with a long detailed answer`;
        },
      })
    );
    useAgentPipelineStore.setState({ connectedProjectFolder: workspace });
  });

  afterAll(async () => {
    await backend.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('shows per-agent output, tool calls and finished steps after a run', async () => {
    resetBoardView();
    const id = await useTaskBoardStore.getState().addTask({ prompt: 'Watch me work' });
    await useTaskBoardStore.getState().runTask(id);

    const task = useTaskBoardStore.getState().tasks[0];
    expect(task.status).toBe('done');
    expect(task.startedAt).toBeTruthy();

    const runs = Object.values(pipeline().agentRuns);
    expect(runs.length).toBeGreaterThan(0);
    const agent = runs.find((r) => r.kind === 'agent' && r.status === 'completed')!;
    expect(agent.output).toContain('finished with a long detailed answer');
    expect(agent.toolCalls[0]).toMatchObject({ tool: 'read_workspace_file' });
    expect(runs.some((r) => r.status === 'running')).toBe(false);

    // Every step is settled and timed: nothing is left "running"
    expect(pipeline().dagNodes.some((n) => n.status === 'running')).toBe(false);
    expect(step('1').durationMs).toBeGreaterThanOrEqual(0);
    // Log lines carry an epoch time so a run's own activity can be told apart
    expect(pipeline().logs.every((l) => typeof l.at === 'number')).toBe(true);
  });
});

describe('agent display names', () => {
  it('reads acronyms and approval gates naturally', async () => {
    const { prettyName } = await import('../src/ui/data/pipelineMap.js');
    expect(prettyName('CeoDecompositionNode')).toBe('CEO Decomposition');
    expect(prettyName('CfoAgent')).toBe('CFO');
    expect(prettyName('HumanApprovalGate')).toBe('Human Approval Gate');
    expect(prettyName('ProductManagerAgent')).toBe('Product Manager');
    expect(prettyName('DevOpsAgent')).toBe('DevOps');
  });
});
