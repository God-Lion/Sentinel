import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { buildGoalPlannerInput, type GoalFacts } from '../src/core/board/goal_planner.js';
import { BoardStore, goalCostKey, type NewTaskRecord } from '../src/core/board/store.js';
import { GoalPlanSchema } from '../src/core/app/handoffs.js';
import { GOAL_PLANNER_AGENT_NAME, GOAL_PLANNER_AGENT_SOURCE } from '../src/core/board/goal_planner_agent.js';

const goal: GoalFacts['goal'] = {
  id: 'GOAL-1',
  title: 'Ship the billing page',
  objective: 'Customers can see and pay their invoices from the account page.',
  successCriteria: 'An invoice list renders, and paying one marks it paid.',
  rounds: 1,
  maxRounds: 10,
  budgetUsd: 5,
  targetDirectory: 'src/billing',
  progress: null,
};

const task = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: `Task ${id}`, status, assignee: { kind: 'team' }, note: null, finishedAt: null, ...extra }) as GoalFacts['tasks'][number];

describe('buildGoalPlannerInput', () => {
  it('shows the goal, its criteria and what it has cost', () => {
    const text = buildGoalPlannerInput({ goal, spentUsd: 1.5, tasks: [], maxTasks: 3 });
    expect(text).toContain('Ship the billing page');
    expect(text).toContain('Customers can see and pay');
    expect(text).toContain('An invoice list renders');
    expect(text).toContain('$1.50 of $5.00 ($3.50 left)');
    expect(text).toContain('round 2 of at most 10');
    expect(text).toContain('None yet: this is the first round.');
    expect(text).toContain('at most 3 task(s)');
  });

  it('says what each task did, and how it ended, so the planner judges evidence', () => {
    const text = buildGoalPlannerInput({
      goal,
      spentUsd: 0,
      tasks: [
        task('T1', 'done', { note: 'Added the invoice list component.' }),
        task('T2', 'failed', { note: 'Quality gate: the payment test failed.' }),
        task('T3', 'todo'),
        task('T4', 'awaiting_approval'),
      ],
      maxTasks: 2,
    });
    expect(text).toContain('T1 [finished]');
    expect(text).toContain('Outcome: Added the invoice list component.');
    expect(text).toContain('T2 [FAILED]');
    expect(text).toContain('Outcome: Quality gate: the payment test failed.');
    expect(text).toContain('T3 [not started]');
    expect(text).toContain('T4 [waiting for a human to sign off]');
  });

  it('says so when no criteria were given', () => {
    expect(buildGoalPlannerInput({ goal: { ...goal, successCriteria: '' }, spentUsd: 0, tasks: [], maxTasks: 3 })).toContain('judge by the objective');
  });

  it('shows only the newest tasks of a long goal, and says how many it left out', () => {
    const tasks = Array.from({ length: 45 }, (_, i) => task(`T${i}`, 'done'));
    const text = buildGoalPlannerInput({ goal, spentUsd: 0, tasks, maxTasks: 3 });
    expect(text).toContain('Tasks made for this goal (45)');
    expect(text).toContain('15 older task(s) not shown');
    expect(text).not.toContain('T0 [');
    expect(text).toContain('T44 [');
  });

  it('keeps a secret out of what the planner reads', () => {
    const text = buildGoalPlannerInput({ goal, spentUsd: 0, tasks: [task('T1', 'failed', { note: 'Authorization: Bearer abc.def.ghi-secret-value rejected' })], maxTasks: 3 });
    expect(text).not.toContain('abc.def.ghi-secret-value');
  });

  it('shows the planner its own last account', () => {
    expect(buildGoalPlannerInput({ goal: { ...goal, progress: 'The list is built; payment is left.' }, spentUsd: 0, tasks: [], maxTasks: 3 })).toContain('payment is left');
  });
});

describe('the goal plan schema', () => {
  it('takes a verdict, a note and tasks, and fills in what is left out', () => {
    const plan = GoalPlanSchema.parse({ verdict: 'continue', progress: 'Half done.', tasks: [{ title: 'Add pay button', description: 'In src/billing', rationale: 'The criteria need it' }] });
    expect(plan.tasks[0]).toMatchObject({ assignee: '', priority: 'normal', highImpact: false, dedupKey: '', sourceArtifactIds: [] });
  });

  it('refuses a verdict it does not know, and more tasks than a plan may hold', () => {
    expect(() => GoalPlanSchema.parse({ verdict: 'maybe', progress: 'x' })).toThrow();
    const many = Array.from({ length: 6 }, (_, i) => ({ title: `t${i}`, description: 'd', rationale: 'r' }));
    expect(() => GoalPlanSchema.parse({ verdict: 'continue', progress: 'x', tasks: many })).toThrow();
  });
});

