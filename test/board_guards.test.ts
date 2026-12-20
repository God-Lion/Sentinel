import { describe, it, expect } from 'vitest';
import { checkCreate, DraftError, fingerprintOf, normalizeText, sanitizeDraft, type CreateContext, type SanitizeContext } from '../src/core/board/guards.js';
import type { TaskRecord } from '../src/core/board/store.js';
import { DEFAULT_BOARD_SETTINGS } from '../src/core/board/types.js';

const parent = (extra: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'TASK-PARENT',
  app: 'godlion',
  title: 'Parent',
  description: 'The task whose run asks for more',
  status: 'running',
  assignee: { kind: 'team' },
  priority: 1,
  highImpact: false,
  autonomous: true, // the parent's own waiver is the operator's; a child must never get it
  targetDirectory: 'src',
  workspaceRoot: '/work/repo',
  budgetUsd: 500,
  verificationCommands: ['npm test'],
  requireChanges: true,
  referenceArtifactIds: ['art-parent'],
  origin: 'human',
  createdBy: 'operator',
  parentTaskId: null,
  rootTaskId: 'TASK-PARENT',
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
  startedAt: 0,
  finishedAt: null,
  createdAt: 0,
  updatedAt: 0,
  revision: 1,
  ...extra,
});

const create = (extra: Partial<CreateContext> = {}): CreateContext => ({
  settings: DEFAULT_BOARD_SETTINGS,
  parent: parent(),
  askedThisRun: 0,
  treeSpentUsd: 0,
  openAgentTasks: 0,
  ...extra,
});

const context = (extra: Partial<SanitizeContext> = {}): SanitizeContext => ({
  app: 'godlion',
  parent: parent(),
  assignable: ['code-reviewer', 'software-engineer'],
  origin: 'agent',
  createdBy: 'agent:CodeReviewerAgent',
  createdByRunId: 7,
  ...extra,
});

const draft = { title: 'Fix the flaky health test', description: 'test/health.test.ts fails one run in five; find out why' };

describe('recognising the same work', () => {
  it('ignores case, punctuation and spacing', () => {
    expect(normalizeText('  Fix the  Flaky-Test!! ')).toBe('fix the flaky test');
    const a = fingerprintOf({ app: 'godlion', assignee: null, title: 'Fix the flaky test', targetDirectory: 'src' });
    const b = fingerprintOf({ app: 'godlion', assignee: null, title: 'fix the FLAKY test.', targetDirectory: 'src/' });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{24}$/);
  });

  it('tells apart different work, a different person to do it, a different folder and a different application', () => {
    const base = { app: 'godlion', assignee: null, title: 'Fix the flaky test', targetDirectory: 'src' };
    const same = fingerprintOf(base);
    expect(fingerprintOf({ ...base, title: 'Fix the other test' })).not.toBe(same);
    expect(fingerprintOf({ ...base, assignee: { kind: 'team' } })).not.toBe(same);
    expect(fingerprintOf({ ...base, assignee: { kind: 'agent', agentId: 'code-reviewer' } })).not.toBe(fingerprintOf({ ...base, assignee: { kind: 'team' } }));
    expect(fingerprintOf({ ...base, targetDirectory: 'test' })).not.toBe(same);
    expect(fingerprintOf({ ...base, app: 'serafort' })).not.toBe(same);
  });

  it('lets a key stand for the work, so asking again in other words is the same task', () => {
    const base = { app: 'godlion', assignee: null, targetDirectory: 'src', dedupKey: 'flaky health test' };
    expect(fingerprintOf({ ...base, title: 'Fix the flaky health test' })).toBe(fingerprintOf({ ...base, title: 'Investigate intermittent failure in health tests' }));
  });
});

