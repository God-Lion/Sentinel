import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { FakeLauncher } from './support/fake_launcher.js';

const done = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done', usage: { totalTokens: 0 } };
const failed = { status: 'FAILED_EXECUTION', summary: 'gate failed' };
const suspended = { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'waiting', executiveBrief: { actionRequired: 'sign off' } };

describe('Autopilot', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let autopilot: Autopilot;
  let clock: number;
  const logs: string[] = [];

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    // Mid-morning, local time, so "today" is unambiguous
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    logs.length = 0;
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    autopilot = new Autopilot({
      board,
      store,
      launcher,
      now: () => clock,
      tickMs: 1e9,
      // Only the test decides when it looks for work
      followUpMs: 1e9,
      log: (_l, m) => logs.push(m),
    });
    // Planner off: these tests are about picking work, not deriving it
    board.saveSettings({ autoDerive: false });
  });
  afterEach(() => {
    autopilot.stop();
    store.close();
  });

  /** A task ready to be picked up. Each is a second newer than the last, so which is the oldest is never a coin toss. */
  const todo = (extra: Record<string, unknown> = {}) => {
    clock += 1000;
    return board.create('godlion', { description: 'Do the thing', assignee: { kind: 'team' }, ...extra });
  };
  const on = (patch: Record<string, unknown> = {}) => board.saveSettings({ autopilotEnabled: true, ...patch });
  /** Looks for work, as the clock would. */
  const tick = async () => {
    await autopilot.tick();
  };
  /** Ends the run Autopilot started, however the test says. */
  const finish = async (id: string, ending: Record<string, unknown> = { report: done }) => {
    launcher.finish(id, ending as never);
    await board.settled();
  };

  describe('being off', () => {
    it('starts nothing unless it has been switched on, and says nothing is wrong', async () => {
      todo();
      await tick();
      expect(store.running()).toEqual([]);
      expect(autopilot.status()).toMatchObject({ enabled: false, paused: null, current: null });
    });

    it('does not touch what is in the Backlog, only what is assigned and ready', async () => {
      on();
      board.create('godlion', { description: 'An idea nobody has taken' });
      await tick();
      expect(store.running()).toEqual([]);
    });
  });

  describe('picking work', () => {
    it('starts the best ready task: highest priority first, then the shallowest, then the oldest', async () => {
      on();
      clock += 1000;
      const old = todo({ title: 'Old', priority: 1 });
      clock += 1000;
      const urgent = todo({ title: 'Urgent', priority: 2 });
      clock += 1000;
      const newer = todo({ title: 'Newer', priority: 1 });

      await tick();
      expect(store.running().map((t) => t.id)).toEqual([urgent.id]);
      await finish(urgent.id);
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([old.id]);
      await finish(old.id);
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([newer.id]);
    });

    it('prefers what a person queued to what an agent derived at the same priority', async () => {
      on();
      const root = todo({ title: 'Root', priority: 1 });
      store.insert(
        { ...store.get(root.id)!, id: 'TASK-DERIVED', title: 'Derived', depth: 1, parentTaskId: root.id, rootTaskId: root.id, origin: 'artifact-derivation', fingerprint: 'f', status: 'todo', startedAt: null } as never,
        clock - 5000
      );
      store.update(root.id, { status: 'backlog' }, clock);
      const human = todo({ title: 'Human', priority: 1 });
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([human.id]);
    });

    it('starts one task at a time, and a second look while it runs changes nothing', async () => {
      on();
      const a = todo({ title: 'A' });
      const b = todo({ title: 'B' });
      await tick();
      await tick();
      expect(store.running()).toHaveLength(1);
      expect(launcher.launched).toHaveLength(1);
      expect(autopilot.status()).toMatchObject({ current: a.id, paused: 'A task is running.' });
      await finish(a.id);
      expect(autopilot.status().current).toBeNull();
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([b.id]);
    });

    it('records its runs as Autopilot\'s, so a person can tell them from their own', async () => {
      on();
      const task = todo();
      await tick();
      await finish(task.id);
      expect(store.runsOf(task.id)[0]).toMatchObject({ trigger: 'autopilot', status: 'completed' });
    });

    it('does not run what is no longer ready: a task a person moved back to the Backlog is left alone', async () => {
      on();
      const task = todo();
      board.update(task.id, { status: 'backlog' });
      await tick();
      expect(store.running()).toEqual([]);
    });
  });

  describe('waiting', () => {
    it('waits while anything else is running, from the board or not', async () => {
      on();
      todo();
      launcher.others = 1;
      await tick();
      expect(store.running()).toEqual([]);
      expect(autopilot.status().paused).toBe('Another run is in progress.');
      launcher.others = 0;
      await tick();
      expect(store.running()).toHaveLength(1);
    });

    it('waits while a task a person started is running', async () => {
      on();
      const mine = todo({ title: 'Mine' });
      const next = todo({ title: 'Next' });
      board.run(mine.id);
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([mine.id]);
      expect(launcher.launched).toHaveLength(1);
      await finish(mine.id);
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([next.id]);
    });

    it('waits while the planner is reading a finished run, so what it proposes is seen first', async () => {
      on({ autoDerive: true });
      let release!: () => void;
      launcher.planner = () =>
        new Promise((resolve) => {
          release = () => resolve({ plan: { reasoning: 'None needed.', tasks: [] }, totalTokens: 0 });
        });
      const first = todo({ title: 'First' });
      todo({ title: 'Second' });
      await tick();
      launcher.finish(first.id, { report: done as never });
      await new Promise((r) => setTimeout(r, 20));
      expect(board.planning).toBe(true);
      await tick();
      expect(autopilot.status().paused).toBe('The planner is reading a finished run.');
      expect(store.running()).toEqual([]);
      release();
      await board.settled();
      await tick();
      expect(store.running()).toHaveLength(1);
    });

    it('leaves a run parked at the gate alone, moves on, and stops at the number of approvals it will let wait', async () => {
      on({ maxPendingApprovals: 2 });
      const risky = ['One', 'Two', 'Three'].map((title) => todo({ title, highImpact: true }));
      const plain = todo({ title: 'Plain', priority: 0 });

      await tick();
      await finish(risky[0].id, { report: suspended });
      expect(store.get(risky[0].id)!.status).toBe('awaiting_approval');
      await tick();
      await finish(risky[1].id, { report: suspended });
      // Two are waiting: that is the limit, so nothing more is started, even though work is ready
      await tick();
      expect(store.running()).toEqual([]);
      expect(autopilot.status().paused).toMatch(/2 task\(s\) are waiting for your approval \(the limit is 2\)/);

      // A person decides one: Autopilot carries on
      board.decide(risky[0].id, { decision: 'APPROVED' });
      await finish(risky[0].id);
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([risky[2].id]);
      expect(plain.status).toBe('todo');
    });

    it('never approves anything itself', async () => {
      on();
      const risky = todo({ highImpact: true });
      await tick();
      await finish(risky.id, { report: suspended });
      for (let i = 0; i < 3; i++) await tick();
      expect(store.get(risky.id)!.status).toBe('awaiting_approval');
      expect(launcher.launched.every((l) => l.decision === undefined)).toBe(true);
    });
  });

  describe('spending', () => {
    it('stops for the day when the daily budget is used, and starts again tomorrow', async () => {
      on({ dailyBudgetUsd: 2, usdPerMillionTokens: 1 });
      const a = todo({ title: 'A' });
      const b = todo({ title: 'B' });
      await tick();
      await finish(a.id, { report: { ...done, usage: { totalTokens: 2_500_000 } } });
      expect(autopilot.status()).toMatchObject({ spentTodayUsd: 2.5, dailyBudgetUsd: 2 });

      await tick();
      expect(store.running()).toEqual([]);
      expect(autopilot.status().paused).toMatch(/Today's budget of \$2 is used up/);

      // The next morning
      clock = new Date(2026, 9, 2, 8, 0, 0).getTime();
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([b.id]);
      expect(autopilot.status().spentTodayUsd).toBe(0);
    });

    it('goes on after a person adds to today\'s budget, which is back to the setting tomorrow', async () => {
      on({ dailyBudgetUsd: 2, usdPerMillionTokens: 1 });
      const a = todo({ title: 'A' });
      const b = todo({ title: 'B' });
      await tick();
      await finish(a.id, { report: { ...done, usage: { totalTokens: 2_500_000 } } });
      await tick();
      expect(store.running()).toEqual([]);

      expect(() => board.extendBudget({ amountUsd: 0 })).toThrow(/above 0/);
      board.extendBudget({ amountUsd: 5 });
      expect(autopilot.status()).toMatchObject({ spentTodayUsd: 2.5, dailyBudgetUsd: 7, budgetExtraUsd: 5 });
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([b.id]);

      // The extension was for today only
      clock = new Date(2026, 9, 2, 8, 0, 0).getTime();
      expect(autopilot.status()).toMatchObject({ dailyBudgetUsd: 2, budgetExtraUsd: 0 });
    });

    it('goes on after a person resets today\'s spending, without losing the history', async () => {
      on({ dailyBudgetUsd: 2, usdPerMillionTokens: 1 });
      const a = todo({ title: 'A' });
      const b = todo({ title: 'B' });
      await tick();
      await finish(a.id, { report: { ...done, usage: { totalTokens: 2_500_000 } } });
      await tick();
      expect(store.running()).toEqual([]);

      clock += 1000;
      board.resetSpending();
      expect(autopilot.status()).toMatchObject({ spentTodayUsd: 0, dailyBudgetUsd: 2 });
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([b.id]);
      // The finished run still has its cost
      expect(store.spentByTree(a.id)).toBe(2.5);
    });

    it('puts every limit back to its default but leaves the switch alone', () => {
      on({ dailyBudgetUsd: 99, maxDepth: 7 });
      board.resetSettings();
      expect(board.settings()).toMatchObject({ autopilotEnabled: true, dailyBudgetUsd: 5, maxDepth: 2 });
    });

    it('counts what a person ran and what the planner spent toward the day', async () => {
      on({ dailyBudgetUsd: 1 });
      const mine = todo({ title: 'Mine' });
      todo({ title: 'Waiting' });
      board.run(mine.id);
      await finish(mine.id, { report: { ...done, usage: { totalTokens: 1_500_000 } } });
      await tick();
      expect(store.running()).toEqual([]);
      expect(autopilot.status().paused).toMatch(/budget of \$1 is used up/);
    });

    it('skips a task whose whole line of work has used its budget, and starts the next one', async () => {
      on({ treeBudgetUsd: 3 });
      const spent = todo({ title: 'Spent line' });
      const run = store.addRun({ taskId: spent.id, rootTaskId: spent.id, initiativeId: spent.id, mode: 'team', trigger: 'human', startedAt: clock - 100 });
      store.finishRun(run, { status: 'completed', tokens: 1, costUsd: 3, finishedAt: clock - 50 });
      const fresh = todo({ title: 'Fresh line', priority: 0 });
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([fresh.id]);
      expect(logs.some((m) => /will not start 'Spent line'.*\$3 budget/.test(m))).toBe(true);
    });
  });

  describe('a profile with no human gate', () => {
    it('does not start a high-impact task there, because nobody would sign it off, and does start the rest', async () => {
      on();
      launcher.ungated.add('godlion');
      const risky = todo({ title: 'Risky', highImpact: true, priority: 2 });
      const plain = todo({ title: 'Plain', priority: 1 });
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([plain.id]);
      expect(store.get(risky.id)!.status).toBe('todo');
      expect(logs.filter((m) => /will not start 'Risky'.*no human gate/.test(m))).toHaveLength(1);
      await finish(plain.id);
      await tick();
      // Said once, not every time
      expect(logs.filter((m) => /will not start 'Risky'/.test(m))).toHaveLength(1);
      expect(store.running()).toEqual([]);
    });

    it('does start it in a profile that has a gate, where it will park for a decision', async () => {
      on();
      const risky = todo({ highImpact: true });
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([risky.id]);
    });
  });

  describe('failures', () => {
    it('switches itself off after three failed runs in a row, and says why', async () => {
      on();
      const tasks = [1, 2, 3, 4].map((n) => todo({ title: `Task ${n}` }));
      for (let i = 0; i < 3; i++) {
        await tick();
        const running = store.running()[0];
        await finish(running.id, { report: failed });
      }
      expect(store.settings().autopilotEnabled).toBe(false);
      expect(autopilot.status()).toMatchObject({ enabled: false, stoppedBecause: expect.stringMatching(/after 3 failed runs in a row/), failures: 3 });
      await tick();
      expect(store.running()).toEqual([]);
      expect(store.get(tasks[3].id)!.status).toBe('todo');
    });

    it('starts counting again once it is switched back on', async () => {
      on();
      for (let n = 1; n <= 4; n++) todo({ title: `Task ${n}` });
      for (let i = 0; i < 3; i++) {
        await tick();
        await finish(store.running()[0].id, { report: failed });
      }
      expect(store.settings().autopilotEnabled).toBe(false);
      on();
      await tick();
      expect(autopilot.status()).toMatchObject({ enabled: true, failures: 0, stoppedBecause: null });
      expect(store.running()).toHaveLength(1);
    });

    it('is not put off by a success in between', async () => {
      on();
      for (let n = 1; n <= 5; n++) todo({ title: `Task ${n}` });
      for (const ending of [failed, failed, done, failed, failed]) {
        await tick();
        await finish(store.running()[0].id, { report: ending });
      }
      expect(store.settings().autopilotEnabled).toBe(true);
      expect(autopilot.status().failures).toBe(2);
    });

    it('does not count a run parked at the gate, a veto, a stop, or a failure of a run a person started', async () => {
      on();
      const gated = todo({ title: 'Gated', highImpact: true });
      const stopped = todo({ title: 'Stopped' });
      for (let n = 1; n <= 3; n++) todo({ title: `More ${n}` });

      await tick();
      await finish(gated.id, { report: suspended });
      board.decide(gated.id, { decision: 'REJECTED' });
      await finish(gated.id, { report: { status: 'REJECTED', summary: 'no' } });

      await tick();
      expect(store.running().map((t) => t.id)).toEqual([stopped.id]);
      board.cancel(stopped.id);
      await finish(stopped.id, { error: new RunCancelledError() });

      // A person's own failing run
      const mine = todo({ title: 'Mine' });
      board.run(mine.id);
      await finish(mine.id, { report: failed });

      expect(autopilot.status().failures).toBe(0);
      expect(store.settings().autopilotEnabled).toBe(true);
    });

    it('counts an error that broke the run as a failure', async () => {
      on({});
      const a = todo({ title: 'A' });
      await tick();
      await finish(a.id, { error: new Error('model unreachable') });
      expect(autopilot.status().failures).toBe(1);
    });

    it('fails a task the application refuses to start, with the reason, instead of retrying it forever and starving the rest', async () => {
      on();
      const bad = todo({ title: 'Bad', priority: 2 });
      const good = todo({ title: 'Good', priority: 1 });
      launcher.invalid = 'Folder is outside the allowed roots';
      // The application refuses every initiative now; the first look fails the best task and the next one fails the next
      await tick();
      expect(store.get(bad.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('Autopilot could not start it: Folder is outside the allowed roots') });
      launcher.invalid = undefined;
      await tick();
      expect(store.running().map((t) => t.id)).toEqual([good.id]);
    });
  });

  describe('being the only one that does it', () => {
    it('lets one server hold it at a time, and another takes over when the first lets go or goes quiet', async () => {
      on();
      const other = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, leaseMs: 5000, followUpMs: 1e9, log: () => undefined });
      todo();
      // `autopilot` has the default one-minute lease; `other` finds it taken
      await tick();
      await other.tick();
      expect(autopilot.status().active).toBe(true);
      expect(other.status().active).toBe(false);
      expect(launcher.launched).toHaveLength(1);

      // The holder lets go (a clean shutdown): the other takes over at once
      await finish(store.running()[0].id);
      autopilot.stop();
      todo({ title: 'Next' });
      await other.tick();
      expect(other.status().active).toBe(true);
      expect(store.running()).toHaveLength(1);
      other.stop();
    });

    it('takes over after the holder dies, once its lease has run out', async () => {
      on();
      const holder = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, leaseMs: 5000, followUpMs: 1e9, log: () => undefined });
      await holder.tick();
      expect(holder.status().active).toBe(true);
      await tick();
      expect(autopilot.status().active).toBe(false);
      clock += 6000;
      await tick();
      expect(autopilot.status().active).toBe(true);
    });

    it('closes what a dead process left running when it takes over, puts it back once, and runs again', async () => {
      on();
      const orphan = todo({ title: 'Orphan' });
      store.claim(orphan.id, 'dead-process', clock);
      store.addRun({ taskId: orphan.id, rootTaskId: orphan.id, initiativeId: orphan.id, mode: 'team', trigger: 'autopilot', startedAt: clock });
      const next = todo({ title: 'Next' });
      await tick();
      // The interrupted task is the oldest in To Do, so it is the one that runs again, without waiting for the next tick
      expect(store.running().map((t) => t.id)).toEqual([orphan.id]);
      expect(store.runsOf(orphan.id).map((r) => r.status)).toEqual(['running', 'interrupted']);
      expect(store.get(next.id)!.status).toBe('todo');
    });

    it('fails what a restart interrupted a second time, instead of letting it kill the server over and over', async () => {
      on();
      const orphan = todo({ title: 'Orphan' });
      const earlier = store.addRun({ taskId: orphan.id, rootTaskId: orphan.id, initiativeId: orphan.id, mode: 'team', trigger: 'autopilot', startedAt: clock });
      store.finishRun(earlier, { status: 'interrupted', tokens: 0, costUsd: 0, finishedAt: clock });
      store.claim(orphan.id, 'dead-process', clock);
      store.addRun({ taskId: orphan.id, rootTaskId: orphan.id, initiativeId: orphan.id, mode: 'team', trigger: 'autopilot', startedAt: clock });
      const next = todo({ title: 'Next' });
      await tick();
      expect(store.get(orphan.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('restart') });
      expect(store.running().map((t) => t.id)).toEqual([next.id]);
    });

    it('closes a run parked at the gate whose run was lost, on any tick', async () => {
      on();
      const lost = todo({ highImpact: true });
      store.update(lost.id, { status: 'awaiting_approval' }, clock);
      await tick();
      expect(store.get(lost.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('No decision') });
    });
  });

  describe('its status', () => {
    it('says whether it is on, why it waits, what it is running and what today has cost', async () => {
      on({ dailyBudgetUsd: 5 });
      const task = todo();
      await tick();
      expect(autopilot.status()).toEqual({
        enabled: true,
        active: true,
        paused: 'A task is running.',
        stoppedBecause: null,
        current: task.id,
        spentTodayUsd: 0,
        dailyBudgetUsd: 5,
        budgetExtraUsd: 0,
        failures: 0,
        providerFailures: 0,
        retryAt: null,
        alerts: [],
      });
    });
  });

  describe('with a clock of its own', () => {
    it('looks for work by itself, and carries on as soon as a run ends', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'autopilot-'));
      try {
        const real = new BoardStore(path.join(dir, 'board.db'));
        const l = new FakeLauncher();
        const b = new BoardService({ store: real, launcher: l, artifactsOf: async () => [], log: () => undefined });
        b.saveSettings({ autopilotEnabled: true, autoDerive: false });
        const first = b.create('godlion', { description: 'First', assignee: { kind: 'team' } });
        const second = b.create('godlion', { description: 'Second', assignee: { kind: 'team' }, priority: 0 });
        const auto = new Autopilot({ board: b, store: real, launcher: l, tickMs: 25, followUpMs: 10, log: () => undefined });
        auto.start();
        try {
          const until = async (check: () => boolean) => {
            for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
            expect(check()).toBe(true);
          };
          await until(() => real.get(first.id)?.status === 'running');
          l.finish(first.id, { report: done as never });
          // No tick of the test's own: the end of the first run starts the second
          await until(() => real.get(second.id)?.status === 'running');
          l.finish(second.id, { report: done as never });
          await b.settled();
          expect(real.get(second.id)!.status).toBe('done');
        } finally {
          auto.stop();
          real.close();
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('immediately picks up queued To Do tasks on creation, move to todo, human run completion, and enabling autopilot without waiting for tickMs', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'autopilot-wake-'));
      try {
        const real = new BoardStore(path.join(dir, 'board.db'));
        const l = new FakeLauncher();
        const b = new BoardService({ store: real, launcher: l, artifactsOf: async () => [], log: () => undefined });
        b.saveSettings({ autopilotEnabled: false, autoDerive: false });
        // Huge tickMs ensures only event-driven wakeups can trigger pickup
        const auto = new Autopilot({ board: b, store: real, launcher: l, tickMs: 1e9, followUpMs: 10, log: () => undefined });
        auto.start();
        try {
          const until = async (check: () => boolean) => {
            for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
            expect(check()).toBe(true);
          };

          // 1. Existing todo task starts immediately once Autopilot is switched on
          const first = b.create('godlion', { description: 'First', assignee: { kind: 'team' } });
          expect(real.running()).toEqual([]);
          b.saveSettings({ autopilotEnabled: true });
          await until(() => real.get(first.id)?.status === 'running');
          l.finish(first.id, { report: done as never });
          await b.settled();

          // 2. Newly created todo task starts immediately when nothing is running
          const second = b.create('godlion', { description: 'Second', assignee: { kind: 'team' } });
          await until(() => real.get(second.id)?.status === 'running');
          l.finish(second.id, { report: done as never });
          await b.settled();

          // 3. Backlog task moved to todo starts immediately when nothing is running
          const third = b.create('godlion', { description: 'Third' });
          expect(third.status).toBe('backlog');
          b.update(third.id, { status: 'todo' });
          await until(() => real.get(third.id)?.status === 'running');
          l.finish(third.id, { report: done as never });
          await b.settled();

          // 4. When a human-started run finishes, Autopilot immediately picks up the next queued todo task
          b.saveSettings({ autopilotEnabled: false });
          const manual = b.create('godlion', { description: 'Manual', assignee: { kind: 'team' } });
          const queued = b.create('godlion', { description: 'Queued after manual', assignee: { kind: 'team' } });
          b.run(manual.id, 'human');
          b.saveSettings({ autopilotEnabled: true });
          expect(real.get(queued.id)?.status).toBe('todo');
          l.finish(manual.id, { report: done as never });
          await until(() => real.get(queued.id)?.status === 'running');
          l.finish(queued.id, { report: done as never });
          await b.settled();
          expect(real.get(queued.id)?.status).toBe('done');
        } finally {
          auto.stop();
          real.close();
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('re-checks the queue when a task enters To Do while a tick is already in flight', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'autopilot-reentrant-'));
      try {
        const real = new BoardStore(path.join(dir, 'board.db'));
        const l = new FakeLauncher();
        const b = new BoardService({ store: real, launcher: l, artifactsOf: async () => [], log: () => undefined });
        b.saveSettings({ autopilotEnabled: true, autoDerive: false });
        let releaseIdle!: () => void;
        let idleEntered = false;
        const auto = new Autopilot({
          board: b,
          store: real,
          launcher: l,
          tickMs: 1e9,
          followUpMs: 10,
          onIdle: () =>
            new Promise<void>((resolve) => {
              idleEntered = true;
              releaseIdle = resolve;
            }),
          log: () => undefined,
        });
        auto.start();
        try {
          const until = async (check: () => boolean) => {
            for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
            expect(check()).toBe(true);
          };
          await until(() => idleEntered);
          // A task is queued while tick() is awaiting onIdle()
          const task = b.create('godlion', { description: 'Arrived during tick', assignee: { kind: 'team' } });
          releaseIdle();
          await until(() => real.get(task.id)?.status === 'running');
          l.finish(task.id, { report: done as never });
          await b.settled();
          expect(real.get(task.id)?.status).toBe('done');
        } finally {
          auto.stop();
          real.close();
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('slot resilience', () => {
    it('continues to the next eligible To Do task in the same tick when the top task fails its pre-flight env probe', async () => {
      on();
      const blocked = todo({
        title: 'Blocked by env',
        priority: 2,
        envProbes: [{ kind: 'command', command: '__definitely_missing_binary_xyz_123__' }],
      });
      const ready = todo({ title: 'Ready', priority: 1 });
      await tick();
      expect(store.get(blocked.id)?.status).toBe('blocked_by_env');
      expect(store.running().map((t) => t.id)).toEqual([ready.id]);
    });
  });
});
