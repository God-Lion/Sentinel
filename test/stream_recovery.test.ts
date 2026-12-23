import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as http from 'node:http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { AgentPipelineBridge, setApiBase, setReattachPolicy } from '../src/ui/services/agentPipelineBridge.js';
import { useAgentPipelineStore } from '../src/ui/hooks/useAgentPipelineStore.js';
import { useTaskBoardStore } from '../src/ui/hooks/useTaskBoardStore.js';
import { BoardApi } from '../src/ui/services/boardApi.js';
import { EMPTY_STEP_INDEX } from '../src/ui/data/pipelineMap.js';
import { BoardStore } from '../src/core/board/store.js';
import { createServer } from '../src/core/server/index.js';
import { createInitiativeService, godlion, serafort } from './support/apps.js';
import { setWorkspaceRoot } from '../src/core/index.js';

/** While set, every agent turn waits for it: a run that stays in progress until the test lets it go. */
let gate: Promise<void> | undefined;
let openGate: () => void = () => undefined;
/** The board the API keeps its tasks on. */
let boardStore: BoardStore;

/** A model that answers after a beat, so a run is still going when a client drops. */
const slowModel = async (agent: { name: string }, prompt: string) => {
  if (gate) await gate;
  await new Promise((r) => setTimeout(r, 15));
  if (prompt.includes('FAIL-ME')) throw new Error('model exploded');
  return `[${agent.name}] ok`;
};

const listen = (server: http.Server) =>
  new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const close = (server: http.Server) => new Promise<void>((r) => server.close(() => r()));

let workspace: string;
let api: http.Server;
let apiPort: number;
/** Sits in front of the API and can cut a response stream mid-flight, like a reload or a proxy restart. */
let flaky: http.Server;
let flakyPort: number;
let cutsRemaining = 0;

const initiative = (id: string, overrides: Record<string, unknown> = {}) => ({
  initiativeId: id,
  title: `Recovery ${id}`,
  description: 'Stream recovery',
  requestedBy: 'tester',
  isHighImpact: false,
  targetDirectory: 'src',
  allocatedBudgetUsd: 1000,
  workspaceRoot: workspace,
  ...overrides,
});

const headers = { 'x-pipeline-client': 'ui', 'content-type': 'application/json' };

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-recovery-'));
  setWorkspaceRoot(workspace);
  boardStore = new BoardStore(':memory:');
  boardStore.saveSettings({ autoDerive: false });
  api = createServer(createInitiativeService({ runAgent: slowModel as any }), { board: { store: boardStore } });
  apiPort = await listen(api);

  flaky = http.createServer((req, res) => {
    const upstream = http.request(
      { host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        const isSubmit = req.method === 'POST' && req.url === '/api/initiatives';
        let cut = false;
        up.on('data', (chunk) => {
          if (cut) return;
          res.write(chunk);
          if (isSubmit && cutsRemaining > 0) {
            cut = true;
            cutsRemaining--;
            // Drop the connection abruptly (after that chunk has flushed), as a page reload or
            // dev-server restart would
            setTimeout(() => {
              res.socket?.destroy();
              up.destroy();
            }, 20);
          }
        });
        up.on('end', () => !cut && res.end());
      }
    );
    req.pipe(upstream);
    upstream.on('error', () => res.destroy());
  });
  flakyPort = await listen(flaky);
  setReattachPolicy({ attempts: 5, baseDelayMs: 5, maxDelayMs: 20 });
});

