import { describe, it, expect, beforeEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, toInitiative } from '../src/core/board/service.js';
import { outcomeOf } from '../src/core/board/outcome.js';
import { isZeroDiffFailure, requireChangesFor } from '../src/core/board/defaults.js';
import { FakeLauncher } from './support/fake_launcher.js';

const report = (extra: Record<string, unknown> = {}) => ({ status: 'EXECUTED_SUCCESSFULLY', summary: 'done', ...extra });

describe('the change requirement of a task', () => {
  it('defaults to true for code-writing work, and false for a read-only look', () => {
    expect(requireChangesFor({ title: 'Do the thing', description: 'Ship it', assignee: { kind: 'agent', agentId: 'software-engineer' } })).toBe(true);
    expect(requireChangesFor({ title: 'Add a health endpoint', description: 'expose /health', assignee: { kind: 'team' } })).toBe(true);
    expect(requireChangesFor({ title: 'Review the auth flow', description: 'Audit the current implementation', assignee: { kind: 'team' } })).toBe(false);
    // An agent assigned to do the work is read-only unless its own role writes code
    expect(requireChangesFor({ title: 'Investigate flaky tests', description: 'Find out why they fail', assignee: { kind: 'agent', agentId: 'code-reviewer' } })).toBe(false);
    expect(requireChangesFor({ title: 'Add a health endpoint', description: 'expose /health', assignee: { kind: 'agent', agentId: 'code-reviewer' } })).toBe(false);
    expect(requireChangesFor({ title: 'Update the deploy config', description: 'x', assignee: { kind: 'agent', agentId: 'dev-ops' } })).toBe(true);
  });

  it('lets a person waive it with readOnly, and honours an explicit requirement', () => {
    expect(requireChangesFor({ title: 'Add a health endpoint', description: 'x', readOnly: true })).toBe(false);
    expect(requireChangesFor({ title: 'Review the auth flow', description: 'x', requireChanges: true })).toBe(true);
    // readOnly is the waiver, so it wins over an explicit requirement too
    expect(requireChangesFor({ title: 'Add a health endpoint', description: 'x', requireChanges: true, readOnly: true })).toBe(false);
  });

  it('only an explicit true waives, and an explicit requirement beats a read-only-looking prompt', () => {
    // A migrated legacy row can carry NULL for read_only; unknown is not a waiver, so it still derives.
    expect(requireChangesFor({ title: 'Add a health endpoint', description: 'x', readOnly: null as any })).toBe(true);
    // "Audit X" reads as a look, but a person asking for changes wins over the heuristic and the assignee role.
    expect(
      requireChangesFor({ title: 'Audit the auth flow', description: 'x', assignee: { kind: 'agent', agentId: 'code-reviewer' }, requireChanges: true })
    ).toBe(true);
  });

  it('keeps implementation tasks requiring changes even when the description mentions analysis, audit, or report', () => {
    expect(
      requireChangesFor({
        title: 'Implement Pipeline Engine Core Evolution',
        description: 'Based on the architecture analysis and audit, implement branching and hop-cap limits, then provide a summary report.',
        assignee: { kind: 'team' },
      })
    ).toBe(true);
    expect(
      requireChangesFor({
        title: 'Fix memory checkpoint crash',
        description: 'Review the crash logs, patch atomic writes, and explain the fix.',
        assignee: { kind: 'agent', agentId: 'software-engineer' },
      })
    ).toBe(true);
    // Explicit read-only opt-out still waives even when the title has a change verb
    expect(
      requireChangesFor({
        title: 'Fix checklist draft',
        description: 'Read-only analysis — do not modify any files.',
        assignee: { kind: 'team' },
      })
    ).toBe(false);
  });

  it('recognises a zero-diff failure and nothing else', () => {
    expect(isZeroDiffFailure({ status: 'FAILED_EXECUTION', mutatedFiles: [] })).toBe(true);
    expect(isZeroDiffFailure({ status: 'FAILED_EXECUTION', mutatedFiles: ['src/a.ts'] })).toBe(false);
    expect(isZeroDiffFailure({ status: 'EXECUTED_SUCCESSFULLY', mutatedFiles: [] })).toBe(false);
    expect(isZeroDiffFailure({ status: 'FAILED_EXECUTION' })).toBe(false);
    expect(isZeroDiffFailure(undefined)).toBe(false);
  });
});

