import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { Alerts } from '../src/core/board/alerts.js';
import { FakeLauncher } from './support/fake_launcher.js';

const done = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done', usage: { totalTokens: 0 } };
const MINUTE = 60_000;

describe('the whole-run time limit of unattended work', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let autopilot: Autopilot;
  let alerts: Alerts;
  let clock: number;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    launcher.honourCancel = true;
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    alerts = new Alerts({ now: () => clock, log: () => undefined });
    board = new BoardService({ store, launcher, alerts, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    autopilot = new Autopilot({ board, store, launcher, alerts, now: () => clock, tickMs: 1e9, followUpMs: 1e9, log: () => undefined });
    board.saveSettings({ autoDerive: false, autopilotEnabled: true, runDeadlineMinutes: 30 });
  });
  afterEach(() => {
    autopilot.stop();
    store.close();
    vi.useRealTimers();
  });

  const todo = () => {
    clock += 1000;
    return board.create('godlion', { description: 'Do the thing', assignee: { kind: 'team' } });
  };

  it('has a default, so unattended work is bounded without anyone choosing a limit', () => {
    const fresh = new BoardStore(':memory:');
    expect(fresh.settings().runDeadlineMinutes).toBe(120);
    fresh.close();
  });

  it('stops a run Autopilot started that outlives it, and fails the task', async () => {
    const task = todo();
    await autopilot.tick();
    vi.advanceTimersByTime(29 * MINUTE);
    expect(launcher.cancelled).toEqual([]);

    vi.advanceTimersByTime(MINUTE);
    expect(launcher.cancelled).toEqual([task.id]);
    await board.settled();

    expect(board.get(task.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('30 min') });
    expect(store.runsOf(task.id)[0]).toMatchObject({ status: 'failed' });
    expect(alerts.recent().filter((a) => a.kind === 'run_deadline')).toHaveLength(1);
  });

  it('counts it as a failed run, not a stop by the operator', async () => {
    todo();
    await autopilot.tick();
    vi.advanceTimersByTime(30 * MINUTE);
    await board.settled();
    expect(autopilot.status().failures).toBe(1);
  });

  it('fails the task anyway when the run ignores the stop, so the board is not held for ever', async () => {
    launcher.honourCancel = false;
    const task = todo();
    await autopilot.tick();
    vi.advanceTimersByTime(30 * MINUTE);
    expect(board.get(task.id).status).toBe('running');

    vi.advanceTimersByTime(MINUTE);
    expect(board.get(task.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('30 min') });
    expect(autopilot.status().failures).toBe(1);

    // The run ends at last: what it says no longer changes the card
    launcher.finish(task.id, { report: done });
    await board.settled();
    expect(board.get(task.id).status).toBe('failed');
  });

  it('leaves a run that ends in time alone', async () => {
    const task = todo();
    await autopilot.tick();
    vi.advanceTimersByTime(10 * MINUTE);
    launcher.finish(task.id, { report: done });
    await board.settled();
    vi.advanceTimersByTime(60 * MINUTE);
    expect(launcher.cancelled).toEqual([]);
    expect(board.get(task.id).status).toBe('done');
  });

  it('does not limit a run a person started: they are watching it', async () => {
    const task = todo();
    board.run(task.id);
    vi.advanceTimersByTime(600 * MINUTE);
    expect(launcher.cancelled).toEqual([]);
    expect(board.get(task.id).status).toBe('running');
  });

  it('has no limit at 0', async () => {
    board.saveSettings({ runDeadlineMinutes: 0 });
    const task = todo();
    await autopilot.tick();
    vi.advanceTimersByTime(600 * MINUTE);
    expect(launcher.cancelled).toEqual([]);
    expect(board.get(task.id).status).toBe('running');
  });

  it('tells the launcher which runs nobody watches', async () => {
    const first = todo();
    await autopilot.tick();
    launcher.finish(first.id, { report: done });
    await board.settled();
    const second = todo();
    board.run(second.id);

    expect(launcher.launched.map((l) => l.options?.unattended)).toEqual([true, false]);
  });
});