afterAll(async () => {
  await close(flaky);
  await close(api);
  await fs.rm(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  cutsRemaining = 0;
  useAgentPipelineStore.setState({ connectedProjectFolder: workspace });
});

const logs = () => useAgentPipelineStore.getState().logs.map((l) => l.message);

describe('server run journal', () => {
  it('lets a client re-attach after its stream dropped and get what it missed, ending with the result', async () => {
    const base = `http://127.0.0.1:${apiPort}/api`;
    const res = await fetch(`${base}/initiatives`, { method: 'POST', headers, body: JSON.stringify({ initiative: initiative('j-1') }) });
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toMatch(/^id: 1\n/);
    // Every event says when it happened, and one streamed live is not marked as replayed history
    expect(first).toMatch(/\nat: \d{13}\n/);
    expect(first).not.toContain('replay:');
    await reader.cancel(); // the client goes away while the run is still executing

    const rest = await (await fetch(`${base}/initiatives/j-1/events?after=1`, { headers })).text();
    expect(rest).not.toContain('id: 1\n');
    expect(rest).toMatch(/event: result\n/);
    // What a late subscriber is sent is history, and says so
    expect(rest).toMatch(/\nat: \d{13}\n(?:epoch: \d+\n)?replay: 1\ndata: /);

    // A finished run can be replayed in full for a page that reloaded after it ended
    const all = await (await fetch(`${base}/initiatives/j-1/events`, { headers })).text();
    expect(all).toMatch(/^id: 1\n/);
    expect(all.trimEnd().split('\n\n').pop()).toContain('event: result');
  });

  it('answers 404 for a run it has no record of', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/initiatives/never-ran/events`, { headers });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain('never-ran');
  });
});

describe('bridge stream recovery', () => {
  it('re-attaches when the stream drops mid-run and still delivers the result', async () => {
    setApiBase(`http://127.0.0.1:${flakyPort}/api`);
    cutsRemaining = 1;

    const report = await AgentPipelineBridge.runEnterpriseInitiative(initiative('r-1') as any);

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(cutsRemaining).toBe(0);
    expect(logs().some((m) => m.includes('Re-attaching'))).toBe(true);
    expect(useAgentPipelineStore.getState().executionState).not.toBe('error');
  });

  it('does not repeat events already received when it re-attaches', async () => {
    setApiBase(`http://127.0.0.1:${flakyPort}/api`);
    useAgentPipelineStore.setState({ logs: [] });
    cutsRemaining = 1;

    await AgentPipelineBridge.runEnterpriseInitiative(initiative('r-2') as any);

    const started = logs().filter((m) => m === 'SerafortCeoAgent started' || m === 'SoftwareEngineerAgent started');
    expect(new Set(started).size).toBe(started.length);
    expect(logs().filter((m) => m.startsWith('Live LLM backend')).length).toBe(1);
  });

  it('still fails right away when the run itself reports a failure', async () => {
    setApiBase(`http://127.0.0.1:${flakyPort}/api`);
    useAgentPipelineStore.setState({ logs: [] });
    await expect(
      AgentPipelineBridge.runEnterpriseInitiative(initiative('r-3', { description: 'FAIL-ME' }) as any)
    ).rejects.toThrow(/model exploded/);
    expect(useAgentPipelineStore.getState().executionState).toBe('error');
    expect(logs().some((m) => m.includes('Re-attaching'))).toBe(false);
  });

  it('gives up with a clear message when the backend cannot be re-attached to', async () => {
    // The connection drops, and the record it would re-attach to is gone
    const lostServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('id: 1\nevent: log\ndata: {"level":"info","component":"Backend","message":"hi"}\n\n');
      setTimeout(() => res.socket?.destroy(), 10);
    });
    const port = await listen(lostServer);
    setApiBase(`http://127.0.0.1:${port}/api`);
    setReattachPolicy({ attempts: 2 });
    try {
      await expect(AgentPipelineBridge.runEnterpriseInitiative(initiative('r-4') as any)).rejects.toThrow(/re-attach|attempts/);
    } finally {
      setReattachPolicy({ attempts: 5 });
      lostServer.closeAllConnections();
      await close(lostServer);
    }
  });
});

