import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { Alerts } from '../src/core/board/alerts.js';
import type { GoalPlan } from '../src/core/app/handoffs.js';
import { FakeLauncher } from './support/fake_launcher.js';

const done = { status: 'EXECUTED_SUCCESSFULLY', summary: 'Built the invoice list.', usage: { totalTokens: 0 } };
const failed = { status: 'FAILED_EXECUTION', summary: 'The payment test failed.' };

type ProposedTask = GoalPlan['tasks'][number];
const proposed = (title: string, extra: Partial<ProposedTask> = {}): ProposedTask => ({
  title,
  description: `Do ${title} in src/billing.`,
  assignee: 'team',
  priority: 'normal',
  targetDirectory: '',
  highImpact: false,
  sourceArtifactIds: [],
  dedupKey: title.toLowerCase(),
  rationale: `The goal needs ${title}.`,
  ...extra,
});
const next = (tasks: ProposedTask[], progress = 'Making progress.', tokens = 0) => ({ plan: { verdict: 'continue' as const, progress, tasks }, totalTokens: tokens });
const verdict = (v: 'complete' | 'blocked', progress: string) => ({ plan: { verdict: v, progress, tasks: [] }, totalTokens: 0 });

describe('standing goals', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let autopilot: Autopilot;
  let alerts: Alerts;
  let clock: number;

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    alerts = new Alerts({ now: () => clock, log: () => undefined });
    board = new BoardService({ store, launcher, alerts, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    autopilot = new Autopilot({ board, store, launcher, alerts, now: () => clock, tickMs: 1e9, followUpMs: 1e9, log: () => undefined });
    board.saveSettings({ autoDerive: false, autopilotEnabled: true });
  });
  afterEach(() => {
    autopilot.stop();
    store.close();
  });

  const goal = (extra: Record<string, unknown> = {}) => {
    clock += 1000;
    return board.createGoal('godlion', { objective: 'Customers can pay their invoices.', successCriteria: 'Paying marks an invoice paid.', ...extra });
  };
  /** The goal planner answers with each of these in turn. */
  const planner = (...answers: Array<ReturnType<typeof next> | Error>) => {
    const queue = [...answers];
    launcher.goalPlanner = async () => {
      const answer = queue.shift();
      if (!answer) throw new Error('the planner was asked more often than the test expected');
      if (answer instanceof Error) throw answer;
      return answer;
    };
  };
  const tick = async () => {
    await autopilot.tick();
  };
  const finish = async (id: string, ending: Record<string, unknown> = { report: done }) => {
    launcher.finish(id, ending as never);
    await board.settled();
  };
  const raised = (kind: string) => alerts.recent().filter((a) => a.kind === kind && a.resolvedAt === null);

  describe('making one', () => {
    it('is a person\'s: it needs an objective, and has safe defaults', () => {
      expect(() => board.createGoal('godlion', {})).toThrow(/objective is required/);
      expect(() => board.createGoal('godlion', 'nope')).toThrow(/JSON object/);
      const g = goal();
      expect(g).toMatchObject({
        status: 'active',
        title: 'Customers can pay their invoices.',
        budgetUsd: 5,
        maxRounds: 10,
        rounds: 0,
        autoQueue: false,
        highImpact: false,
        priority: 1,
        spentUsd: 0,
        open: 0,
        done: 0,
        failed: 0,
      });
    });

    it('checks the limits it is given', () => {
      expect(() => goal({ budgetUsd: 0 })).toThrow(/budgetUsd/);
      expect(() => goal({ budgetUsd: 'lots' })).toThrow(/budgetUsd/);
      expect(() => goal({ maxRounds: 0 })).toThrow(/maxRounds/);
      expect(() => goal({ maxRounds: 2.5 })).toThrow(/maxRounds/);
      expect(() => goal({ priority: 7 })).toThrow(/priority/);
      expect(() => goal({ successCriteria: 5 })).toThrow(/successCriteria/);
    });

    it('shows on the board snapshot, for the application it belongs to', () => {
      const g = goal();
      expect(board.snapshot('godlion').goals.map((x) => x.id)).toEqual([g.id]);
      expect(board.snapshot('serafort').goals).toEqual([]);
    });
  });

  describe('when the board has nothing ready to run', () => {
    it('has the planner add the next tasks, to the Backlog unless the goal says to queue them', async () => {
      const g = goal();
      planner(next([proposed('Invoice list'), proposed('Pay button')], 'Nothing built yet.', 500_000));
      await tick();

      expect(launcher.goalAsked).toHaveLength(1);
      expect(launcher.goalAsked[0].prompt).toContain('Customers can pay their invoices.');
      expect(launcher.goalAsked[0].prompt).toContain('Paying marks an invoice paid.');
      const tasks = store.goalTasks(g.id);
      expect(tasks.map((t) => t.title)).toEqual(['Invoice list', 'Pay button']);
      expect(tasks).toSatisfy((all: typeof tasks) => all.every((t) => t.status === 'backlog' && t.origin === 'goal' && t.createdBy === 'goal-planner' && t.depth === 0 && t.rootTaskId === t.id && !t.autonomous));
      expect(board.getGoal(g.id)).toMatchObject({ rounds: 1, progress: 'Nothing built yet.', open: 2, spentUsd: 0.5 });
      expect(raised('goal_review')).toHaveLength(1);
      // Nothing started: a person has not moved them on
      expect(launcher.launched).toHaveLength(0);
    });

    it('queues what it adds in To Do, and Autopilot starts it at once, when the goal says so', async () => {
      const g = goal({ autoQueue: true });
      planner(next([proposed('Invoice list')]));
      await tick();
      expect(store.goalTasks(g.id)[0].status).toBe('todo');
      expect(raised('goal_review')).toHaveLength(0);

      await tick();
      expect(store.running().map((t) => t.title)).toEqual(['Invoice list']);
    });

    it('leaves a task with no assignee in the Backlog even when the goal queues work', async () => {
      const g = goal({ autoQueue: true });
      planner(next([proposed('Somebody should decide', { assignee: '' })]));
      await tick();
      expect(store.goalTasks(g.id)[0]).toMatchObject({ status: 'backlog', assignee: null });
    });

    it('does not plan while a task is ready to run, or while the goal still has work on the board', async () => {
      const g = goal();
      planner(next([proposed('First')]), next([proposed('Second')]));
      board.create('godlion', { description: 'A task a person queued', assignee: { kind: 'team' } });
      await tick();
      expect(launcher.goalAsked).toHaveLength(0);
      expect(store.running()).toHaveLength(1);
      await finish(store.running()[0].id);

      await tick();
      expect(launcher.goalAsked).toHaveLength(1);
      await tick();
      // Its first task waits in the Backlog for a person: the goal is not asked again
      expect(launcher.goalAsked).toHaveLength(1);
      expect(board.getGoal(g.id).open).toBe(1);
    });

    it('plans again once its tasks have finished, and shows the planner how they ended', async () => {
      const g = goal({ autoQueue: true });
      planner(next([proposed('Invoice list')]), next([proposed('Pay button')]));
      await tick();
      await tick();
      await finish(store.running()[0].id, { report: done });

      await tick();
      expect(launcher.goalAsked).toHaveLength(2);
      expect(launcher.goalAsked[1].prompt).toContain('[finished] Invoice list');
      expect(launcher.goalAsked[1].prompt).toContain('Built the invoice list.');
      expect(store.goalTasks(g.id).map((t) => t.title)).toEqual(['Invoice list', 'Pay button']);
      expect(board.getGoal(g.id).rounds).toBe(2);
    });

    it('does nothing when Autopilot is off', async () => {
      goal();
      planner(next([proposed('Invoice list')]));
      board.saveSettings({ autopilotEnabled: false });
      await tick();
      expect(launcher.goalAsked).toHaveLength(0);
    });

    it('plans one goal at a time, the one that has waited longest', async () => {
      const a = goal({ title: 'A' });
      const b = goal({ title: 'B' });
      planner(next([proposed('For A')]), next([proposed('For B')]));
      await tick();
      expect(store.goalTasks(a.id)).toHaveLength(1);
      expect(store.goalTasks(b.id)).toHaveLength(0);
      await tick();
      expect(store.goalTasks(b.id)).toHaveLength(1);
    });
  });

  describe('the safety of work nobody asked for', () => {
    it('never lifts the gate: what it adds is never autonomous, and is at least as careful as the goal', async () => {
      const g = goal({ autoQueue: true, highImpact: true, priority: 0 });
      planner(next([proposed('Touch auth', { highImpact: false, priority: 'high' })]));
      await tick();
      expect(store.goalTasks(g.id)[0]).toMatchObject({ autonomous: false, highImpact: true, priority: 0 });
    });

    it('lets the planner ask for more care, and for none that is not a real agent', async () => {
      const g = goal();
      planner(next([proposed('Careful one', { highImpact: true }), proposed('Imaginary', { assignee: 'wizard' })]));
      await tick();
      const tasks = store.goalTasks(g.id);
      expect(tasks.map((t) => [t.title, t.highImpact])).toEqual([['Careful one', true]]);
    });

    it('never asks for the same work twice, even finished or worded differently', async () => {
      const g = goal({ autoQueue: true });
      planner(next([proposed('Invoice list')]), next([proposed('INVOICE LIST!')]));
      await tick();
      await tick();
      await finish(store.running()[0].id);
      await tick();
      expect(store.goalTasks(g.id)).toHaveLength(1);
      // Nothing usable came of the round, so the goal asks a person instead of going round again
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', statusNote: expect.stringContaining('already on the board') });
    });

    it('adds no more tasks in a round than a run may', async () => {
      const g = goal();
      board.saveSettings({ maxTasksPerRun: 2 });
      planner(next([proposed('One'), proposed('Two'), proposed('Three')]));
      await tick();
      expect(store.goalTasks(g.id)).toHaveLength(2);
      expect(launcher.goalAsked[0].prompt).toContain('at most 2 task(s)');
    });

    it('counts what it makes toward the open tasks agents may leave behind', async () => {
      const g = goal();
      board.saveSettings({ maxOpenAgentTasks: 1 });
      planner(next([proposed('One'), proposed('Two')]));
      await tick();
      expect(store.goalTasks(g.id)).toHaveLength(1);
    });

    it('lets the work derived from a goal\'s task count toward the goal, and carry its care', async () => {
      const g = goal({ autoQueue: true, highImpact: true });
      board.saveSettings({ autoDerive: true });
      launcher.ungated.add('godlion');
      planner(next([proposed('Invoice list')]));
      launcher.planner = async () => ({
        plan: { reasoning: 'A gap.', tasks: [{ title: 'Fix the total', description: 'The total is off', rationale: 'Gate finding', assignee: 'team', priority: 'normal', targetDirectory: '', highImpact: false, sourceArtifactIds: [], dedupKey: 'fix-total' }] },
        totalTokens: 0,
      });
      await tick();
      // A high-impact task in a profile with no human gate is not started: a person runs it. Run it as one
      board.run(store.goalTasks(g.id)[0].id);
      await finish(store.goalTasks(g.id)[0].id);
      const derived = store.goalTasks(g.id).find((t) => t.title === 'Fix the total')!;
      expect(derived).toMatchObject({ goalId: g.id, origin: 'artifact-derivation', highImpact: true, depth: 1 });
      expect(board.getGoal(g.id).open).toBe(1);
    });
  });

  describe('how a goal ends, or stops to ask', () => {
    it('is complete when the planner says the criteria are met, and is not planned again', async () => {
      const g = goal();
      planner(verdict('complete', 'Paying marks an invoice paid; the test proves it.'));
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'complete', statusNote: expect.stringContaining('test proves it'), rounds: 1 });
      expect(raised('goal_complete')).toHaveLength(1);
      await tick();
      expect(launcher.goalAsked).toHaveLength(1);
    });

    it('is blocked, with the reason, when the planner says it needs a person', async () => {
      const g = goal();
      planner(verdict('blocked', 'I need the payment provider\'s test key.'));
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', statusNote: expect.stringContaining('test key') });
      expect(raised('goal_blocked')[0].title).toContain('needs you');
    });

    it('is blocked when the planner has no next step to offer', async () => {
      const g = goal();
      planner(next([]));
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', statusNote: expect.stringContaining('no usable next step') });
    });

    it('counts the planner\'s own turn toward its budget, and adds nothing when that turn used up what was left', async () => {
      const g = goal({ autoQueue: true, budgetUsd: 1 });
      board.saveSettings({ usdPerMillionTokens: 1 });
      planner(next([proposed('Invoice list')], 'Started.', 1_200_000));
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', open: 0, rounds: 1, statusNote: expect.stringContaining('on this planning round') });
      expect(board.getGoal(g.id).spentUsd).toBeCloseTo(1.2);
      expect(raised('goal_blocked')).toHaveLength(1);
    });

    it('does not start a task of a goal that has used its budget, and does not plan it again', async () => {
      const g = goal({ autoQueue: true, budgetUsd: 2 });
      planner(next([proposed('Invoice list')], 'Started.', 500_000));
      await tick();
      expect(store.goalTasks(g.id)[0].status).toBe('todo');
      // The goal costs more than expected before its task starts
      const spent = store.addRun({ taskId: `goal:${g.id}`, rootTaskId: `goal:${g.id}`, initiativeId: null, mode: 'planner', trigger: 'human', startedAt: clock });
      store.finishRun(spent, { status: 'completed', tokens: 0, costUsd: 2, finishedAt: clock });

      await tick();
      expect(launcher.launched).toHaveLength(0);
      expect(store.goalTasks(g.id).find((t) => t.title === 'Invoice list')!.status).toBe('todo');
    });

    it('carries on after the budget is raised and the goal resumed', async () => {
      const g = goal({ budgetUsd: 1 });
      store.updateGoal(g.id, { status: 'blocked', statusNote: 'The goal has used its budget' }, clock);
      board.updateGoal(g.id, { status: 'active', budgetUsd: 20 });
      planner(next([proposed('Invoice list')]));
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'active', open: 1, budgetUsd: 20 });
      expect(raised('goal_blocked')).toHaveLength(0);
    });

    it('stops at its number of planning rounds', async () => {
      const g = goal({ maxRounds: 1, autoQueue: true });
      planner(next([proposed('First')]), next([proposed('Second')]));
      await tick();
      await tick();
      await finish(store.running()[0].id);
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', statusNote: expect.stringContaining('1 planning rounds') });
      expect(launcher.goalAsked).toHaveLength(1);
    });

    it('stops, and asks a person, when its tasks keep failing', async () => {
      // Autopilot would switch itself off after three failed runs; this is about the goal's own rule
      autopilot.stop();
      autopilot = new Autopilot({ board, store, launcher, alerts, now: () => clock, tickMs: 1e9, followUpMs: 1e9, maxConsecutiveFailures: 10, log: () => undefined });
      const g = goal({ autoQueue: true });
      planner(next([proposed('One')]), next([proposed('Two')]), next([proposed('Three')]), next([proposed('Four')]));
      for (let i = 0; i < 3; i++) {
        await tick();
        await tick();
        await finish(store.running()[0].id, { report: failed });
      }
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', failed: 3, statusNote: expect.stringContaining('last 3 tasks') });
      expect(launcher.goalAsked).toHaveLength(3);
    });

    it('does not count failures that a finished task came after', async () => {
      const g = goal({ autoQueue: true });
      planner(next([proposed('One')]), next([proposed('Two')]), next([proposed('Three')]), next([proposed('Four')]));
      const endings = [failed, failed, done];
      for (const ending of endings) {
        await tick();
        await tick();
        await finish(store.running()[0].id, { report: ending });
      }
      await tick();
      expect(board.getGoal(g.id).status).toBe('active');
      expect(launcher.goalAsked).toHaveLength(4);
    });

    it('waits and tries again when the planner fails, and stops after three in a row', async () => {
      const g = goal();
      planner(new Error('goal planner failed: API 503'), new Error('goal planner failed: API 503'), new Error('goal planner failed: API 503'));
      await tick();
      expect(board.getGoal(g.id).status).toBe('active');
      // It does not try again at the very next look
      await tick();
      expect(launcher.goalAsked).toHaveLength(1);
      clock += 60_000;
      await tick();
      expect(launcher.goalAsked).toHaveLength(2);
      clock += 2 * 60_000;
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', statusNote: expect.stringContaining('failed 3 times in a row') });
    });

    it('forgets earlier planner failures once a round goes through', async () => {
      const g = goal();
      planner(new Error('boom'), next([proposed('One')]));
      await tick();
      clock += 60_000;
      await tick();
      expect(store.getGoal(g.id)).toMatchObject({ planFailures: 0, nextPlanAt: null });
    });

    it('is blocked, not retried for ever, in an application with no goal planner', async () => {
      const g = goal();
      launcher.goalPlanner = undefined;
      await tick();
      expect(board.getGoal(g.id)).toMatchObject({ status: 'blocked', statusNote: expect.stringContaining('no goal planner') });
    });
  });

  describe('what a person can do with one', () => {
    it('pauses it: nothing is planned for it, and its queued tasks are not started', async () => {
      const g = goal({ autoQueue: true });
      planner(next([proposed('Invoice list')]));
      await tick();
      board.updateGoal(g.id, { status: 'paused' });
      await tick();
      expect(launcher.launched).toHaveLength(0);
      expect(launcher.goalAsked).toHaveLength(1);

      board.updateGoal(g.id, { status: 'active' });
      await tick();
      expect(store.running().map((t) => t.title)).toEqual(['Invoice list']);
    });

    it('refuses a status that is not theirs to set', () => {
      const g = goal();
      expect(() => board.updateGoal(g.id, { status: 'complete' })).toThrow(/'active' or 'paused'/);
    });

    it('edits it, and a resume gives it a clean start', () => {
      const g = goal();
      store.updateGoal(g.id, { status: 'blocked', statusNote: 'stuck', planFailures: 2, nextPlanAt: clock + 1e6 }, clock);
      const edited = board.updateGoal(g.id, { title: 'Billing', successCriteria: 'It works', maxRounds: 20, status: 'active' });
      expect(edited).toMatchObject({ title: 'Billing', successCriteria: 'It works', maxRounds: 20, status: 'active' });
      expect(edited.statusNote).toBeUndefined();
      expect(store.getGoal(g.id)).toMatchObject({ planFailures: 0, nextPlanAt: null });
    });

    it('asks for the next step now, with Autopilot off, under the same limits', async () => {
      const g = goal();
      board.saveSettings({ autopilotEnabled: false });
      planner(next([proposed('Invoice list')]));
      const after = await board.planGoalNow(g.id);
      expect(after).toMatchObject({ rounds: 1, open: 1 });
      await expect(board.planGoalNow(g.id)).rejects.toThrow(/still has tasks on the board/);
    });

    it('is refused a plan for a goal that is not active, and says why a budget stops it', async () => {
      const g = goal({ budgetUsd: 1 });
      board.updateGoal(g.id, { status: 'paused' });
      await expect(board.planGoalNow(g.id)).rejects.toThrow(/paused is not planned/);
      board.updateGoal(g.id, { status: 'active' });
      const run = store.addRun({ taskId: `goal:${g.id}`, rootTaskId: `goal:${g.id}`, initiativeId: null, mode: 'planner', trigger: 'human', startedAt: clock });
      store.finishRun(run, { status: 'completed', tokens: 0, costUsd: 2, finishedAt: clock });
      await expect(board.planGoalNow(g.id)).rejects.toThrow(/used its budget/);
      expect(board.getGoal(g.id).status).toBe('blocked');
    });

    it('tells a person when the planner fails, instead of failing silently', async () => {
      const g = goal();
      planner(new Error('goal planner failed: API 503'));
      await expect(board.planGoalNow(g.id)).rejects.toThrow(/goal planner failed/);
    });

    it('deletes it: what waited in To Do for it goes back to the Backlog', async () => {
      const g = goal({ autoQueue: true });
      planner(next([proposed('Invoice list')]));
      await tick();
      const id = store.goalTasks(g.id)[0].id;
      board.removeGoal(g.id);
      expect(() => board.getGoal(g.id)).toThrow(/Unknown goal/);
      expect(board.get(id)).toMatchObject({ status: 'backlog' });
      expect(board.get(id).goalId).toBeUndefined();
    });

    it('is not found when it does not exist', () => {
      expect(() => board.getGoal('GOAL-NOPE')).toThrow(/Unknown goal/);
      expect(() => board.updateGoal('GOAL-NOPE', {})).toThrow(/Unknown goal/);
      expect(() => board.removeGoal('GOAL-NOPE')).toThrow(/Unknown goal/);
    });
  });

  describe('spending', () => {
    it('counts a planning turn toward the day, so the daily budget holds back goals too', async () => {
      goal();
      board.saveSettings({ dailyBudgetUsd: 1, usdPerMillionTokens: 1 });
      planner(next([proposed('Invoice list')], 'Started.', 1_500_000));
      await tick();
      expect(autopilot.status().spentTodayUsd).toBeCloseTo(1.5);
      expect(autopilot.status().paused).toMatch(/budget/);
      await tick();
      expect(launcher.goalAsked).toHaveLength(1);
    });
  });
});
