import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { Alerts } from '../src/core/board/alerts.js';
import { FakeLauncher } from './support/fake_launcher.js';

const done = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done', usage: { totalTokens: 0 } };
const failed = { status: 'FAILED_EXECUTION', summary: 'gate failed' };
const suspended = { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'waiting', executiveBrief: { actionRequired: 'sign off' } };
const outage = () => ({ error: new Error('software-engineer failed: API 503 Service Unavailable') });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('work nobody is watching', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let autopilot: Autopilot;
  let alerts: Alerts;
  let clock: number;
  const logs: string[] = [];

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    logs.length = 0;
    alerts = new Alerts({ now: () => clock, log: () => undefined });
    board = new BoardService({ store, launcher, alerts, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    autopilot = new Autopilot({ board, store, launcher, alerts, now: () => clock, tickMs: 1e9, followUpMs: 1e9, log: (_l, m) => logs.push(m) });
    board.saveSettings({ autoDerive: false, autopilotEnabled: true });
  });
  afterEach(() => {
    autopilot.stop();
    store.close();
  });

  const todo = (extra: Record<string, unknown> = {}) => {
    clock += 1000;
    return board.create('godlion', { description: 'Do the thing', assignee: { kind: 'team' }, ...extra });
  };
  const tick = async () => {
    await autopilot.tick();
  };
  const finish = async (id: string, ending: Record<string, unknown> = { report: done }) => {
    launcher.finish(id, ending as never);
    await board.settled();
  };
  const raised = (kind: string) => alerts.recent().filter((a) => a.kind === kind && a.resolvedAt === null);

  describe('when the model provider fails a run', () => {
    it('puts the task back in To Do instead of failing it, and says why', async () => {
      const task = todo();
      await tick();
      await finish(task.id, outage());
      expect(board.get(task.id)).toMatchObject({ status: 'todo', note: expect.stringContaining('retry 1 of 2') });
      expect(store.runsOf(task.id)[0]).toMatchObject({ status: 'transient' });
    });

    it('does not count it as a failed run, so three outages do not switch Autopilot off', async () => {
      board.saveSettings({ maxAutoRetries: 10 });
      const t = todo();
      for (let i = 0; i < 3; i++) {
        await tick();
        await finish(t.id, outage());
        clock += 30 * MINUTE;
      }
      expect(autopilot.status()).toMatchObject({ enabled: true, failures: 0, providerFailures: 3 });
    });

    it('waits, longer each time, before it looks for work again', async () => {
      const task = todo();
      await tick();
      await finish(task.id, outage());
      await tick();
      expect(launcher.launched).toHaveLength(1);
      expect(autopilot.status().paused).toMatch(/provider failed 1 run.*about 1 min/);
      expect(autopilot.status().retryAt).toBe(new Date(clock + MINUTE).toISOString());

      clock += MINUTE;
      await tick();
      expect(launcher.launched).toHaveLength(2);
      await finish(task.id, outage());
      expect(autopilot.status().paused).toMatch(/about 2 min/);
    });

    it('runs the task again when the provider is back, and forgets the trouble when it completes', async () => {
      const task = todo();
      await tick();
      await finish(task.id, outage());
      clock += MINUTE;
      await tick();
      await finish(task.id);
      expect(board.get(task.id).status).toBe('done');
      expect(autopilot.status()).toMatchObject({ providerFailures: 0, retryAt: null, paused: null });
    });

    it('gives up on a task after maxAutoRetries, failing it with the provider\'s words', async () => {
      const task = todo();
      for (let i = 0; i < 3; i++) {
        await tick();
        await finish(task.id, outage());
        clock += 30 * MINUTE;
      }
      expect(board.get(task.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('503') });
      expect(store.countRunsEndedAs(task.id, 'transient')).toBe(3);
    });

    it('does not put back a task a person started: they are looking at the card', async () => {
      const task = todo();
      board.run(task.id, 'human');
      await finish(task.id, outage());
      expect(board.get(task.id).status).toBe('failed');
    });

    it('does not mistake a failed quality gate, or a loop that used up its model calls, for provider trouble', async () => {
      const a = todo({ description: 'A' });
      await tick();
      await finish(a.id, { report: failed });
      expect(board.get(a.id).status).toBe('failed');

      const b = todo({ description: 'B' });
      await tick();
      await finish(b.id, { error: new Error('software-engineer failed: Max number of llm calls (rate limit of 40) reached') });
      expect(board.get(b.id).status).toBe('failed');
      expect(autopilot.status()).toMatchObject({ failures: 2, providerFailures: 0 });
    });

    it('still switches itself off after three failures of the work, outages in between or not', async () => {
      for (let i = 0; i < 3; i++) {
        const t = todo({ description: `Job ${i}` });
        await tick();
        await finish(t.id, { report: failed });
      }
      expect(autopilot.status()).toMatchObject({ enabled: false, stoppedBecause: expect.stringContaining('3 failed runs') });
      expect(raised('autopilot_stopped')).toHaveLength(1);
      expect(raised('autopilot_stopped')[0].severity).toBe('critical');
    });

    it('switches itself off when the provider stays down, and says so', async () => {
      board.saveSettings({ maxAutoRetries: 10 });
      const t = todo();
      for (let i = 0; i < 6; i++) {
        await tick();
        await finish(t.id, outage());
        clock += 30 * MINUTE;
      }
      const status = autopilot.status();
      expect(status.enabled).toBe(false);
      expect(status.stoppedBecause).toMatch(/provider failed 6 runs in a row/);
      expect(raised('autopilot_stopped')).toHaveLength(1);
    });

    it('raises one alert when the trouble goes on, and clears it when a run goes through', async () => {
      board.saveSettings({ maxAutoRetries: 10 });
      const t = todo();
      for (let i = 0; i < 3; i++) {
        await tick();
        await finish(t.id, outage());
        clock += 30 * MINUTE;
      }
      expect(raised('provider_trouble')).toHaveLength(1);
      await tick();
      await finish(t.id);
      expect(raised('provider_trouble')).toHaveLength(0);
    });

    it('starts afresh when it is switched off and on again', async () => {
      const t = todo();
      await tick();
      await finish(t.id, outage());
      board.saveSettings({ autopilotEnabled: false });
      await tick();
      board.saveSettings({ autopilotEnabled: true });
      await tick();
      expect(autopilot.status()).toMatchObject({ providerFailures: 0, retryAt: null });
      expect(launcher.launched).toHaveLength(2);
    });

    it('retries nothing when maxAutoRetries is 0', async () => {
      board.saveSettings({ maxAutoRetries: 0 });
      const task = todo();
      await tick();
      await finish(task.id, outage());
      expect(board.get(task.id).status).toBe('failed');
    });
  });

  describe('after a restart', () => {
    /** A task Autopilot was running when its process died: claimed by a process that is gone, with its run still open. */
    const orphan = (trigger: 'autopilot' | 'human') => {
      const task = todo();
      store.claim(task.id, 'dead-process', clock);
      store.addRun({ taskId: task.id, rootTaskId: task.rootTaskId, initiativeId: task.id, mode: 'team', trigger, startedAt: clock });
      return task;
    };

    it('puts what Autopilot was running back in To Do, once, and says what the interrupted run left behind', async () => {
      const task = orphan('autopilot');
      expect(board.reconcile()).toBe(1);
      expect(board.get(task.id)).toMatchObject({ status: 'todo', note: expect.stringContaining('still in the workspace') });
      expect(store.runsOf(task.id)[0]).toMatchObject({ status: 'interrupted' });

      // It dies again: not a second time
      store.claim(task.id, 'dead-process', clock);
      store.addRun({ taskId: task.id, rootTaskId: task.rootTaskId, initiativeId: task.id, mode: 'team', trigger: 'autopilot', startedAt: clock });
      board.reconcile();
      expect(board.get(task.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('restart') });
    });

    it('leaves what a person started failed: it is theirs to run again', () => {
      const task = orphan('human');
      board.reconcile();
      expect(board.get(task.id).status).toBe('failed');
    });

    it('does not count it as a failure of the work', async () => {
      const task = orphan('autopilot');
      await tick();
      expect(board.get(task.id).status).not.toBe('failed');
      expect(autopilot.status().failures).toBe(0);
    });
  });

  describe('a run waiting at the Human Approval gate', () => {
    /** A run parked at the gate, as a person would find it. */
    const parked = async (extra: Record<string, unknown> = {}) => {
      const task = todo(extra);
      board.run(task.id, 'human');
      await finish(task.id, { report: suspended });
      return task;
    };

    it('reminds a person, and then again at the reminder interval, not at every look', async () => {
      const task = await parked();
      board.sweepApprovals();
      board.sweepApprovals();
      expect(raised('approval_waiting')).toHaveLength(1);
      expect(raised('approval_waiting')[0].title).toContain(task.id);

      clock += 59 * MINUTE;
      board.sweepApprovals();
      expect(alerts.recent().filter((a) => a.kind === 'approval_waiting')).toHaveLength(1);
      clock += MINUTE;
      board.sweepApprovals();
      expect(alerts.recent().filter((a) => a.kind === 'approval_waiting')).toHaveLength(2);
    });

    it('does not remind when the reminder is switched off', async () => {
      board.saveSettings({ approvalReminderMinutes: 0, approvalExpiryHours: 0 });
      await parked();
      board.sweepApprovals();
      expect(alerts.recent()).toEqual([]);
    });

    it('discards a run nobody decided in time, fails the task with that reason and tells a person', async () => {
      launcher.cancelAnswer = 'CANCELLED';
      const task = await parked();
      clock += 23 * HOUR;
      board.sweepApprovals();
      expect(board.get(task.id).status).toBe('awaiting_approval');

      clock += HOUR;
      board.sweepApprovals();
      expect(board.get(task.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('24 h') });
      expect(raised('approval_expired')).toHaveLength(1);
      expect(raised('approval_waiting')).toHaveLength(0);
      expect(launcher.held.has(task.id)).toBe(false);
    });

    it('never discards a run when expiry is switched off', async () => {
      board.saveSettings({ approvalExpiryHours: 0 });
      const task = await parked();
      clock += 30 * 24 * HOUR;
      board.sweepApprovals();
      expect(board.get(task.id).status).toBe('awaiting_approval');
    });

    it('lets the work behind it go on once it is discarded', async () => {
      launcher.cancelAnswer = 'CANCELLED';
      board.saveSettings({ maxPendingApprovals: 1 });
      await parked();
      const next = todo({ description: 'Behind the gate' });
      await tick();
      expect(autopilot.status().paused).toMatch(/waiting for your approval/);
      expect(launcher.launched).toHaveLength(1);

      clock += 24 * HOUR;
      await tick();
      expect(board.get(next.id).status).toBe('running');
    });

    it('is looked after even while Autopilot is off', async () => {
      launcher.cancelAnswer = 'CANCELLED';
      const task = await parked();
      board.saveSettings({ autopilotEnabled: false });
      clock += 25 * HOUR;
      await tick();
      expect(board.get(task.id).status).toBe('failed');
    });

    it('stays out of the way of a decision that arrives first', async () => {
      const task = await parked();
      board.decide(task.id, { decision: 'APPROVED' });
      board.sweepApprovals();
      expect(board.get(task.id).status).toBe('running');
    });

    it('says Autopilot is stalled when approvals fill up, once, and clears it when one is decided', async () => {
      board.saveSettings({ maxPendingApprovals: 1 });
      const task = await parked();
      todo({ description: 'Waiting behind it' });
      await tick();
      await tick();
      expect(raised('approvals_blocking')).toHaveLength(1);
      expect(raised('approvals_blocking')[0].severity).toBe('critical');
      expect(autopilot.status().alerts.map((a) => a.title)).toContain('Autopilot is stalled: runs are waiting for approval');

      board.decide(task.id, { decision: 'REJECTED' });
      await finish(task.id, { report: { status: 'REJECTED', summary: 'no' } });
      await tick();
      expect(raised('approvals_blocking')).toHaveLength(0);
    });
  });

  describe('the day\'s budget', () => {
    it('is raised once when it is used up, and cleared when the day is over', async () => {
      board.saveSettings({ dailyBudgetUsd: 1, usdPerMillionTokens: 1 });
      const first = todo({ description: 'Costly' });
      await tick();
      await finish(first.id, { report: { ...done, usage: { totalTokens: 2_000_000 } } });
      todo({ description: 'Next' });
      await tick();
      await tick();
      expect(raised('budget_exhausted')).toHaveLength(1);

      clock += 24 * HOUR;
      await tick();
      expect(raised('budget_exhausted')).toHaveLength(0);
    });
  });
});