describe('resuming after a page reload', () => {
  it('re-attaches to a run the server already finished and returns its result', async () => {
    setApiBase(`http://127.0.0.1:${apiPort}/api`);
    await AgentPipelineBridge.runEnterpriseInitiative(initiative('p-1') as any);

    useAgentPipelineStore.setState({ logs: [] });
    const report = await AgentPipelineBridge.resumeEnterpriseInitiative(initiative('p-1') as any);

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(logs().some((m) => m.includes('Live LLM backend'))).toBe(true); // the whole run was replayed
  });

  it('fails a resume for a run the server does not know, without retrying', async () => {
    setApiBase(`http://127.0.0.1:${apiPort}/api`);
    await expect(AgentPipelineBridge.resumeEnterpriseInitiative(initiative('p-unknown') as any)).rejects.toThrow(/No run of initiative/);
  });

  it('picks up a task the server is running that this page did not start, and completes it by re-attaching', async () => {
    setApiBase(`http://127.0.0.1:${apiPort}/api`);
    // The page was reloaded (or another tab started the run): it knows nothing, and the model is still working
    const created = await BoardApi.create({ description: 'Survives a reload', workspaceRoot: workspace });
    gate = new Promise<void>((resolve) => (openGate = resolve));
    await BoardApi.run(created.id);
    useTaskBoardStore.setState({ tasks: [], revision: 0 });
    setTimeout(() => openGate(), 60);

    await useTaskBoardStore.getState().resumeRunningTasks();

    const task = useTaskBoardStore.getState().tasks.find((t) => t.id === created.id)!;
    expect(task.status).toBe('done');
    expect(task.result?.summary).toBeTruthy();
    // The pipeline view was rebuilt from the replayed run
    expect(useAgentPipelineStore.getState().agentRuns).not.toEqual({});
    gate = undefined;
  });

  it('shows a task the server closed after a restart as failed, saying why', async () => {
    setApiBase(`http://127.0.0.1:${apiPort}/api`);
    const created = await BoardApi.create({ description: 'Lost in a restart', workspaceRoot: workspace });
    // The process died with the task marked running: nothing holds its run any more
    expect(boardStore.claim(created.id, 'dead-process', Date.now())).toBe(true);
    // A restart: a new server on the same board closes what the last one left behind
    const restarted = createServer(createInitiativeService({ runAgent: slowModel as any }), { board: { store: boardStore } });
    await listen(restarted);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      useTaskBoardStore.setState({ tasks: [], revision: 0 });
      await useTaskBoardStore.getState().refresh(true);
      const task = useTaskBoardStore.getState().tasks.find((t) => t.id === created.id)!;
      expect(task.status).toBe('failed');
      expect(task.note).toContain('restart');
    } finally {
      await close(restarted);
    }
  });
});