describe('a board task carries the change requirement into its run', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let clock: number;

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    clock = Date.parse('2026-12-19T10:00:00Z');
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
  });

  it('derives it for engineering work nobody flagged', () => {
    const task = board.create('godlion', { description: 'Add a health endpoint', assignee: { kind: 'agent', agentId: 'software-engineer' } });
    expect(task.requireChanges).toBe(true);
    expect(toInitiative(store.get(task.id)!).requireChanges).toBe(true);
  });

  it('keeps an explicit read-only waiver out of the gate', () => {
    for (const waiver of [{ readOnly: true }, { requireChanges: false }]) {
      const task = board.create('godlion', { description: 'Add a health endpoint', assignee: { kind: 'team' }, ...waiver });
      expect(task.readOnly).toBe(true);
      expect(task.requireChanges).toBeUndefined();
      expect(toInitiative(store.get(task.id)!).requireChanges).toBeUndefined();
      expect(toInitiative(store.get(task.id)!).readOnly).toBe(true);
    }
  });

  it('lets a person turn the requirement back on with an edit', () => {
    const task = board.create('godlion', { description: 'Add a health endpoint', assignee: { kind: 'team' }, requireChanges: false });
    board.update(task.id, { requireChanges: true });
    expect(board.get(task.id).readOnly).toBeUndefined();
    expect(board.get(task.id).requireChanges).toBe(true);
    board.update(task.id, { requireChanges: false });
    expect(board.get(task.id).requireChanges).toBeUndefined();
    expect(board.get(task.id).readOnly).toBe(true);
  });

  it('re-derives it for a task stored before the rule existed', () => {
    const task = board.create('godlion', { description: 'Add a health endpoint', assignee: { kind: 'team' } });
    // A legacy row: nothing stored, so the old gate saw require_changes = 0
    store.update(task.id, { requireChanges: false }, clock);
    expect(store.get(task.id)!.requireChanges).toBe(false);
    expect(toInitiative(store.get(task.id)!).requireChanges).toBe(true);
  });
});

describe('a run that changed nothing cannot be reported as done', () => {
  const task = (extra: Record<string, unknown> = {}) =>
    ({
      id: 'TASK-ZERO',
      app: 'godlion',
      title: 'Add a health endpoint',
      description: 'Expose /health',
      status: 'running',
      assignee: { kind: 'agent', agentId: 'software-engineer' },
      priority: 1,
      highImpact: false,
      autonomous: false,
      targetDirectory: 'src',
      workspaceRoot: null,
      budgetUsd: 100,
      verificationCommands: null,
      requireChanges: false,
      referenceArtifactIds: null,
      origin: 'human',
      createdBy: 'operator',
      parentTaskId: null,
      rootTaskId: 'TASK-ZERO',
      depth: 0,
      sourceArtifactIds: [],
      fingerprint: null,
      createdByRunId: null,
      note: null,
      result: null,
      artifactIds: [],
      tokensSpent: 0,
      costUsd: 0,
      claimedBy: null,
      startedAt: null,
      finishedAt: null,
      createdAt: 0,
      updatedAt: 0,
      revision: 0,
      ...extra,
    }) as any;

  it('fails an engineering task whose report shows no files, even if its status says success', () => {
    const outcome = outcomeOf(task(), { events: [], report: report({ mutatedFiles: [] }) } as any, 0, 1, false);
    expect(outcome.status).toBe('failed');
    expect(outcome.label).toBe('empty_diff');
    expect(outcome.emptyDiff).toBe(true);
    expect(outcome.note).toMatch(/scope needs a person/);
  });

  it('accepts the same report when files changed, or when the task is read-only', () => {
    expect(outcomeOf(task(), { events: [], report: report({ mutatedFiles: ['src/health.ts'] }) } as any, 0, 1, false).status).toBe('done');
    expect(outcomeOf(task({ readOnly: true }), { events: [], report: report({ mutatedFiles: [] }) } as any, 0, 1, false).status).toBe('done');
  });

  it('leaves a report that does not say what changed alone', () => {
    expect(outcomeOf(task(), { events: [], report: report() } as any, 0, 1, false).status).toBe('done');
  });
});

describe('a zero-diff failure does not fan out', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let clock: number;

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    clock = Date.parse('2026-12-19T10:00:00Z');
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    board.saveSettings({ autoDerive: true });
    launcher.planner = async () => ({ plan: { tasks: [], reasoning: 'nothing to do' }, totalTokens: 0 } as any);
  });

  const start = async (description: string) => {
    const created = board.create('godlion', { description, assignee: { kind: 'team' } });
    board.run(created.id);
    return created;
  };

  it('does not ask the planner to split a failed empty run into more tasks', async () => {
    const created = await start('Add a health endpoint');
    launcher.finish(created.id, {
      report: {
        status: 'FAILED_EXECUTION',
        summary: 'No files were changed, but this initiative requires code changes.',
        mutatedFiles: [],
        qualityGateResult: { passed: false },
      } as any,
    });
    await board.settled();

    expect(board.get(created.id).status).toBe('failed');
    expect(launcher.asked).toHaveLength(0);
  });

  it('does not fan out a success report that left no files, because the outcome fails it', async () => {
    const created = await start('Add a health endpoint');
    launcher.finish(created.id, {
      report: {
        status: 'EXECUTED_SUCCESSFULLY',
        summary: 'All done.',
        mutatedFiles: [],
        qualityGateResult: { passed: true },
      } as any,
    });
    await board.settled();

    expect(board.get(created.id).status).toBe('failed');
    expect(launcher.asked).toHaveLength(0);
  });

  it('still asks the planner after a failure that did change files', async () => {
    const created = await start('Add a health endpoint');
    launcher.finish(created.id, {
      report: {
        status: 'FAILED_EXECUTION',
        summary: 'npm test failed',
        mutatedFiles: ['src/health.ts'],
        qualityGateResult: { passed: false },
      } as any,
    });
    await board.settled();

    expect(launcher.asked).toHaveLength(1);
  });
});
