import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import { createServer } from '../src/core/server/index.js';
import { BoardStore } from '../src/core/board/store.js';
import { boardCreateTaskTool } from '../src/core/board/tools.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';
import { serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

describe('/api/board', () => {
  let workspace: string;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let store: BoardStore;
  /** While set, every agent turn waits for it: a run that stays in progress until the test lets it go. */
  let hold: Promise<void> | undefined;
  let release: () => void;
  const asked: string[] = [];

  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const waitFor = async (id: string, done: (task: any) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const { body } = await call('GET', `/api/board/tasks/${id}`);
      if (done(body.task)) return body.task;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`task ${id} never reached the expected state`);
  };
  /** What an agent does during its turn, besides answering: here it can use the board tools, as a real one would. */
  let during: ((agent: string) => Promise<void>) | undefined;
  /** What the task planner says (as the text of its reply), and what it was asked. */
  let plannerSays: string | undefined;
  const plannerAsked: string[] = [];
  /** Each run must leave a change behind when it requires one, as a real engineer does. */
  let writes = 0;
  /** What the goal planner says (the text of its reply) each time it is asked, and what it was asked. */
  const goalPlannerSays: string[] = [];
  const goalPlannerAsked: string[] = [];
  /** `autopilot`: the server looks for work every few milliseconds instead of every fifteen seconds. */
  const listen = async (board = true, autopilot = false) => {
    const runAgent = async (agent: LlmAgent, prompt: string) => {
      asked.push(agent.name);
      if (agent.name === 'TaskPlannerAgent') {
        plannerAsked.push(prompt);
        return plannerSays ?? JSON.stringify({ reasoning: 'Nothing is left open.', tasks: [] });
      }
      if (agent.name === 'GoalPlannerAgent') {
        goalPlannerAsked.push(prompt);
        return goalPlannerSays.shift() ?? JSON.stringify({ verdict: 'complete', progress: 'Nothing is left.', tasks: [] });
      }
      if (hold) await hold;
      await during?.(agent.name);
      if (agent.name === 'SoftwareEngineerAgent') {
        await writeWorkspaceFile(`src/generated-${++writes}.ts`, `export const generated = ${writes};\n`);
      }
      return replyFor(agent.name, `[${agent.name}] ok`);
    };
    store = new BoardStore(':memory:');
    // These tests count agent turns, and the planner is one more after each run; it has its own tests
    store.saveSettings({ autoDerive: false });
    server = createServer(serafort.createInitiativeService({ runAgent }), board ? { board: autopilot ? { store, tickMs: 20, followUpMs: 5 } : { store } } : {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const newTask = async (extra: Record<string, unknown> = {}) => {
    const { status, body } = await call('POST', '/api/board/tasks', { description: 'Add a health endpoint', targetDirectory: 'src', workspaceRoot: workspace, ...extra });
    expect(status).toBe(201);
    return body as any;
  };

  const prevWebhook = process.env.PIPELINE_ALERT_WEBHOOK;

  beforeEach(async () => {
    delete process.env.PIPELINE_ALERT_WEBHOOK;
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'board-ws-'));
    setWorkspaceRoot(workspace);
    setRepoPath(workspace);
    asked.length = 0;
    writes = 0;
    hold = undefined;
    during = undefined;
    plannerSays = undefined;
    plannerAsked.length = 0;
    goalPlannerSays.length = 0;
    goalPlannerAsked.length = 0;
  });
  afterEach(async () => {
    if (prevWebhook !== undefined) process.env.PIPELINE_ALERT_WEBHOOK = prevWebhook;
    else delete process.env.PIPELINE_ALERT_WEBHOOK;
    release?.();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const blockAgents = () => {
    hold = new Promise<void>((resolve) => (release = resolve));
  };

  it('answers 404 when the server keeps no board', async () => {
    await listen(false);
    expect((await call('GET', '/api/board/tasks')).status).toBe(404);
  });

  it('creates and lists tasks, runs one through the real pipeline, and keeps its write-up', async () => {
    await listen();
    const created = await newTask({ title: 'Health endpoint' });
    expect(created).toMatchObject({ title: 'Health endpoint', status: 'backlog', origin: 'human', app: 'default' });

    const listed = await call('GET', '/api/board/tasks');
    expect(listed.body.tasks.map((t: any) => t.id)).toEqual([created.id]);
    expect(listed.body.revision).toBeGreaterThan(0);

    const started = await call('POST', `/api/board/tasks/${created.id}/run`);
    expect(started.status).toBe(202);
    expect(started.body).toEqual({ initiativeId: created.id });

    const done = await waitFor(created.id, (t) => t.status === 'done');
    expect(done.result.summary.length).toBeGreaterThan(0);
    expect(done.result.steps.length).toBeGreaterThan(0);
    expect(done.result.activity.length).toBeGreaterThan(0);
    expect(done.result.brief?.title).toBeTruthy();
    expect(done.result.qualityGate).toBeDefined();
    // Spend is a plain number in the API, not redacted as if it were a credential
    expect(typeof done.totalTokens).toBe('number');
    expect(typeof done.costUsd).toBe('number');
    expect(asked).toContain('ProductManagerAgent');

    // The run is an ordinary initiative: its events can be re-attached through the journal
    const events = await fetch(`${base}/api/initiatives/${created.id}/events`, { headers: { 'x-pipeline-client': 'ui' } });
    expect(await events.text()).toContain('event: result');
  });

  it('tells a client that is up to date, and sends the board again once anything changed', async () => {
    await listen();
    await newTask();
    const first = (await call('GET', '/api/board/tasks')).body;
    expect((await call('GET', `/api/board/tasks?since=${first.revision}`)).body).toEqual({ revision: first.revision, unchanged: true });
    await newTask({ description: 'Another one' });
    const after = (await call('GET', `/api/board/tasks?since=${first.revision}`)).body;
    expect(after.unchanged).toBeUndefined();
    expect(after.tasks).toHaveLength(2);
  });

  it('keeps each application\'s tasks apart', async () => {
    await listen();
    await newTask();
    expect((await call('GET', '/api/board/tasks', undefined, { 'x-pipeline-app': 'default' })).body.tasks).toHaveLength(1);
    // The one hosted application is `default`; asking for another names an application the board has no tasks for
    expect((await call('GET', '/api/board/tasks?app=elsewhere')).body.tasks).toHaveLength(0);
  });

  it('parks a high-impact task at the Co-CEO gate with nothing run, then completes it on approval', async () => {
    await listen();
    const task = await newTask({ highImpact: true });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    const parked = await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    expect(parked.note).toBeTruthy();
    // Nothing was done before sign-off: no engineer ran
    expect(asked).not.toContain('SoftwareEngineerAgent');
    // And a parked task cannot be edited
    expect((await call('PATCH', `/api/board/tasks/${task.id}`, { title: 'Sneaky' })).status).toBe(409);

    const decided = await call('POST', `/api/board/tasks/${task.id}/decision`, { decision: 'APPROVED', justification: 'ok' });
    expect(decided.status).toBe(202);
    const done = await waitFor(task.id, (t) => t.status === 'done');
    expect(done.result.summary).toBeTruthy();
  });

  it('records a veto as a failure and lets the task be put back in the backlog', async () => {
    await listen();
    const task = await newTask({ highImpact: true });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    await call('POST', `/api/board/tasks/${task.id}/decision`, { decision: 'REJECTED', justification: 'no' });
    const failed = await waitFor(task.id, (t) => t.status === 'failed');
    expect(failed.note).toContain('Vetoed');

    const requeued = await call('PATCH', `/api/board/tasks/${task.id}`, { status: 'backlog' });
    expect(requeued.body.task).toMatchObject({ status: 'backlog' });
    expect(requeued.body.task.note).toBeUndefined();
  });

  it('discards a task parked at the gate when it is stopped, so the decision can no longer be given', async () => {
    await listen();
    const task = await newTask({ highImpact: true });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    const stopped = await call('POST', `/api/board/tasks/${task.id}/cancel`);
    expect(stopped.body).toMatchObject({ status: 'CANCELLED' });
    expect((await call('GET', `/api/board/tasks/${task.id}`)).body.task.status).toBe('backlog');
    expect((await call('POST', `/api/board/tasks/${task.id}/decision`, { decision: 'APPROVED' })).status).toBe(409);
  });

  it('runs one task at a time: a second Run is a 409 while one is in progress, and a running task cannot be edited', async () => {
    await listen();
    blockAgents();
    const first = await newTask();
    const second = await newTask({ description: 'Second' });
    expect((await call('POST', `/api/board/tasks/${first.id}/run`)).status).toBe(202);
    await waitFor(first.id, (t) => t.status === 'running');

    const busy = await call('POST', `/api/board/tasks/${second.id}/run`);
    expect(busy.status).toBe(409);
    expect(busy.body.error).toMatch(/one at a time/);
    expect((await call('PATCH', `/api/board/tasks/${first.id}`, { title: 'Nope' })).status).toBe(409);
    expect((await call('DELETE', `/api/board/tasks/${first.id}`)).status).toBe(409);
    expect((await call('GET', '/api/board/tasks')).body.running).toEqual([first.id]);

    release();
    await waitFor(first.id, (t) => t.status === 'done');
    // The board is free again
    expect((await call('POST', `/api/board/tasks/${second.id}/run`)).status).toBe(202);
    await waitFor(second.id, (t) => t.status === 'done');
  });

  it('runs a task assigned to one agent through the board, calling only that agent', async () => {
    await listen();
    const refused = await call('POST', '/api/board/tasks', { description: 'Review it', assignee: { kind: 'agent', agentId: 'nobody' } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/"nobody" is not an agent that can be assigned a task/);

    const task = await newTask({ assignee: { kind: 'agent', agentId: 'code-reviewer' } });
    expect(task).toMatchObject({ status: 'todo', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    const done = await waitFor(task.id, (t) => t.status === 'done');

    expect(asked).toEqual(['CodeReviewerAgent']);
    expect(done.result.summary).toContain('CodeReviewerAgent');
    expect(store.runsOf(task.id)[0].mode).toBe('agent');
  });

  describe('goals', () => {
    const settle = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 400; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('the board never reached the expected state');
    };
    const plan = (verdict: string, progress: string, tasks: Array<Record<string, unknown>> = []) =>
      JSON.stringify({ verdict, progress, tasks: tasks.map((t) => ({ description: `Do ${t.title}`, rationale: 'The goal needs it', assignee: 'team', ...t })) });

    it('is made, read, changed and deleted by a person', async () => {
      await listen();
      const bad = await call('POST', '/api/board/goals', { successCriteria: 'no objective' });
      expect(bad.status).toBe(400);
      const made = await call('POST', '/api/board/goals', { objective: 'Customers can pay', budgetUsd: 3, maxRounds: 4, autoQueue: true });
      expect(made.status).toBe(201);
      expect(made.body).toMatchObject({ status: 'active', budgetUsd: 3, maxRounds: 4, autoQueue: true, rounds: 0, spentUsd: 0 });

      const id = made.body.id;
      expect((await call('GET', '/api/board/goals')).body.goals.map((g: any) => g.id)).toEqual([id]);
      expect((await call('GET', `/api/board/tasks`)).body.goals.map((g: any) => g.id)).toEqual([id]);
      expect((await call('GET', `/api/board/goals/${id}`)).body.goal.title).toBe('Customers can pay');
      const paused = await call('PATCH', `/api/board/goals/${id}`, { status: 'paused', budgetUsd: 4 });
      expect(paused.body.goal).toMatchObject({ status: 'paused', budgetUsd: 4 });
      expect((await call('PATCH', `/api/board/goals/${id}`, { status: 'complete' })).status).toBe(400);
      expect((await call('PUT', `/api/board/goals/${id}`, {})).status).toBe(405);
      expect((await call('DELETE', `/api/board/goals/${id}`)).body).toEqual({ deleted: id });
      expect((await call('GET', `/api/board/goals/${id}`)).status).toBe(404);
    });

    it('is planned on request by the profile\'s own goal planner, and what it adds waits in the Backlog', async () => {
      await listen();
      const { body: goal } = await call('POST', '/api/board/goals', { objective: 'Add a health endpoint', successCriteria: 'GET /health answers ok', targetDirectory: 'src', workspaceRoot: workspace });
      goalPlannerSays.push(plan('continue', 'Nothing built yet.', [{ title: 'Add the route', dedupKey: 'route' }, { title: 'Test the route', dedupKey: 'test' }]));
      const planned = await call('POST', `/api/board/goals/${goal.id}/plan`, {});
      expect(planned.status).toBe(200);
      expect(planned.body.goal).toMatchObject({ rounds: 1, open: 2, status: 'active', progress: 'Nothing built yet.' });
      expect(goalPlannerAsked[0]).toContain('GET /health answers ok');
      expect(goalPlannerAsked[0]).toContain('team: the whole studio pipeline');

      const tasks = (await call('GET', '/api/board/tasks')).body.tasks as any[];
      expect(tasks.filter((t) => t.goalId === goal.id).map((t) => [t.title, t.status, t.origin]).sort()).toEqual([
        ['Add the route', 'backlog', 'goal'],
        ['Test the route', 'backlog', 'goal'],
      ]);
      // A second request while work is still on the board is refused
      expect((await call('POST', `/api/board/goals/${goal.id}/plan`, {})).status).toBe(409);
    });

    it('works toward a goal by itself: plans, runs what it planned, plans again, and stops when the criteria are met', async () => {
      await listen(true, true);
      const { body: goal } = await call('POST', '/api/board/goals', { objective: 'Add a health endpoint', autoQueue: true, targetDirectory: 'src', workspaceRoot: workspace });
      goalPlannerSays.push(plan('continue', 'Start with the route.', [{ title: 'Add the route', dedupKey: 'route' }]));
      goalPlannerSays.push(plan('complete', 'The route exists and answers.'));
      await call('PUT', '/api/board/settings', { autopilotEnabled: true });

      await settle(async () => (await call('GET', `/api/board/goals/${goal.id}`)).body.goal.status === 'complete');
      const finished = (await call('GET', `/api/board/goals/${goal.id}`)).body.goal;
      expect(finished).toMatchObject({ rounds: 2, done: 1, open: 0, statusNote: 'The route exists and answers.' });
      expect(goalPlannerAsked).toHaveLength(2);
      expect(goalPlannerAsked[1]).toContain('[finished] Add the route');
      // It is not asked again, and nothing else is left running
      await new Promise((r) => setTimeout(r, 150));
      expect(goalPlannerAsked).toHaveLength(2);
      expect(store.running()).toEqual([]);
    });
  });

  describe('Autopilot', () => {
    const settle = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 400; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('the board never reached the expected state');
    };
    const status = async () => (await call('GET', '/api/board/tasks')).body.tasks as any[];

    it('is off until a person switches it on, and says how it stands', async () => {
      await listen(true, true);
      const idle = (await call('GET', '/api/board/autopilot')).body.autopilot;
      expect(idle).toMatchObject({ enabled: false, active: true, paused: null, current: null, spentTodayUsd: 0, dailyBudgetUsd: 5, failures: 0 });
      const task = await newTask({ status: 'todo' });
      await new Promise((r) => setTimeout(r, 150));
      expect((await call('GET', `/api/board/tasks/${task.id}`)).body.task.status).toBe('todo');
      expect(asked).toEqual([]);

      const on = await call('PUT', '/api/board/settings', { autopilotEnabled: true });
      expect(on.body.settings.autopilotEnabled).toBe(true);
      expect(on.body.autopilot).toMatchObject({ enabled: true });
      await waitFor(task.id, (t) => t.status === 'done');
      expect(store.runsOf(task.id)[0].trigger).toBe('autopilot');
    });

    it('tells a person about a run waiting at the gate, on the alerts route and in its own status', async () => {
      await listen(true, true);
      expect((await call('GET', '/api/board/alerts')).body).toEqual({ alerts: [], webhook: false });
      const risky = await newTask({ description: 'Risky change', status: 'todo', highImpact: true });
      await call('PUT', '/api/board/settings', { autopilotEnabled: true });
      await waitFor(risky.id, (t) => t.status === 'awaiting_approval');
      await settle(async () => (await call('GET', '/api/board/alerts')).body.alerts.length > 0);

      const { alerts } = (await call('GET', '/api/board/alerts')).body;
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ kind: 'approval_waiting', severity: 'warning', resolvedAt: null });
      expect(alerts[0].title).toContain(risky.id);
      expect((await call('GET', '/api/board/autopilot')).body.autopilot.alerts.map((a: any) => a.title)).toEqual([alerts[0].title]);
    });

    it('keeps the settings for provider retries and for approvals that wait too long', async () => {
      await listen(true, true);
      const defaults = (await call('GET', '/api/board/settings')).body.settings;
      expect(defaults).toMatchObject({ maxAutoRetries: 2, approvalReminderMinutes: 60, approvalExpiryHours: 24 });
      const saved = await call('PUT', '/api/board/settings', { maxAutoRetries: 0, approvalReminderMinutes: 15, approvalExpiryHours: 0 });
      expect(saved.body.settings).toMatchObject({ maxAutoRetries: 0, approvalReminderMinutes: 15, approvalExpiryHours: 0 });
      expect((await call('PUT', '/api/board/settings', { approvalExpiryHours: -1 })).status).toBe(400);
      expect((await call('PUT', '/api/board/settings', { maxAutoRetries: 'many' })).status).toBe(400);
    });

    it('works through the To Do column by itself, best first, and leaves the Backlog alone', async () => {
      await listen(true, true);
      const idea = await newTask({ description: 'An idea nobody took' });
      const low = await newTask({ description: 'Low', status: 'todo', priority: 0 });
      const high = await newTask({ description: 'High', status: 'todo', priority: 2 });
      await call('PUT', '/api/board/settings', { autopilotEnabled: true });
      await waitFor(low.id, (t) => t.status === 'done');
      await waitFor(high.id, (t) => t.status === 'done');

      expect(store.runsOf(high.id)[0].startedAt).toBeLessThan(store.runsOf(low.id)[0].startedAt);
      expect(store.get(idea.id)!.status).toBe('backlog');
      expect(store.running()).toEqual([]);
    });

    it('starts a high-impact task but never approves it: it parks, Autopilot carries on, and a person decides', async () => {
      await listen(true, true);
      const risky = await newTask({ description: 'Risky change', status: 'todo', highImpact: true, priority: 2 });
      const plain = await newTask({ description: 'Plain change', status: 'todo', priority: 1 });
      await call('PUT', '/api/board/settings', { autopilotEnabled: true });

      await waitFor(risky.id, (t) => t.status === 'awaiting_approval');
      await waitFor(plain.id, (t) => t.status === 'done');
      // The parked one waits however long Autopilot runs
      await new Promise((r) => setTimeout(r, 200));
      expect((await call('GET', `/api/board/tasks/${risky.id}`)).body.task.status).toBe('awaiting_approval');
      // Its one run so far is the one that parked at the gate, started by Autopilot, with no decision given
      expect(store.runsOf(risky.id)).toHaveLength(1);
      expect(store.runsOf(risky.id)[0]).toMatchObject({ trigger: 'autopilot', status: 'suspended' });

      await call('POST', `/api/board/tasks/${risky.id}/decision`, { decision: 'APPROVED', justification: 'ok' });
      await waitFor(risky.id, (t) => t.status === 'done');
    });

    it('stops when switched off, and a person can still run a task meanwhile', async () => {
      await listen(true, true);
      await call('PUT', '/api/board/settings', { autopilotEnabled: true });
      const first = await newTask({ status: 'todo', description: 'First' });
      await waitFor(first.id, (t) => t.status === 'done');

      await call('PUT', '/api/board/settings', { autopilotEnabled: false });
      const second = await newTask({ status: 'todo', description: 'Second' });
      await new Promise((r) => setTimeout(r, 200));
      expect((await call('GET', `/api/board/tasks/${second.id}`)).body.task.status).toBe('todo');
      await call('POST', `/api/board/tasks/${second.id}/run`);
      await waitFor(second.id, (t) => t.status === 'done');
      expect(store.runsOf(second.id)[0].trigger).toBe('human');
      expect((await status()).length).toBe(2);
    });

    it('answers null when the server keeps no board', async () => {
      await listen(false);
      expect((await call('GET', '/api/board/autopilot')).status).toBe(404);
    });
  });

  it('lets an agent add a follow-up task while it works, which appears on the board once the run is done', async () => {
    await listen();
    let reply: any;
    during = async (agent) => {
      if (agent !== 'CodeReviewerAgent') return;
      reply = await invokeTool(
        boardCreateTaskTool,
        { title: 'Add a test for the health route', description: 'src/health.ts has no test; add one in test/health.test.ts', assignee: 'software-engineer', dedupKey: 'health test' },
        { agentName: agent } as never
      );
    };
    const task = await newTask({ assignee: { kind: 'agent', agentId: 'code-reviewer' }, highImpact: false });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'done');

    expect(reply).toMatchObject({ status: 'QUEUED', assignedTo: 'software-engineer' });
    const board = (await call('GET', '/api/board/tasks')).body.tasks as any[];
    const child = board.find((t) => t.parentTaskId === task.id);
    expect(child).toMatchObject({
      title: 'Add a test for the health route',
      status: 'todo',
      assignee: { kind: 'agent', agentId: 'software-engineer' },
      origin: 'agent',
      createdBy: 'agent:CodeReviewerAgent',
      depth: 1,
      rootTaskId: task.id,
    });
    // And it is a task like any other: it can be run, and it runs as that one agent
    asked.length = 0;
    during = undefined;
    await call('POST', `/api/board/tasks/${child.id}/run`);
    await waitFor(child.id, (t) => t.status === 'done');
    expect(asked).toEqual(['SoftwareEngineerAgent']);
  });

  describe('follow-up work derived from a run', () => {
    const planFor = (...tasks: Array<Record<string, unknown>>) =>
      JSON.stringify({ reasoning: 'The review left two things open.', tasks: tasks.map((t) => ({ description: 'Do it in src/.', rationale: 'The review said so.', ...t })) });
    /** The board once the planner has had its say: the parent is done well before that, so wait for the children. */
    const childrenOf = async (id: string, count: number) => {
      for (let i = 0; i < 400; i++) {
        const kids = ((await call('GET', '/api/board/tasks')).body.tasks as any[]).filter((t) => t.parentTaskId === id);
        if (kids.length >= count) return kids;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('the planner never added the follow-up tasks');
    };

    it('has the planner read the finished run and queue what it proposes for the right agents', async () => {
      await listen();
      store.saveSettings({ autoDerive: true });
      plannerSays = planFor(
        { title: 'Add a test for the health route', assignee: 'software-engineer', dedupKey: 'health test' },
        { title: 'Check the new route for security issues', assignee: 'code-reviewer', priority: 'high', highImpact: true, dedupKey: 'route review' }
      );
      const task = await newTask({ title: 'Review the health endpoint', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      await call('POST', `/api/board/tasks/${task.id}/run`);
      await waitFor(task.id, (t) => t.status === 'done');

      const kids = await childrenOf(task.id, 2);
      const byTitle = Object.fromEntries(kids.map((k) => [k.title, k]));
      expect(byTitle['Add a test for the health route']).toMatchObject({
        status: 'todo',
        assignee: { kind: 'agent', agentId: 'software-engineer' },
        origin: 'artifact-derivation',
        createdBy: 'planner',
        depth: 1,
        rootTaskId: task.id,
      });
      expect(byTitle['Add a test for the health route'].description).toContain('Why: The review said so.');
      // The planner can add the gate, and that is all it can do to it
      expect(byTitle['Check the new route for security issues']).toMatchObject({ highImpact: true, priority: 1 });

      // It was shown the run, the board and who could be assigned
      expect(plannerAsked).toHaveLength(1);
      expect(plannerAsked[0]).toContain('Review the health endpoint');
      expect(plannerAsked[0]).toContain('Done by: code-reviewer');
      expect(plannerAsked[0]).toContain('## Who can be assigned');
      expect(plannerAsked[0]).toContain('- code-reviewer:');
      expect(plannerAsked[0]).toContain('- team: the whole studio pipeline');
      // and it must answer in the shape the schema describes
      expect(plannerAsked[0]).toContain('"tasks"');

      // The derived work is real work: a person (or Autopilot) can run it
      asked.length = 0;
      await call('POST', `/api/board/tasks/${byTitle['Add a test for the health route'].id}/run`);
      await waitFor(byTitle['Add a test for the health route'].id, (t) => t.status === 'done');
      expect(asked[0]).toBe('SoftwareEngineerAgent');
    });

    it('adds nothing, and fails nothing, when the planner never answers in the shape asked for', async () => {
      await listen();
      store.saveSettings({ autoDerive: true });
      plannerSays = 'I think you should add some tests, maybe.';
      const task = await newTask({ assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      await call('POST', `/api/board/tasks/${task.id}/run`);
      await waitFor(task.id, (t) => t.status === 'done');
      // It is asked once, and once more with the problems quoted back; then the board gives up on it
      for (let i = 0; i < 200 && plannerAsked.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
      expect(plannerAsked).toHaveLength(2);
      expect(plannerAsked[1]).toContain('Your previous reply was rejected');
      await new Promise((r) => setTimeout(r, 100));
      expect(((await call('GET', '/api/board/tasks')).body.tasks as any[]).filter((t) => t.parentTaskId === task.id)).toEqual([]);
      expect((await call('GET', `/api/board/tasks/${task.id}`)).body.task.status).toBe('done');
    });

    it('is not asked at all when derivation is switched off', async () => {
      await listen();
      store.saveSettings({ autoDerive: false });
      const task = await newTask({ assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      await call('POST', `/api/board/tasks/${task.id}/run`);
      await waitFor(task.id, (t) => t.status === 'done');
      await new Promise((r) => setTimeout(r, 100));
      expect(plannerAsked).toEqual([]);
      expect(asked).not.toContain('TaskPlannerAgent');
    });
  });

  it('does not queue what an agent asked for when the run is stopped at the gate', async () => {
    await listen();
    during = async (agent) => {
      await invokeTool(boardCreateTaskTool, { title: 'Never queued', description: 'x' }, { agentName: agent } as never);
    };
    const task = await newTask({ assignee: { kind: 'agent', agentId: 'software-engineer' }, highImpact: true });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    // Nothing ran before the sign-off, so nothing was asked for; a veto then ends the run with nothing queued either
    await call('POST', `/api/board/tasks/${task.id}/decision`, { decision: 'REJECTED', justification: 'no' });
    await waitFor(task.id, (t) => t.status === 'failed');
    expect(((await call('GET', '/api/board/tasks')).body.tasks as any[]).filter((t) => t.parentTaskId === task.id)).toEqual([]);
  });

  it('still parks an assigned high-impact task at the gate before its agent starts', async () => {
    await listen();
    const task = await newTask({ assignee: { kind: 'agent', agentId: 'software-engineer' }, highImpact: true });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    expect(asked).toEqual([]);

    await call('POST', `/api/board/tasks/${task.id}/decision`, { decision: 'APPROVED', justification: 'ok' });
    await waitFor(task.id, (t) => t.status === 'done');
    expect(asked).toEqual(['SoftwareEngineerAgent']);
  });

  it('moves a task between Backlog and To Do, and puts it on the team when it is moved without an assignee', async () => {
    await listen();
    const task = await newTask();
    const moved = await call('PATCH', `/api/board/tasks/${task.id}`, { status: 'todo' });
    expect(moved.body.task).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    expect((await call('PATCH', `/api/board/tasks/${task.id}`, { status: 'backlog' })).body.task.status).toBe('backlog');
    expect((await call('PATCH', `/api/board/tasks/${task.id}`, { status: 'running' })).status).toBe(400);
  });

  it('rejects bad input with a 400 and an unknown task with a 404', async () => {
    await listen();
    expect((await call('POST', '/api/board/tasks', { title: 'No description' })).status).toBe(400);
    expect((await call('POST', '/api/board/tasks', { description: 'x', priority: 9 })).status).toBe(400);
    expect((await call('GET', '/api/board/tasks/TASK-NOPE')).status).toBe(404);
    expect((await call('POST', '/api/board/tasks/TASK-NOPE/run')).status).toBe(404);
    expect((await call('PUT', '/api/board/tasks/TASK-NOPE')).status).toBe(405);
  });

  it('imports a browser board once, and a second import changes nothing', async () => {
    await listen();
    const tasks = [
      { id: 'TASK-OLD1', title: 'Old one', description: 'From the browser', highImpact: false, targetDirectory: 'src', budgetUsd: 100, status: 'done', note: 'Finished', createdAt: '2026-09-01T00:00:00.000Z' },
      { id: 'TASK-OLD2', description: 'Was running', status: 'running' },
    ];
    expect((await call('POST', '/api/board/import', { tasks })).body).toEqual({ imported: 2, skipped: 0 });
    expect((await call('POST', '/api/board/import', { tasks })).body).toEqual({ imported: 0, skipped: 2 });
    const board = (await call('GET', '/api/board/tasks')).body.tasks;
    expect(board.find((t: any) => t.id === 'TASK-OLD1')).toMatchObject({ status: 'done', origin: 'import', createdAt: '2026-09-01T00:00:00.000Z' });
    expect(board.find((t: any) => t.id === 'TASK-OLD2').status).toBe('backlog');
    expect((await call('POST', '/api/board/import', { tasks: 'nope' })).status).toBe(400);
  });

  it('serves and validates the settings', async () => {
    await listen();
    expect((await call('GET', '/api/board/settings')).body.settings).toMatchObject({ autopilotEnabled: false, dailyBudgetUsd: 5, maxDepth: 2 });
    expect((await call('PUT', '/api/board/settings', { dailyBudgetUsd: 1.5 })).body.settings.dailyBudgetUsd).toBe(1.5);
    expect((await call('PUT', '/api/board/settings', { dailyBudgetUsd: -3 })).status).toBe(400);
  });

  it('still lets the initiative\'s own decision route settle a board task that waits at the gate', async () => {
    await listen();
    const task = await newTask({ highImpact: true });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    const decision = await fetch(`${base}/api/initiatives/${task.id}/decision`, {
      method: 'POST',
      headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'REJECTED', justification: 'not now' }),
    });
    expect(await decision.text()).toContain('REJECTED');
    expect((await waitFor(task.id, (t) => t.status === 'failed')).note).toContain('Vetoed');
  });
});