describe('the goal planner agent', () => {
  it('has read tools only', () => {
    const tools = /^tools:\s*(.*)$/m.exec(GOAL_PLANNER_AGENT_SOURCE)![1];
    expect(tools.split(',').map((t) => t.trim())).toEqual(['read_workspace_file', 'list_workspace_directory']);
    expect(GOAL_PLANNER_AGENT_SOURCE).toContain(`name: ${GOAL_PLANNER_AGENT_NAME}`);
  });
});

describe('goals in the store', () => {
  const base = {
    app: 'godlion',
    objective: 'Do it',
    successCriteria: '',
    budgetUsd: 5,
    autoQueue: false,
    maxRounds: 10,
    priority: 1,
    highImpact: false,
    targetDirectory: 'src',
    workspaceRoot: null,
  };
  const taskOf = (id: string, extra: Partial<NewTaskRecord> = {}): NewTaskRecord => ({
    id,
    app: 'godlion',
    title: id,
    description: 'd',
    status: 'todo',
    assignee: { kind: 'team' },
    priority: 1,
    highImpact: false,
    autonomous: false,
    targetDirectory: 'src',
    workspaceRoot: null,
    budgetUsd: 25000,
    verificationCommands: null,
    requireChanges: false,
    referenceArtifactIds: null,
    origin: 'goal',
    createdBy: 'goal-planner',
    parentTaskId: null,
    rootTaskId: id,
    depth: 0,
    sourceArtifactIds: [],
    fingerprint: null,
    createdByRunId: null,
    ...extra,
  });

  it('starts a goal active, and keeps what it is changed to', () => {
    const store = new BoardStore(':memory:');
    const goal = store.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 1000);
    expect(goal).toMatchObject({ status: 'active', rounds: 0, planFailures: 0, nextPlanAt: null, autoQueue: false });
    const changed = store.updateGoal('GOAL-A', { status: 'blocked', statusNote: 'why', autoQueue: true, rounds: 3 }, 2000)!;
    expect(changed).toMatchObject({ status: 'blocked', statusNote: 'why', autoQueue: true, rounds: 3, updatedAt: 2000 });
    expect(store.updateGoal('nope', { rounds: 1 }, 1)).toBeUndefined();
    expect(store.listGoals('godlion').map((g) => g.id)).toEqual(['GOAL-A']);
    expect(store.listGoals('serafort')).toEqual([]);
  });

  it('changes the board revision, so a browser that polls sees a goal change', () => {
    const store = new BoardStore(':memory:');
    const before = store.revision;
    store.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 1);
    const afterInsert = store.revision;
    store.updateGoal('GOAL-A', { rounds: 1 }, 2);
    expect(afterInsert).toBeGreaterThan(before);
    expect(store.revision).toBeGreaterThan(afterInsert);
  });

  it("adds up what a goal cost: its tasks' runs and the planner's own turns, and nothing of another goal", () => {
    const store = new BoardStore(':memory:');
    store.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 1);
    store.insertGoal({ ...base, id: 'GOAL-B', title: 'B' }, 1);
    store.insert(taskOf('TASK-A1', { goalId: 'GOAL-A' }), 1);
    store.insert(taskOf('TASK-B1', { goalId: 'GOAL-B' }), 1);
    store.insert(taskOf('TASK-FREE'), 1);
    const run = (taskId: string, rootTaskId: string, costUsd: number) => {
      const id = store.addRun({ taskId, rootTaskId, initiativeId: null, mode: 'team', trigger: 'autopilot', startedAt: 10 });
      store.finishRun(id, { status: 'completed', tokens: 0, costUsd, finishedAt: 11 });
    };
    run('TASK-A1', 'TASK-A1', 1);
    run('TASK-A1', 'TASK-A1', 0.5);
    run('TASK-B1', 'TASK-B1', 4);
    run('TASK-FREE', 'TASK-FREE', 9);
    run(goalCostKey('GOAL-A'), goalCostKey('GOAL-A'), 0.25);
    expect(store.goalSpentUsd('GOAL-A')).toBeCloseTo(1.75);
    expect(store.goalSpentUsd('GOAL-B')).toBeCloseTo(4);
    // The planner's turns are in the day's spend too
    expect(store.spentSince(0)).toBeCloseTo(14.75);
  });

  it('counts a goal\'s tasks by where they stand', () => {
    const store = new BoardStore(':memory:');
    store.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 1);
    for (const [id, status] of [['T1', 'done'], ['T2', 'done'], ['T3', 'failed'], ['T4', 'todo'], ['T5', 'backlog'], ['T6', 'awaiting_approval']] as const) {
      store.insert(taskOf(id, { goalId: 'GOAL-A', status, assignee: status === 'backlog' ? null : { kind: 'team' } }), 1);
    }
    expect(store.goalCounts('GOAL-A')).toEqual({ open: 3, done: 2, failed: 1 });
  });

  it('recognises work already made for the goal, in any state', () => {
    const store = new BoardStore(':memory:');
    store.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 1);
    store.insert(taskOf('T1', { goalId: 'GOAL-A', status: 'done', fingerprint: 'fp1' }), 1);
    expect(store.findGoalDuplicate('GOAL-A', 'fp1')?.id).toBe('T1');
    expect(store.findGoalDuplicate('GOAL-A', 'other')).toBeUndefined();
    expect(store.findGoalDuplicate('GOAL-B', 'fp1')).toBeUndefined();
  });

  it('offers the goal that has waited longest, and not one that is not active or is waiting out a failure', () => {
    const store = new BoardStore(':memory:');
    store.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 1);
    store.insertGoal({ ...base, id: 'GOAL-B', title: 'B' }, 2);
    store.insertGoal({ ...base, id: 'GOAL-C', title: 'C' }, 3);
    store.updateGoal('GOAL-A', { lastPlannedAt: 500 }, 4);
    store.updateGoal('GOAL-C', { status: 'paused' }, 4);
    expect(store.activeGoals(1000).map((g) => g.id)).toEqual(['GOAL-B', 'GOAL-A']);
    store.updateGoal('GOAL-B', { nextPlanAt: 5000 }, 5);
    expect(store.activeGoals(1000).map((g) => g.id)).toEqual(['GOAL-A']);
    expect(store.activeGoals(5000).map((g) => g.id)).toEqual(['GOAL-B', 'GOAL-A']);
  });

  it('deletes a goal: what waited in To Do goes back to the Backlog, its tasks stay, and its own cost goes', () => {
    const store = new BoardStore(':memory:');
    store.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 1);
    store.insert(taskOf('T1', { goalId: 'GOAL-A', status: 'todo' }), 1);
    store.insert(taskOf('T2', { goalId: 'GOAL-A', status: 'done' }), 1);
    const run = store.addRun({ taskId: goalCostKey('GOAL-A'), rootTaskId: goalCostKey('GOAL-A'), initiativeId: null, mode: 'planner', trigger: 'autopilot', startedAt: 1 });
    store.finishRun(run, { status: 'completed', tokens: 0, costUsd: 1, finishedAt: 2 });
    expect(store.removeGoal('GOAL-A', 9)).toBe(true);
    expect(store.removeGoal('GOAL-A', 9)).toBe(false);
    expect(store.get('T1')).toMatchObject({ status: 'backlog', goalId: null });
    expect(store.get('T2')).toMatchObject({ status: 'done', goalId: null });
    expect(store.spentSince(0)).toBe(0);
  });

  it('opens a board made before goals existed, and adds the column without losing a task', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-old-'));
    const file = path.join(dir, 'board.db');
    try {
      const first = new BoardStore(file);
      first.insert(taskOf('TASK-OLD', { status: 'backlog', assignee: null, origin: 'human' }), 1);
      first.close();
      // What the schema was before: no goal column
      const raw = new Database(file);
      raw.exec('DROP INDEX board_tasks_by_goal; ALTER TABLE board_tasks DROP COLUMN goal_id; DROP TABLE board_goals;');
      raw.close();

      const reopened = new BoardStore(file);
      expect(reopened.get('TASK-OLD')).toMatchObject({ title: 'TASK-OLD', goalId: null });
      reopened.insertGoal({ ...base, id: 'GOAL-A', title: 'A' }, 2);
      reopened.insert(taskOf('TASK-NEW', { goalId: 'GOAL-A' }), 2);
      expect(reopened.get('TASK-NEW')!.goalId).toBe('GOAL-A');
      reopened.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