describe('a page that reloads before the catalog has loaded', () => {
  const pipeline = () => useAgentPipelineStore.getState();
  const board = () => useTaskBoardStore.getState();

  /** The catalog of the application the test server runs (the default one). */
  const serverCatalog = () => godlion.catalog();

  /** What a freshly loaded page has: no catalog, no steps, nothing known about any run. */
  const freshPage = () => {
    useAgentPipelineStore.setState({
      catalog: null,
      stepIndex: EMPTY_STEP_INDEX,
      catalogStatus: 'idle',
      catalogError: null,
      dagNodes: [],
      agentRuns: {},
      executionState: 'idle',
      activeInitiative: null,
      logs: [],
    });
    useTaskBoardStore.setState({ tasks: [], revision: 0 });
  };

  /** A task the server is running, held in progress until `openGate()`. */
  const startHeldRun = async (description: string) => {
    setApiBase(`http://127.0.0.1:${apiPort}/api`);
    const created = await BoardApi.create({ description, workspaceRoot: workspace });
    gate = new Promise<void>((resolve) => (openGate = resolve));
    await BoardApi.run(created.id);
    return created.id;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    gate = undefined;
  });

  it('waits for the catalog, then shows each step as the run left it, with real durations', async () => {
    await startHeldRun('Reload before the catalog');
    freshPage();
    // The catalog takes a moment, as it does behind the health check, preferences and profile list
    const load = vi.spyOn(AgentPipelineBridge, 'loadCatalog').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      pipeline().setCatalog(serverCatalog());
    });
    setTimeout(() => openGate(), 60);

    await board().resumeRunningTasks();

    expect(load).toHaveBeenCalled();
    expect(pipeline().catalogStatus).toBe('ready');
    // The run was followed once the steps were known, so nothing had to be placed afterwards
    expect(Object.values(pipeline().agentRuns).some((r) => r.unplaced)).toBe(false);
    expect(pipeline().dagNodes.length).toBeGreaterThan(0);
    expect(Object.values(pipeline().agentRuns).some((r) => r.dagId)).toBe(true);
    expect(pipeline().dagNodes.some((n) => n.status === 'completed')).toBe(true);
    // Times come from when the server recorded the events, not from when this page replayed them in an instant
    expect(pipeline().dagNodes.some((n) => (n.durationMs ?? 0) >= 10)).toBe(true);
  });

  it('places a replayed run in the steps when the catalog arrives after it', async () => {
    await startHeldRun('Catalog arrives late');
    freshPage();
    // The catalog is not there when the run is followed (it is still loading, or its request failed)
    vi.spyOn(AgentPipelineBridge, 'loadCatalog').mockResolvedValue(undefined);
    setTimeout(() => openGate(), 60);

    await board().resumeRunningTasks();

    expect(pipeline().dagNodes).toEqual([]);
    expect(Object.values(pipeline().agentRuns).length).toBeGreaterThan(0);
    expect(Object.values(pipeline().agentRuns).every((r) => r.unplaced && !r.dagId)).toBe(true);

    pipeline().setCatalog(serverCatalog());

    expect(Object.values(pipeline().agentRuns).some((r) => r.unplaced)).toBe(false);
    expect(Object.values(pipeline().agentRuns).some((r) => r.dagId)).toBe(true);
    expect(pipeline().dagNodes.some((n) => n.status === 'completed')).toBe(true);
    expect(pipeline().dagNodes.some((n) => (n.durationMs ?? 0) >= 10)).toBe(true);
  });

  it('shows the run as running as soon as the board says so, before its stream attaches', async () => {
    const id = await startHeldRun('Spinner right away');
    freshPage();
    // The run's stream waits on the catalog, which has not loaded
    let release: () => void = () => undefined;
    vi.spyOn(AgentPipelineBridge, 'loadCatalog').mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));

    await board().refresh(true);

    expect(pipeline().executionState).toBe('running');
    expect(pipeline().activeInitiative?.initiativeId).toBe(id);
    expect(pipeline().dagNodes).toEqual([]); // nothing of the run has arrived yet

    setTimeout(() => openGate(), 20);
    release();
    await board().resumeRunningTasks();
    expect(pipeline().executionState).toBe('completed');
  });

  it('shows a task waiting at the Co-CEO gate as waiting for approval, though there is no stream to attach to', async () => {
    // serafort is the application with a Co-CEO gate
    const gated = createServer(serafort.createInitiativeService({ runAgent: slowModel as any }), { board: { store: boardStore } });
    const port = await listen(gated);
    try {
      setApiBase(`http://127.0.0.1:${port}/api`);
      const id = await board().addTask({ prompt: 'Needs sign-off after a reload', highImpact: true });
      await board().runTask(id);
      expect(board().tasks.find((t) => t.id === id)?.status).toBe('awaiting_approval');
      freshPage();

      await board().refresh(true);

      expect(pipeline().executionState).toBe('paused_approval');
      expect(pipeline().activeInitiative?.initiativeId).toBe(id);
      await board().decideTask(id, 'REJECTED', 'tidy up'); // leave nothing waiting for the tests that follow
    } finally {
      await close(gated);
    }
  });

  it('keeps a run as it was while it is only replayed, and skips a step only when a live start says it was not needed', async () => {
    pipeline().setCatalog(serverCatalog());
    const last = pipeline().dagNodes.at(-1)!;
    const member = Object.entries(pipeline().stepIndex).find(([, step]) => step === last.id)![0];

    pipeline().resetDagNodes();
    pipeline().recordNodeEvent({ name: member, kind: 'agent', status: 'started', at: 1_000 }, { replay: true });
    expect(pipeline().dagNodes.find((n) => n.id === last.id)?.status).toBe('running');
    expect(pipeline().dagNodes.filter((n) => n.id !== last.id).every((n) => n.status === 'idle')).toBe(true);

    pipeline().resetDagNodes();
    pipeline().recordNodeEvent({ name: member, kind: 'agent', status: 'started', at: 1_000 });
    expect(pipeline().dagNodes.filter((n) => n.id !== last.id).every((n) => n.status === 'completed')).toBe(true);
  });

  it('measures a step from the times on the events, not from when they arrive', async () => {
    pipeline().setCatalog(serverCatalog());
    pipeline().resetDagNodes();
    const [name, stepId] = Object.entries(pipeline().stepIndex)[0];

    pipeline().recordNodeEvent({ name, kind: 'agent', status: 'started', at: 10_000 }, { replay: true });
    pipeline().recordNodeEvent({ name, kind: 'agent', status: 'completed', summary: 'done', at: 14_500 }, { replay: true });

    const step = pipeline().dagNodes.find((n) => n.id === stepId)!;
    expect(step.startedAt).toBe(10_000);
    expect(pipeline().agentRuns[name]).toMatchObject({ startedAt: 10_000, finishedAt: 14_500 });
  });
});