describe('the limits on what an agent may add', () => {
  it('allows a task within every limit', () => {
    expect(checkCreate(create())).toBeUndefined();
  });

  it('stops at the depth limit, counting the level the new task would be on', () => {
    // Defaults: two levels. A task at level 1 may have a child at level 2; one at level 2 may not.
    expect(checkCreate(create({ parent: parent({ depth: 1 }) }))).toBeUndefined();
    const reason = checkCreate(create({ parent: parent({ depth: 2 }) }));
    expect(reason).toMatch(/at most 2 level\(s\) deep/);
    expect(reason).toMatch(/summary for a person/);
  });

  it('stops at the number a run may ask for', () => {
    expect(checkCreate(create({ askedThisRun: 2 }))).toBeUndefined();
    expect(checkCreate(create({ askedThisRun: 3 }))).toMatch(/at most 3 task\(s\)/);
  });

  it('stops when the whole tree has spent its budget', () => {
    expect(checkCreate(create({ treeSpentUsd: 9.99 }))).toBeUndefined();
    expect(checkCreate(create({ treeSpentUsd: 10 }))).toMatch(/\$10 budget/);
  });

  it('stops when agents have too many open tasks', () => {
    expect(checkCreate(create({ openAgentTasks: 24 }))).toBeUndefined();
    expect(checkCreate(create({ openAgentTasks: 25 }))).toMatch(/limit is 25/);
  });

  it('refuses work that is already on the board and says where', () => {
    expect(checkCreate(create({ duplicate: { id: 'TASK-OLD', status: 'todo' } }))).toMatch(/already on the board as TASK-OLD \(todo\)/);
  });

  it('follows the board settings, so a person can loosen or tighten them', () => {
    expect(checkCreate(create({ settings: { ...DEFAULT_BOARD_SETTINGS, maxDepth: 0 } }))).toMatch(/0 level/);
    expect(checkCreate(create({ settings: { ...DEFAULT_BOARD_SETTINGS, maxTasksPerRun: 1 }, askedThisRun: 1 }))).toMatch(/at most 1 task/);
  });
});

