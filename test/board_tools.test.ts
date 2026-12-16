import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Context } from '@google/adk';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, useBoardService, getBoardService } from '../src/core/board/service.js';
import { boardCreateTaskTool, boardListTasksTool, BOARD_TOOLS } from '../src/core/board/tools.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';
import { listAppTools } from '../src/core/app/agent_setup.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { FakeLauncher } from './support/fake_launcher.js';

const as = (agentName: string) => ({ agentName }) as unknown as Context;
const done = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done', usage: { totalTokens: 0 } };
const suspended = { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'waiting', executiveBrief: { actionRequired: 'sign off' } };

describe('the board tools an agent uses', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  const logs: string[] = [];

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store, launcher, artifactsOf: async () => [], log: (_l, m) => logs.push(m) });
    useBoardService(board);
    logs.length = 0;
  });
  afterEach(() => {
    useBoardService(undefined);
    store.close();
  });

  /** A board task that is running, the way a run of it would be. */
  const running = (extra: Record<string, unknown> = {}) => {
    const task = board.create('godlion', { description: 'Review the health endpoint', assignee: { kind: 'team' }, ...extra });
    board.run(task.id);
    return task;
  };
  /** Calls a tool as `agent` from inside a run of `taskId`. */
  const call = (tool: typeof boardCreateTaskTool | typeof boardListTasksTool, args: Record<string, unknown>, taskId: string | undefined, agent = 'CodeReviewerAgent') =>
    runInScope({ initiativeId: taskId }, () => invokeTool(tool, args, as(agent))) as Promise<any>;
  const ask = (taskId: string, extra: Record<string, unknown> = {}, agent?: string) =>
    call(boardCreateTaskTool, { title: 'Fix the flaky health test', description: 'test/health.test.ts fails one run in five', ...extra }, taskId, agent);
  const finish = async (id: string, report: Record<string, unknown> = done) => {
    launcher.finish(id, { report: report as never });
    await board.settled();
  };

  describe('what they are', () => {
    it('are tools any agent definition may list, and none can write a file', () => {
      const names = BOARD_TOOLS.map((t) => (t as unknown as { name: string }).name);
      expect(names).toEqual(['board_list_tasks', 'board_get_task', 'board_create_task', 'board_list_agents']);
      const known = listAppTools().map((t) => t.name);
      for (const name of names) expect(known).toContain(name);
    });

    it('say that adding a task works only inside a task of the board; looking at the board works anywhere there is one', async () => {
      // No run at all: nothing to attach a new task to, but the board can still be read (chat and the assistant do)
      expect(await call(boardCreateTaskTool, { title: 't', description: 'd' }, undefined)).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/not a task on the board/) });
      expect(await call(boardListTasksTool, {}, undefined)).toMatchObject({ status: 'SUCCESS' });
      // A run whose initiative is no board task (a scheduled firing)
      expect(await call(boardCreateTaskTool, { title: 't', description: 'd' }, 'sch-123-abc')).toMatchObject({ status: 'REFUSED', reason: expect.stringMatching(/not a task on the board/) });
      // No board on this server
      useBoardService(undefined);
      expect(getBoardService()).toBeUndefined();
      expect(await call(boardCreateTaskTool, { title: 't', description: 'd' }, 'TASK-X')).toMatchObject({ status: 'ERROR' });
      expect(await call(boardListTasksTool, {}, undefined)).toMatchObject({ status: 'ERROR' });
    });
  });

  describe('asking for a follow-up task', () => {
    it('queues nothing at once: the board only gets it when the run ends well', async () => {
      const task = running();
      const reply = await ask(task.id, { assignee: 'software-engineer', priority: 'normal', dedupKey: 'flaky health test' });
      expect(reply).toMatchObject({ status: 'QUEUED', assignedTo: 'software-engineer' });
      // Held: still only the task that is running
      expect(store.list()).toHaveLength(1);

      await finish(task.id);
      const tasks = store.list();
      expect(tasks).toHaveLength(2);
      const child = tasks.find((t) => t.id !== task.id)!;
      expect(child).toMatchObject({
        title: 'Fix the flaky health test',
        status: 'todo',
        assignee: { kind: 'agent', agentId: 'software-engineer' },
        origin: 'agent',
        createdBy: 'agent:CodeReviewerAgent',
        parentTaskId: task.id,
        rootTaskId: task.id,
        depth: 1,
        autonomous: false,
        app: 'godlion',
      });
      // It points at the run that asked for it
      expect(child.createdByRunId).toBe(store.runsOf(task.id)[0].id);
      expect(logs.some((m) => /added 1 task/.test(m))).toBe(true);
    });

    it('puts it in the Backlog when it names nobody, and on the team when it says so', async () => {
      const task = running();
      await ask(task.id, { title: 'For a person to place', dedupKey: 'a' });
      await ask(task.id, { title: 'For the team', assignee: 'team', dedupKey: 'b' });
      await finish(task.id);
      const byTitle = Object.fromEntries(store.list().map((t) => [t.title, t]));
      expect(byTitle['For a person to place']).toMatchObject({ status: 'backlog', assignee: null });
      expect(byTitle['For the team']).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    });

    it('is also kept when the run ends in a failed quality gate, which is when a reviewer has the most to say', async () => {
      const task = running();
      await ask(task.id);
      await finish(task.id, { status: 'FAILED_EXECUTION', summary: 'gate failed' });
      expect(store.list()).toHaveLength(2);
    });

    it('is dropped when the run parks at the Co-CEO gate, is vetoed, is stopped or breaks', async () => {
      for (const ending of ['suspended', 'rejected', 'stopped', 'error'] as const) {
        const task = running();
        await ask(task.id, { title: `Asked in a ${ending} run` });
        if (ending === 'suspended') launcher.finish(task.id, { report: suspended as never });
        else if (ending === 'rejected') {
          // A vetoed run is one that was resumed with a rejection
          launcher.finish(task.id, { report: suspended as never });
          await board.settled();
          board.decide(task.id, { decision: 'REJECTED' });
          await ask(task.id, { title: `Asked in a ${ending} run` });
          launcher.finish(task.id, { report: { status: 'REJECTED', summary: 'no' } as never });
        } else if (ending === 'stopped') {
          board.cancel(task.id);
          launcher.finish(task.id, { error: new RunCancelledError() });
        } else launcher.finish(task.id, { error: new Error('model unreachable') });
        await board.settled();
        expect(store.list().filter((t) => t.title.startsWith('Asked in a')), ending).toEqual([]);
        // clear the board for the next round
        for (const t of store.list()) store.remove(t.id);
        launcher.held.clear();
      }
    });

    it('is dropped when the stop is never reported and the card is released instead', async () => {
      const task = running();
      await ask(task.id);
      launcher.cancelAnswer = 'none';
      board.cancel(task.id);
      expect(store.list()).toHaveLength(1);
      launcher.finish(task.id, { report: done as never });
      await board.settled();
      expect(store.list()).toHaveLength(1);
    });

    it('is refused once the task is no longer running, so a late call cannot add work', async () => {
      const task = running();
      await finish(task.id);
      expect(await ask(task.id)).toMatchObject({ status: 'REFUSED', reason: expect.stringMatching(/not a task on the board/) });
    });
  });

  describe('the limits, which the agent is told about so it can adjust', () => {
    it('refuses an agent that does not exist, and names the ones that do', async () => {
      const task = running();
      expect(await ask(task.id, { assignee: 'ceo' })).toMatchObject({ status: 'REFUSED', reason: expect.stringContaining('code-reviewer, software-engineer') });
    });

    it('accepts a task asked for twice in one run once', async () => {
      const task = running();
      expect((await ask(task.id)).status).toBe('QUEUED');
      expect(await ask(task.id)).toMatchObject({ status: 'REFUSED', reason: 'You already asked for this task in this run.' });
      await finish(task.id);
      expect(store.list()).toHaveLength(2);
    });

    it('stops at the number of tasks a run may add', async () => {
      const task = running();
      for (const n of [1, 2, 3]) expect((await ask(task.id, { title: `Task ${n}`, dedupKey: `k${n}` })).status).toBe('QUEUED');
      expect(await ask(task.id, { title: 'Task 4', dedupKey: 'k4' })).toMatchObject({ status: 'REFUSED', reason: expect.stringMatching(/at most 3 task/) });
      await finish(task.id);
      expect(store.list()).toHaveLength(4);
    });

    it('refuses work already on the board, open anywhere in the application or anywhere in this tree', async () => {
      const first = running();
      await ask(first.id, { assignee: 'team', dedupKey: 'flaky' });
      await finish(first.id);
      const queued = store.list().find((t) => t.id !== first.id)!;

      // The same work asked for by a different task's run is already on the board
      const second = running({ description: 'Another task' });
      expect(await ask(second.id, { assignee: 'team', dedupKey: 'flaky' })).toMatchObject({ status: 'REFUSED', reason: expect.stringContaining(queued.id) });
      await finish(second.id);

      // Once that work is finished it may be asked for again by another tree, but not by the tree that did it
      store.update(queued.id, { status: 'done' }, 1);
      const third = running({ description: 'A third task' });
      expect((await ask(third.id, { assignee: 'team', dedupKey: 'flaky' })).status).toBe('QUEUED');
      await finish(third.id);
      store.update(first.id, { status: 'running' }, 1);
      expect(await ask(first.id, { assignee: 'team', dedupKey: 'flaky' })).toMatchObject({ status: 'REFUSED', reason: expect.stringContaining('already on the board') });
    });

    it('stops at the depth limit, so work cannot recurse without end', async () => {
      const root = running();
      await ask(root.id, { assignee: 'team', dedupKey: 'level1' });
      await finish(root.id);
      const level1 = store.list().find((t) => t.depth === 1)!;

      board.run(level1.id);
      await ask(level1.id, { title: 'Level two', assignee: 'team', dedupKey: 'level2' }, 'SoftwareEngineerAgent');
      await finish(level1.id);
      const level2 = store.list().find((t) => t.depth === 2)!;
      expect(level2).toMatchObject({ parentTaskId: level1.id, rootTaskId: root.id, createdBy: 'agent:SoftwareEngineerAgent' });

      board.run(level2.id);
      expect(await ask(level2.id, { title: 'Level three', assignee: 'team', dedupKey: 'level3' })).toMatchObject({
        status: 'REFUSED',
        reason: expect.stringMatching(/at most 2 level\(s\) deep/),
      });
      await finish(level2.id);
      expect(store.list().filter((t) => t.depth === 3)).toEqual([]);
    });

    it('stops when the tree of tasks has used its budget', async () => {
      const task = running();
      const run = store.addRun({ taskId: task.id, rootTaskId: task.rootTaskId, initiativeId: task.id, mode: 'team', trigger: 'human', startedAt: 1 });
      store.finishRun(run, { status: 'completed', tokens: 1, costUsd: 10, finishedAt: 2 });
      expect(await ask(task.id)).toMatchObject({ status: 'REFUSED', reason: expect.stringMatching(/\$10 budget/) });
    });

    it('stops when agents already have too many open tasks, a limit a person can change', async () => {
      const task = running();
      board.saveSettings({ maxOpenAgentTasks: 1 });
      expect((await ask(task.id, { dedupKey: 'one' })).status).toBe('QUEUED');
      expect(await ask(task.id, { title: 'Second', dedupKey: 'two' })).toMatchObject({ status: 'REFUSED', reason: expect.stringMatching(/limit is 1/) });
    });

    it('checks again when the run ends, because the board may have changed meanwhile', async () => {
      const task = running();
      await ask(task.id, { title: 'One', dedupKey: 'one' });
      await ask(task.id, { title: 'Two', dedupKey: 'two' });
      // A person tightens the limit while the agent is still working
      board.saveSettings({ maxTasksPerRun: 1 });
      await finish(task.id);
      expect(store.list().filter((t) => t.origin === 'agent')).toHaveLength(1);
      expect(logs.some((m) => /was not added/.test(m))).toBe(true);
    });
  });

  describe('what an agent may not do to the care taken', () => {
    it('cannot lower the gate: a task made by a gated task is gated, and one that asks for the gate has it', async () => {
      const gated = running({ highImpact: true });
      launcher.finish(gated.id, { report: suspended as never });
      await board.settled();
      board.decide(gated.id, { decision: 'APPROVED' });
      await ask(gated.id, { highImpact: false, dedupKey: 'g' });
      await finish(gated.id);
      expect(store.list().find((t) => t.parentTaskId === gated.id)?.highImpact).toBe(true);

      const plain = running({ description: 'A plain task' });
      await ask(plain.id, { highImpact: true, title: 'Careful work', dedupKey: 'c' });
      await ask(plain.id, { title: 'Ordinary work', dedupKey: 'o' });
      await finish(plain.id);
      const kids = store.list().filter((t) => t.parentTaskId === plain.id);
      expect(kids.find((t) => t.title === 'Careful work')?.highImpact).toBe(true);
      expect(kids.find((t) => t.title === 'Ordinary work')?.highImpact).toBe(false);
    });

    it('cannot pass on the operator\'s waiver of the gate, and the initiative it makes carries none', async () => {
      const task = running({ autonomous: true });
      await ask(task.id, { assignee: 'team' });
      await finish(task.id);
      const child = store.list().find((t) => t.parentTaskId === task.id)!;
      expect(child.autonomous).toBe(false);
      board.run(child.id);
      expect(launcher.launched.at(-1)!.initiative.autonomousDelegation).toBeUndefined();
      expect(launcher.launched.at(-1)!.initiative.requestedBy).toBe('agent:CodeReviewerAgent');
    });

    it('cannot raise the budget, priority or workspace of what it makes', async () => {
      const task = running({ workspaceRoot: '/work/repo', budgetUsd: 300, priority: 0 });
      await ask(task.id, { priority: 'high', targetDirectory: 'test' });
      await finish(task.id);
      expect(store.list().find((t) => t.parentTaskId === task.id)).toMatchObject({ budgetUsd: 300, priority: 0, workspaceRoot: '/work/repo', targetDirectory: 'test' });
    });
  });

  describe('looking at the board', () => {
    it('shows the task\'s own tree and what is ready, without anything a run has no need of', async () => {
      const root = running();
      await ask(root.id, { assignee: 'team', dedupKey: 'child' });
      await finish(root.id);
      const other = board.create('godlion', { description: 'Unrelated and ready', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      board.create('serafort', { description: 'Another application' });

      const child = store.list().find((t) => t.parentTaskId === root.id)!;
      // Looked at from the follow-up's own run: it sees where it came from
      board.run(child.id);
      const view = await call(boardListTasksTool, {}, child.id);
      expect(view.status).toBe('SUCCESS');
      expect(view.currentTask).toBe(child.id);
      expect(view.tree.map((t: { id: string }) => t.id)).toEqual([root.id, child.id]);
      expect(view.tree[0]).toMatchObject({ depth: 0, parent: null, origin: 'human', status: 'done' });
      expect(view.tree[1]).toMatchObject({ depth: 1, parent: root.id, origin: 'agent', assignee: 'team', status: 'running' });
      // Ready to be picked up: what is in To Do in this application (not the task it is on, which is running), and nothing of another's
      expect(view.ready.map((t: { id: string }) => t.id)).toEqual([other.id]);
      expect(JSON.stringify(view)).not.toContain('description');
      expect(JSON.stringify(view)).not.toContain('Another application');
    });

    it('is capped', async () => {
      const root = running();
      for (let i = 0; i < 5; i++) board.create('godlion', { description: `Ready ${i}`, assignee: { kind: 'team' } });
      const view = await call(boardListTasksTool, { limit: 2 }, root.id);
      expect(view.ready).toHaveLength(2);
    });
  });
});
