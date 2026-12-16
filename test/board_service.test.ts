import { describe, it, expect, beforeEach } from 'vitest';
import { hostname } from 'node:os';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, toInitiative, STOPPED_NOTE } from '../src/core/board/service.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import type { RunReport } from '../src/core/server/app.js';
import { FakeLauncher } from './support/fake_launcher.js';

const report = (status: string, extra: Record<string, unknown> = {}) => ({ status, summary: `${status} summary`, ...extra });

describe('BoardService', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let clock: number;
  const logs: string[] = [];

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    clock = Date.parse('2026-10-01T10:00:00Z');
    logs.length = 0;
    board = new BoardService({
      store,
      launcher,
      now: () => clock,
      artifactsOf: async (id) => (id === 'WITH-ARTIFACTS' ? ['art-1'] : []),
      log: (_level, message) => logs.push(message),
    });
  });

  const make = (extra: Record<string, unknown> = {}) => board.create('godlion', { description: 'Add a health endpoint', ...extra });

  describe('creating and editing', () => {
    it('makes a backlog task with a title from the description, and a To Do task when it is assigned', () => {
      const backlog = make({ description: 'Add rate limiting\nand tests' });
      expect(backlog).toMatchObject({ title: 'Add rate limiting', status: 'backlog', assignee: null, origin: 'human', depth: 0, app: 'godlion' });
      expect(backlog.id).toMatch(/^TASK-[A-Z0-9]+$/);
      expect(backlog.rootTaskId).toBe(backlog.id);

      const todo = make({ assignee: { kind: 'team' } });
      expect(todo).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    });

    it('puts a task moved to To Do on the team when nobody was named', () => {
      const task = make();
      expect(board.update(task.id, { status: 'todo' })).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
      expect(board.update(task.id, { status: 'backlog' })).toMatchObject({ status: 'backlog' });
    });

    it('rejects what it cannot use, with a 400', () => {
      expect(() => board.create('godlion', {})).toThrow(/description is required/);
      expect(() => board.create('godlion', 'nope')).toThrow(ServiceError);
      expect(() => make({ priority: 7 })).toThrow(/priority/);
      expect(() => make({ budgetUsd: -1 })).toThrow(/budgetUsd/);
      expect(() => make({ status: 'running' })).toThrow(/status/);
      expect(() => make({ verificationCommands: 'npm test' })).toThrow(/verificationCommands/);
      expect(() => make({ assignee: { kind: 'agent' } })).toThrow(/assignee must be/);
      expect(() => make({ assignee: 'code-reviewer' })).toThrow(/assignee must be/);
      // Only an agent the application can run on its own
      expect(() => make({ assignee: { kind: 'agent', agentId: 'ceo' } })).toThrow(/"ceo" is not an agent that can be assigned a task \(have: code-reviewer, software-engineer\)/);
    });

    it('assigns a task to one agent, which is what its run is told', () => {
      const task = make({ assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      expect(task).toMatchObject({ status: 'todo', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      board.run(task.id);
      expect(launcher.launched[0].initiative).toMatchObject({ assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      // The ledger says it was one agent's run, not the team's
      expect(store.runsOf(task.id)[0].mode).toBe('agent');
    });

    it('does not tell the application about a team assignee: the team pipeline is what runs without one', () => {
      const task = make({ assignee: { kind: 'team' } });
      board.run(task.id);
      expect(launcher.launched[0].initiative.assignee).toBeUndefined();
      expect(store.runsOf(task.id)[0].mode).toBe('team');
    });

    it('re-checks the agent when the assignee is changed later, and lets it be cleared', () => {
      const task = make();
      expect(board.update(task.id, { assignee: { kind: 'agent', agentId: 'software-engineer' } }).assignee).toEqual({ kind: 'agent', agentId: 'software-engineer' });
      expect(() => board.update(task.id, { assignee: { kind: 'agent', agentId: 'ceo' } })).toThrow(/not an agent/);
      expect(board.update(task.id, { assignee: null }).assignee).toBeNull();
      // A To Do task that is unassigned is an idea again: it goes back to the Backlog
      const ready = make({ assignee: { kind: 'team' } });
      expect(board.update(ready.id, { assignee: null })).toMatchObject({ status: 'backlog', assignee: null });
      // while moving it to To Do without naming anyone gives it to the team
      expect(board.update(ready.id, { status: 'todo' })).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    });

    it('never keeps a delegation alongside a sign-off request, however it is asked for', () => {
      expect(make({ highImpact: true, autonomous: true }).autonomous).toBeUndefined();
      const task = make({ autonomous: true });
      expect(task.autonomous).toBe(true);
      // Asking for the gate afterwards cancels the delegation
      expect(board.update(task.id, { highImpact: true }).autonomous).toBeUndefined();
      expect(store.get(task.id)?.autonomous).toBe(false);
    });

    it('does not let a task be edited while it runs or waits for a decision', () => {
      const task = make();
      board.run(task.id);
      expect(() => board.update(task.id, { title: 'Nope' })).toThrow(/running/);
      expect(() => board.remove(task.id)).toThrow(/Stop the task/);
    });

    it('answers 404 for a task it does not have', () => {
      expect(() => board.get('TASK-NOPE')).toThrow(ServiceError);
      expect(() => board.run('TASK-NOPE')).toThrow(/Unknown task/);
    });
  });

  describe('the initiative a task runs as', () => {
    it('is the task: same id, same flags, and a delegation only the operator can give', () => {
      const task = make({ highImpact: false, autonomous: true, verificationCommands: ['npm test'], requireChanges: true, referenceArtifactIds: ['art-9'], workspaceRoot: '/work' });
      expect(toInitiative(store.get(task.id)!)).toMatchObject({
        initiativeId: task.id,
        title: task.title,
        requestedBy: 'Studio Orchestrator Operator',
        isHighImpact: false,
        autonomousDelegation: true,
        targetDirectory: 'src',
        workspaceRoot: '/work',
        verificationCommands: ['npm test'],
        requireChanges: true,
        referenceArtifactIds: ['art-9'],
      });
    });

    it('never carries a delegation for a task an agent or the planner made, even if the flag was stored', () => {
      const task = make({ autonomous: true });
      store.update(task.id, {}, clock);
      for (const origin of ['agent', 'artifact-derivation'] as const) {
        const record = { ...store.get(task.id)!, origin, createdBy: `agent:${origin}`, autonomous: true };
        const initiative = toInitiative(record);
        expect(initiative.autonomousDelegation).toBeUndefined();
        expect(initiative.requestedBy).toBe(`agent:${origin}`);
      }
    });

    it('is not delegated when it asks for sign-off', () => {
      const record = { ...store.get(make().id)!, highImpact: true, autonomous: true };
      expect(toInitiative(record).autonomousDelegation).toBeUndefined();
      expect(toInitiative(record).isHighImpact).toBe(true);
    });
  });

  describe('running', () => {
    it('starts a task, which runs in the background and ends done with its write-up and cost', async () => {
      const task = make();
      expect(board.run(task.id)).toEqual({ initiativeId: task.id });
      expect(board.get(task.id).status).toBe('running');
      expect(launcher.launched[0].initiative).toMatchObject({ initiativeId: task.id, title: task.title });

      clock += 5000;
      launcher.finish(task.id, {
        report: report('EXECUTED_SUCCESSFULLY', { usage: { totalTokens: 2_000_000 }, mutatedFiles: ['src/health.ts'], prd: { title: 'Health' } }),
        events: [
          { at: clock - 4000, event: { type: 'node', name: 'ProductManagerAgent', kind: 'agent', status: 'started' } },
          { at: clock - 3000, event: { type: 'node', name: 'ProductManagerAgent', kind: 'agent', status: 'completed', summary: 'PRD ready' } },
          { at: clock - 2000, event: { type: 'log', level: 'info', component: 'Backend', message: 'hello' } },
          { at: clock - 1000, event: { type: 'tool', agent: 'x', tool: 'read_file', args: '{}' } },
        ],
      });
      await board.settled();

      const done = board.get(task.id);
      expect(done.status).toBe('done');
      expect(done.note).toBe('EXECUTED_SUCCESSFULLY summary');
      expect(done.result).toMatchObject({
        summary: 'EXECUTED_SUCCESSFULLY summary',
        mutatedFiles: ['src/health.ts'],
        prd: { title: 'Health' },
        steps: [{ id: 'ProductManagerAgent', status: 'completed', outputSummary: 'PRD ready' }],
        activity: [{ component: 'Backend', message: 'hello', level: 'info' }],
      });
      expect(done.totalTokens).toBe(2_000_000);
      // 2M tokens at the default $1 per million
      expect(done.costUsd).toBeCloseTo(2);
      expect(store.runsOf(task.id)[0]).toMatchObject({ status: 'completed', tokens: 2_000_000, mode: 'team', trigger: 'human' });
      expect(store.running()).toEqual([]);
    });

    it('prices tokens with the board setting', async () => {
      board.saveSettings({ usdPerMillionTokens: 10 });
      const task = make();
      board.run(task.id);
      launcher.finish(task.id, { report: report('EXECUTED_SUCCESSFULLY', { usage: { totalTokens: 500_000 } }) });
      await board.settled();
      expect(board.get(task.id).costUsd).toBeCloseTo(5);
    });

    it('links the artifacts the run saved, and keeps those of an earlier part of the run', async () => {
      store.insert({ ...baseRecord('WITH-ARTIFACTS'), artifactIds: ['art-0'] }, clock);
      board.run('WITH-ARTIFACTS');
      launcher.finish('WITH-ARTIFACTS', { report: report('EXECUTED_SUCCESSFULLY') });
      await board.settled();
      expect(board.get('WITH-ARTIFACTS').artifactIds).toEqual(['art-0', 'art-1']);
    });

    it('runs one task at a time, and says why a second cannot start', () => {
      const first = make();
      const second = make();
      board.run(first.id);
      expect(() => board.run(second.id)).toThrow(/one at a time/);
      expect(board.get(second.id).status).toBe('backlog');
      expect(board.snapshot().running).toEqual([first.id]);
    });

    it('refuses to start a task from a status that is not waiting, and an initiative the application would refuse', () => {
      const task = make();
      launcher.invalid = 'Folder is outside the allowed roots';
      expect(() => board.run(task.id)).toThrow(/outside the allowed roots/);
      // Nothing was claimed
      expect(board.get(task.id).status).toBe('backlog');
      launcher.invalid = undefined;
      board.run(task.id);
      expect(() => board.run(task.id)).toThrow(/cannot be started/);
    });

    it('records a failed run and a vetoed one, with the reason', async () => {
      const failed = make();
      board.run(failed.id);
      launcher.finish(failed.id, { report: report('FAILED_EXECUTION', { summary: 'The quality gate failed' }) });
      await board.settled();
      expect(board.get(failed.id)).toMatchObject({ status: 'failed', note: 'The quality gate failed' });

      const crashed = make();
      board.run(crashed.id);
      launcher.finish(crashed.id, { error: new Error('model unreachable') });
      await board.settled();
      expect(board.get(crashed.id)).toMatchObject({ status: 'failed', note: 'model unreachable' });
      expect(store.runsOf(crashed.id)[0].status).toBe('failed');
    });

    it('lets a failed task be tried again', async () => {
      const task = make();
      board.run(task.id);
      launcher.finish(task.id, { error: new Error('boom') });
      await board.settled();
      expect(board.run(task.id)).toEqual({ initiativeId: task.id });
      expect(store.runsOf(task.id)).toHaveLength(2);
    });
  });

  describe('the Human Approval gate', () => {
    const suspend = async (id: string) => {
      board.run(id);
      launcher.finish(id, { report: report('SUSPENDED_AWAITING_APPROVAL', { executiveBrief: { actionRequired: 'Approve the risky change' } }) });
      await board.settled();
    };

    it('parks a run at the gate, frees the board for the next task, and resumes on a decision', async () => {
      const risky = make({ highImpact: true });
      await suspend(risky.id);
      expect(board.get(risky.id)).toMatchObject({ status: 'awaiting_approval', note: 'Approve the risky change' });
      // A parked task does not hold the board
      const other = make();
      expect(() => board.run(other.id)).not.toThrow();
      launcher.finish(other.id, { report: report('EXECUTED_SUCCESSFULLY') });
      await board.settled();

      expect(board.decide(risky.id, { decision: 'APPROVED', justification: 'ok' })).toEqual({ initiativeId: risky.id });
      expect(launcher.launched.at(-1)).toMatchObject({ decision: { decision: 'APPROVED', justification: 'ok', decidedBy: 'Human Reviewer (Verified)' } });
      expect(board.get(risky.id).status).toBe('running');
      launcher.finish(risky.id, { report: report('EXECUTED_SUCCESSFULLY') });
      await board.settled();
      expect(board.get(risky.id).status).toBe('done');
    });

    it('records a veto as a failure', async () => {
      const risky = make({ highImpact: true });
      await suspend(risky.id);
      board.decide(risky.id, { decision: 'REJECTED', justification: 'no' });
      launcher.finish(risky.id, { report: report('REJECTED') });
      await board.settled();
      expect(board.get(risky.id)).toMatchObject({ status: 'failed', note: 'Vetoed by reviewer.' });
    });

    it('refuses a decision that is not APPROVED or REJECTED, and one for a task that is not waiting', async () => {
      const task = make();
      expect(() => board.decide(task.id, { decision: 'MAYBE' })).toThrow(/APPROVED/);
      expect(() => board.decide(task.id, { decision: 'APPROVED' })).toThrow(/not awaiting/);
    });

    it('notices a decision made on the initiative\'s own route, and ignores tasks that are not waiting', async () => {
      const risky = make({ highImpact: true });
      await suspend(risky.id);
      board.recordOutcome(risky.id, { report: report('EXECUTED_SUCCESSFULLY') as RunReport });
      expect(board.get(risky.id).status).toBe('done');

      const idle = make();
      board.recordOutcome(idle.id, { error: new Error('x') });
      expect(board.get(idle.id).status).toBe('backlog');
      expect(() => board.recordOutcome('TASK-UNKNOWN', { error: new Error('x') })).not.toThrow();
    });
  });

  describe('stopping', () => {
    it('winds a running task down and puts it back to wait once the run reports it, reverting nothing itself', async () => {
      const task = make();
      board.run(task.id);
      expect(board.cancel(task.id)).toEqual({ status: 'CANCELLING' });
      // Still running until the run says it has stopped
      expect(board.get(task.id).status).toBe('running');
      launcher.finish(task.id, { error: new RunCancelledError() });
      await board.settled();
      expect(board.get(task.id)).toMatchObject({ status: 'backlog', note: STOPPED_NOTE });
      expect(store.runsOf(task.id)[0].status).toBe('cancelled');
    });

    it('treats any end after a stop as a stop, and returns an assigned task to To Do', async () => {
      const task = make({ assignee: { kind: 'team' } });
      board.run(task.id);
      board.cancel(task.id);
      // The run broke on the way down instead of reporting a cancel
      launcher.finish(task.id, { error: new Error('stream torn down') });
      await board.settled();
      expect(board.get(task.id)).toMatchObject({ status: 'todo', note: STOPPED_NOTE });
    });

    it('discards a task parked at the gate at once', async () => {
      const task = make({ highImpact: true });
      board.run(task.id);
      launcher.finish(task.id, { report: report('SUSPENDED_AWAITING_APPROVAL', { executiveBrief: { actionRequired: 'x' } }) });
      await board.settled();
      launcher.cancelAnswer = 'CANCELLED';
      expect(board.cancel(task.id)).toEqual({ status: 'CANCELLED' });
      expect(board.get(task.id)).toMatchObject({ status: 'backlog', note: expect.stringContaining('Discarded') });
    });

    it('releases a card the server no longer holds, so it is never stuck running', () => {
      const task = make();
      board.run(task.id);
      launcher.cancelAnswer = 'none';
      expect(board.cancel(task.id)).toEqual({ status: 'UNKNOWN' });
      expect(board.get(task.id)).toMatchObject({ status: 'backlog', note: expect.stringContaining('no longer had this run') });
      expect(store.running()).toEqual([]);
      expect(store.openRun(task.id)).toBeUndefined();
    });

    it('cannot stop a task that is not running', () => {
      expect(() => board.cancel(make().id)).toThrow(/not running/);
    });

    it('does not let a run that ends late overwrite a card that was already released', async () => {
      const task = make();
      board.run(task.id);
      launcher.cancelAnswer = 'none';
      board.cancel(task.id);
      launcher.finish(task.id, { report: report('EXECUTED_SUCCESSFULLY') });
      await board.settled();
      expect(board.get(task.id).status).toBe('backlog');
    });
  });

  describe('after a restart', () => {
    it('closes a task left running and one waiting for a decision that can no longer come', () => {
      const running = make();
      store.claim(running.id, 'dead-process', clock);
      store.addRun({ taskId: running.id, rootTaskId: running.id, initiativeId: running.id, mode: 'team', trigger: 'human', startedAt: clock });
      const lost = make();
      store.update(lost.id, { status: 'awaiting_approval' }, clock);
      const kept = make();
      store.update(kept.id, { status: 'awaiting_approval' }, clock);
      launcher.held.add(kept.id);

      expect(board.reconcile()).toBe(2);
      expect(board.get(running.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('restart') });
      expect(board.get(lost.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('No decision') });
      // A run the server still holds keeps waiting
      expect(board.get(kept.id).status).toBe('awaiting_approval');
      expect(store.running()).toEqual([]);
      expect(store.runsOf(running.id)[0]).toMatchObject({ status: 'failed' });
    });

    it('closes a task only when whatever claimed it is gone: a live process on this machine keeps its claim, any other kind does not', () => {
      /** A task claimed by `owner` (only one can be running, so the last one is put back first), then the board looks. */
      const statusAfterReconcile = (owner: string) => {
        for (const running of store.running()) store.update(running.id, { status: 'backlog' }, clock);
        const task = make();
        expect(store.claim(task.id, owner, clock)).toBe(true);
        expect(store.get(task.id)!.claimedBy).toBe(owner);
        board.reconcile();
        return board.get(task.id).status;
      };
      // Another server on this machine, still there: its run is not ours to close
      expect(statusAfterReconcile(`${hostname()}:${process.pid}:abcdef`)).toBe('running');
      // A process that no longer exists
      expect(statusAfterReconcile(`${hostname()}:2147483646:abcdef`)).toBe('failed');
      // Another machine: it cannot be asked, so it is taken to be gone
      expect(statusAfterReconcile(`some-other-machine:${process.pid}:abcdef`)).toBe('failed');
      // Not a claim this board makes
      expect(statusAfterReconcile('dead-process')).toBe('failed');
    });

    it('leaves a run of this process alone', () => {
      const task = make();
      board.run(task.id);
      expect(board.reconcile()).toBe(0);
      expect(board.get(task.id).status).toBe('running');
    });
  });

  describe('importing the browser\'s board', () => {
    const old = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      title: `Old ${id}`,
      description: 'From the browser',
      highImpact: false,
      targetDirectory: 'src',
      budgetUsd: 25000,
      status: 'backlog',
      createdAt: '2026-09-01T10:00:00.000Z',
      updatedAt: '2026-09-01T10:00:00.000Z',
      ...extra,
    });

    it('brings tasks over once, keeping ids and times, and never twice', () => {
      const tasks = [old('TASK-AAA'), old('TASK-BBB', { status: 'done', note: 'Finished', result: { summary: 'ok', steps: [], activity: [], mutatedFiles: [] }, artifactIds: ['art-1'], autonomous: true })];
      expect(board.importTasks('godlion', tasks)).toEqual({ imported: 2, skipped: 0 });
      expect(board.get('TASK-AAA')).toMatchObject({ origin: 'import', createdAt: '2026-09-01T10:00:00.000Z', status: 'backlog' });
      expect(board.get('TASK-BBB')).toMatchObject({ status: 'done', note: 'Finished', artifactIds: ['art-1'], autonomous: true });
      expect(board.get('TASK-BBB').result?.summary).toBe('ok');
      // Running it again changes nothing
      expect(board.importTasks('godlion', tasks)).toEqual({ imported: 0, skipped: 2 });
    });

    it('does not trust a card that said it was running, or was waiting for a run the server lost', () => {
      launcher.held.add('TASK-KEPT');
      board.importTasks('godlion', [
        old('TASK-RUN', { status: 'running' }),
        old('TASK-LOST', { status: 'awaiting_approval' }),
        old('TASK-KEPT', { status: 'awaiting_approval' }),
      ]);
      expect(board.get('TASK-RUN')).toMatchObject({ status: 'backlog', note: expect.stringContaining('Run it again') });
      expect(board.get('TASK-LOST').status).toBe('failed');
      expect(board.get('TASK-KEPT').status).toBe('awaiting_approval');
    });

    it('skips what is not a task, and rejects what is not a list', () => {
      expect(board.importTasks('godlion', [{ id: 'not-an-id', description: 'x' }, { id: 'TASK-OK' }, 'nope', old('TASK-GOOD')])).toEqual({ imported: 1, skipped: 3 });
      expect(() => board.importTasks('godlion', 'nope')).toThrow(ServiceError);
    });
  });

  describe('settings', () => {
    it('are validated, and keep their defaults', () => {
      expect(board.settings().autopilotEnabled).toBe(false);
      expect(board.saveSettings({ dailyBudgetUsd: 3 }).dailyBudgetUsd).toBe(3);
      expect(() => board.saveSettings({ dailyBudgetUsd: -1 })).toThrow(/0 or more/);
      expect(() => board.saveSettings({ autopilotEnabled: 'yes' })).toThrow(/boolean/);
      expect(() => board.saveSettings('nope')).toThrow(ServiceError);
    });
  });

  describe('what a client sees', () => {
    it('lists a board snapshot for one application with its revision, and what is running', () => {
      const a = make();
      board.create('serafort', { description: 'Other app' });
      const before = board.revision;
      const snapshot = board.snapshot('godlion');
      expect(snapshot.tasks.map((t) => t.id)).toEqual([a.id]);
      expect(snapshot.revision).toBe(before);
      board.run(a.id);
      expect(board.revision).toBeGreaterThan(before);
      expect(board.snapshot().running).toEqual([a.id]);
      expect(board.snapshot().tasks).toHaveLength(2);
    });
  });
});

/** A bare record for tests that insert straight into the store. */
function baseRecord(id: string) {
  return {
    id,
    app: 'godlion',
    title: id,
    description: 'x',
    status: 'backlog' as const,
    assignee: null,
    priority: 1,
    highImpact: false,
    autonomous: false,
    targetDirectory: 'src',
    workspaceRoot: null,
    budgetUsd: 1,
    verificationCommands: null,
    requireChanges: false,
    referenceArtifactIds: null,
    origin: 'human' as const,
    createdBy: 'operator',
    parentTaskId: null,
    rootTaskId: id,
    depth: 0,
    sourceArtifactIds: [],
    fingerprint: null,
    createdByRunId: null,
  };
}