describe('turning a draft into a task', () => {
  it('puts it in the Backlog with nobody assigned, or in To Do when someone is named', () => {
    expect(sanitizeDraft(draft, context())).toMatchObject({ status: 'backlog', assignee: null });
    expect(sanitizeDraft({ ...draft, assignee: 'team' }, context())).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    expect(sanitizeDraft({ ...draft, assignee: 'code-reviewer' }, context())).toMatchObject({ status: 'todo', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
  });

  it('refuses an assignee that is not an agent of the application, saying who is available', () => {
    expect(() => sanitizeDraft({ ...draft, assignee: 'ceo' }, context())).toThrow(DraftError);
    expect(() => sanitizeDraft({ ...draft, assignee: 'ceo' }, context())).toThrow(/have: team, code-reviewer, software-engineer/);
  });

  it('records where it came from: the parent, its tree, one level deeper, who asked and in which run', () => {
    const task = sanitizeDraft(draft, context({ parent: parent({ id: 'TASK-CHILD', rootTaskId: 'TASK-ROOT', depth: 1 }) }));
    expect(task).toMatchObject({
      parentTaskId: 'TASK-CHILD',
      rootTaskId: 'TASK-ROOT',
      depth: 2,
      origin: 'agent',
      createdBy: 'agent:CodeReviewerAgent',
      createdByRunId: 7,
      app: 'godlion',
    });
    expect(task.fingerprint).toMatch(/^[0-9a-f]{24}$/);
  });

  it('never carries a delegation, and takes nothing the parent was scripted with', () => {
    const task = sanitizeDraft(draft, context());
    // The parent had autonomous, verification commands and references: none of it passes to a child
    expect(task.autonomous).toBe(false);
    expect(task.verificationCommands).toBeNull();
    expect(task.referenceArtifactIds).toBeNull();
    // Its change requirement does: a child of engineering work cannot drop the empty-diff rule
    expect(task.requireChanges).toBe(true);
  });

  it('defaults the change requirement from who does the work and what it asks for', () => {
    const unset = context({ parent: parent({ requireChanges: false }) });
    // Code-writing work must change files even when the parent did not say so
    expect(sanitizeDraft(draft, unset).requireChanges).toBe(true);
    expect(sanitizeDraft({ ...draft, assignee: 'software-engineer' }, unset).requireChanges).toBe(true);
    // A review or an audit does not, and is never read-only by inheritance
    const review = { title: 'Review the health endpoint', description: 'Audit the current implementation and report findings' };
    expect(sanitizeDraft(review, unset).requireChanges).toBe(false);
    expect(sanitizeDraft(review, unset).readOnly).toBe(false);
  });

  it('may raise the Co-CEO gate and never lower it', () => {
    expect(sanitizeDraft({ ...draft, highImpact: true }, context()).highImpact).toBe(true);
    expect(sanitizeDraft(draft, context()).highImpact).toBe(false);
    // A child of a gated task is gated, whatever it asks for
    const gated = context({ parent: parent({ highImpact: true }) });
    expect(sanitizeDraft(draft, gated).highImpact).toBe(true);
    expect(sanitizeDraft({ ...draft, highImpact: false }, gated).highImpact).toBe(true);
  });

  it('keeps the parent\'s workspace and never raises its budget or priority', () => {
    const task = sanitizeDraft({ ...draft, priority: 'high' }, context());
    expect(task).toMatchObject({ workspaceRoot: '/work/repo', budgetUsd: 500, priority: 1 });
    expect(sanitizeDraft({ ...draft, priority: 'low' }, context()).priority).toBe(0);
    expect(sanitizeDraft(draft, context()).priority).toBe(1);
    // A high-priority parent lets a high-priority child through
    expect(sanitizeDraft({ ...draft, priority: 'high' }, context({ parent: parent({ priority: 2 }) })).priority).toBe(2);
  });

  it('works in the parent\'s folder unless it names another one inside the workspace', () => {
    expect(sanitizeDraft(draft, context()).targetDirectory).toBe('src');
    expect(sanitizeDraft({ ...draft, targetDirectory: 'test/unit' }, context()).targetDirectory).toBe('test/unit');
    for (const bad of ['/etc', 'C:\\Windows', '..', 'src/../../secret', '\\server\\share']) {
      expect(() => sanitizeDraft({ ...draft, targetDirectory: bad }, context())).toThrow(/inside the workspace/);
    }
  });

  it('keeps the artifacts it is based on, once each and at most eight, for the next agent to read first', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `art-${i % 10}`);
    const task = sanitizeDraft({ ...draft, sourceArtifactIds: ['', ...ids] }, context());
    expect(task.sourceArtifactIds).toHaveLength(8);
    expect(new Set(task.sourceArtifactIds).size).toBe(8);
    expect(task.referenceArtifactIds).toEqual(task.sourceArtifactIds);
  });

  it('refuses a task nobody could act on, and one that is too long to be a title', () => {
    expect(() => sanitizeDraft({ ...draft, title: '  ' }, context())).toThrow(/needs a title/);
    expect(() => sanitizeDraft({ ...draft, description: '' }, context())).toThrow(/has not seen this run/);
    expect(() => sanitizeDraft({ ...draft, title: 'x'.repeat(201) }, context())).toThrow(/longer than 200/);
  });

  it('cuts a very long description rather than refusing the task', () => {
    const task = sanitizeDraft({ ...draft, description: 'y'.repeat(30_000) }, context());
    expect(task.description.length).toBeLessThan(20_100);
    expect(task.description).toMatch(/\(truncated\)$/);
  });

  it('gives the same work the same fingerprint however it is worded, when it names a key', () => {
    const a = sanitizeDraft({ ...draft, dedupKey: 'flaky health test' }, context());
    const b = sanitizeDraft({ title: 'Look at intermittent health failures', description: 'x', dedupKey: 'Flaky health test.' }, context());
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it('marks work the planner derived as derived, not as an agent\'s', () => {
    expect(sanitizeDraft(draft, context({ origin: 'artifact-derivation', createdBy: 'planner' }))).toMatchObject({ origin: 'artifact-derivation', createdBy: 'planner' });
  });
});
