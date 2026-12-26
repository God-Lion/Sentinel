import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { BoardStore, type NewTaskRecord } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { DEFAULT_PRIORITY_WEIGHTS, type SchedulePlan } from '../src/core/board/planning_types.js';
import { resolvePriorityWeights, assessTaskPriority } from '../src/core/board/priority.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { FakeLauncher } from './support/fake_launcher.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DONE_REPORT = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done', usage: { totalTokens: 0 } };

const baseRecord = (id: string, extra: Partial<NewTaskRecord> = {}): NewTaskRecord => ({
  id,
  app: 'godlion',
  title: `Task ${id}`,
  description: 'Do the thing',
  status: 'backlog',
  assignee: null,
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
  rootTaskId: id,
  depth: 0,
  sourceArtifactIds: [],
  fingerprint: null,
  createdByRunId: null,
  ...extra,
});

const findEntry = (plan: SchedulePlan, taskId: string) => {
  for (const bucket of ['NOW', 'NEXT', 'LATER', 'BLOCKED'] as const) {
    const entry = plan.queues[bucket].find((e) => e.taskId === taskId);
    if (entry) return entry;
  }
  return undefined;
};

describe('Master Execution Engine (Wave 4 P1-P8)', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let clock: number;

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    clock = new Date(2026, 11, 25, 10, 0, 0).getTime();
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    board.saveSettings({ autoDerive: false, dailyBudgetUsd: 100, treeBudgetUsd: 1000 });
  });

  afterEach(() => {
    store.close();
  });

  const newTodo = (extra: Record<string, unknown> = {}) => board.create('godlion', { description: 'Do the thing', assignee: { kind: 'team' }, ...extra });
  const finish = async (id: string, report: Record<string, unknown> = DONE_REPORT) => {
    launcher.finish(id, { report: report as never });
    await board.settled();
  };

  describe('schema and migration', () => {
    it('migrates a legacy board_tasks table additively and reopens idempotently', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-board-'));
      const file = path.join(dir, 'board.db');
      try {
        const legacy = new Database(file);
        legacy.exec(`CREATE TABLE board_tasks (
          id TEXT PRIMARY KEY, app TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL,
          assignee TEXT, priority INTEGER NOT NULL, high_impact INTEGER NOT NULL, autonomous INTEGER NOT NULL,
          target_directory TEXT NOT NULL, workspace_root TEXT, budget_usd REAL NOT NULL, verification_commands TEXT,
          require_changes INTEGER NOT NULL, reference_artifact_ids TEXT, origin TEXT NOT NULL, created_by TEXT NOT NULL,
          parent_task_id TEXT, root_task_id TEXT NOT NULL, depth INTEGER NOT NULL, source_artifact_ids TEXT NOT NULL,
          fingerprint TEXT, created_by_run_id INTEGER, goal_id TEXT, note TEXT, result TEXT, artifact_ids TEXT NOT NULL,
          tokens_spent INTEGER NOT NULL, cost_usd REAL NOT NULL, claimed_by TEXT, started_at INTEGER, finished_at INTEGER,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL
        )`);
        legacy.close();

        const first = new BoardStore(file);
        first.insert(baseRecord('LEGACY-1'), 1000);
        const migrated = first.get('LEGACY-1');
        expect(migrated).toMatchObject({ projectId: null, milestoneId: null, deadlineAt: null, estimatedMinutes: null, acceptanceCriteria: null, riskReduction: 0 });
        const project = first.planning().insertProject({ app: 'godlion', title: 'P', objective: 'Migrated', priority: 1 }, 2000);
        expect(first.planning().listProjects()).toHaveLength(1);
        expect(first.planning().getState('missing')).toBeUndefined();
        first.planning().setState('probe', 'ok', 3000);
        first.close();

        const second = new BoardStore(file);
        expect(second.get('LEGACY-1')?.title).toBe('Task LEGACY-1');
        expect(second.planning().getProject(project.id)?.objective).toBe('Migrated');
        expect(second.planning().getState('probe')).toBe('ok');
        expect(second.planning().listDependencies()).toEqual([]);
        expect(second.planning().topologicalOrder(['LEGACY-1'])).toEqual({ order: ['LEGACY-1'], cyclic: [] });
        second.close();

        const raw = new Database(file);
        const cols = (raw.prepare('PRAGMA table_info(board_tasks)').all() as Array<{ name: string }>).map((c) => c.name);
        expect(cols).toEqual(expect.arrayContaining(['project_id', 'milestone_id', 'deadline_at', 'estimated_minutes', 'acceptance_criteria', 'risk_reduction']));
        const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
        expect(tables).toEqual(expect.arrayContaining(['board_projects', 'board_milestones', 'board_task_dependencies', 'board_scheduling_decisions', 'board_schedule_state']));
        raw.close();
      } finally {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });
  });

  describe('P1 hierarchy', () => {
    it('creates projects, milestones and tasks with the new planning fields, validating links', () => {
      const due = new Date(clock + 7 * DAY).toISOString();
      const project = board.execution.createProject('godlion', { title: 'Release 2', objective: 'Ship Release 2 safely', dueAt: due, priority: 2 });
      expect(project).toMatchObject({ app: 'godlion', title: 'Release 2', objective: 'Ship Release 2 safely', status: 'active', priority: 2, dueAt: due, goalId: null });
      expect(board.execution.projects('godlion').map((p) => p.id)).toContain(project.id);

      const milestone = board.execution.createMilestone({ projectId: project.id, title: 'Beta', description: 'Beta cut', dueAt: clock + 3 * DAY });
      expect(milestone).toMatchObject({ projectId: project.id, title: 'Beta', status: 'pending', dueAt: new Date(clock + 3 * DAY).toISOString() });
      expect(board.execution.milestones(project.id)).toHaveLength(1);

      const deadline = new Date(clock + 2 * DAY).toISOString();
      const task = newTodo({
        title: 'Build beta',
        projectId: project.id,
        milestoneId: milestone.id,
        deadlineAt: deadline,
        estimatedMinutes: 90,
        acceptanceCriteria: 'All beta tests pass',
        riskReduction: 40,
      });
      expect(task).toMatchObject({
        projectId: project.id,
        milestoneId: milestone.id,
        deadlineAt: deadline,
        estimatedMinutes: 90,
        acceptanceCriteria: 'All beta tests pass',
        riskReduction: 40,
      });

      // A milestone alone derives its project
      const derived = newTodo({ title: 'Derived project', milestoneId: milestone.id });
      expect(derived.projectId).toBe(project.id);

      // Task fields can be changed through the normal update path
      const edited = board.update(task.id, { estimatedMinutes: 45, deadlineAt: clock + 12 * HOUR, acceptanceCriteria: 'Smoke pass', riskReduction: 10 });
      expect(edited).toMatchObject({ estimatedMinutes: 45, deadlineAt: new Date(clock + 12 * HOUR).toISOString(), acceptanceCriteria: 'Smoke pass', riskReduction: 10 });

      // Validation of unknown links and bad values
      expect(() => newTodo({ projectId: 'PROJ-NOPE' })).toThrow(/Unknown project/);
      expect(() => newTodo({ milestoneId: 'MS-NOPE' })).toThrow(/Unknown milestone/);
      expect(() => board.update(task.id, { estimatedMinutes: -5 })).toThrow(/estimatedMinutes/);
      expect(() => board.update(task.id, { riskReduction: 150 })).toThrow(/riskReduction/);
      expect(() => board.update(task.id, { deadlineAt: 'not-a-date' })).toThrow(/deadlineAt/);
      expect(() => board.update(task.id, { milestoneId: 'MS-NOPE' })).toThrow(/Unknown milestone/);

      const updatedMilestone = board.execution.updateMilestone(milestone.id, { status: 'complete', description: 'Shipped' });
      expect(updatedMilestone).toMatchObject({ status: 'complete', description: 'Shipped' });
      board.execution.updateProject(project.id, { status: 'complete' });
      expect(board.execution.getProject(project.id).status).toBe('complete');

      board.execution.removeMilestone(milestone.id);
      expect(store.get(derived.id)?.milestoneId).toBeNull();
      board.execution.removeProject(project.id);
      expect(store.get(task.id)?.projectId).toBeNull();
      expect(board.execution.milestones(project.id)).toEqual([]);
    });
  });

  describe('P2 dependency DAG', () => {
    it('rejects self, unknown and cyclic dependencies and returns a topological order', () => {
      const a = newTodo({ title: 'A' });
      const b = newTodo({ title: 'B' });
      const c = newTodo({ title: 'C' });

      expect(() => board.execution.addDependency(a.id, { dependsOnTaskId: a.id })).toThrow(/itself/);
      try {
        board.execution.addDependency(a.id, { dependsOnTaskId: a.id });
      } catch (err) {
        expect(err).toBeInstanceOf(ServiceError);
        expect((err as ServiceError).status).toBe(400);
      }
      expect(() => board.execution.addDependency(a.id, { dependsOnTaskId: 'NOPE' })).toThrow(/Unknown prerequisite/);

      expect(board.execution.addDependency(a.id, { dependsOnTaskId: b.id }).created).toBe(true);
      expect(board.execution.addDependency(b.id, { dependsOnTaskId: c.id }).created).toBe(true);
      expect(board.execution.addDependency(a.id, { dependsOnTaskId: b.id }).created).toBe(false);
      expect(board.execution.dependencies()).toHaveLength(2);
      expect(board.execution.topologicalOrder([a.id, b.id, c.id])).toEqual({ order: [c.id, b.id, a.id], cyclic: [] });

      try {
        board.execution.addDependency(c.id, { dependsOnTaskId: a.id });
        throw new Error('expected a cycle rejection');
      } catch (err) {
        expect(err).toBeInstanceOf(ServiceError);
        const serviceErr = err as ServiceError;
        expect(serviceErr.status).toBe(409);
        expect(serviceErr.message).toMatch(/cycle/);
        expect(serviceErr.details?.cycle).toEqual([c.id, a.id, b.id, c.id]);
      }

      expect(board.execution.topologicalOrder([a.id, b.id, c.id]).order).toEqual([c.id, b.id, a.id]);
      board.execution.removeDependency(b.id, c.id);
      expect(board.execution.dependencies()).toHaveLength(1);
      expect(() => board.execution.removeDependency(b.id, c.id)).toThrow(/No dependency/);

      // Deleting a task removes its edges in both directions
      board.update(c.id, { status: 'backlog' });
      board.remove(a.id);
      expect(board.execution.dependencies()).toEqual([]);
    });
  });

  describe('P3 priority engine', () => {
    it('uses the six weighted factors, normalises custom weights and explains the score', () => {
      expect(resolvePriorityWeights()).toEqual(DEFAULT_PRIORITY_WEIGHTS);
      expect(Object.values(DEFAULT_PRIORITY_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
      const custom = resolvePriorityWeights({ strategicImportance: 80, urgency: 20, dependencies: 20, expectedImpact: 10, availableResources: 10, riskReduction: 10 });
      expect(custom.strategicImportance).toBeGreaterThan(custom.urgency);
      expect(Object.values(custom).reduce((a, b) => a + b, 0)).toBeCloseTo(100, 0);

      const assessment = assessTaskPriority({
        task: {
          id: 'T1',
          priority: 2,
          highImpact: true,
          riskReduction: 80,
          deadlineAt: clock + 2 * HOUR,
          effectiveDeadlineAt: clock + 2 * HOUR,
          deadlineSource: 'task',
          estimatedMinutes: 30,
          status: 'todo',
          acceptanceCriteria: 'Verified',
        },
        now: clock,
        dependents: [{ id: 'T2', priority: 2, highImpact: true, deadlineAt: null }],
        resourceScore: 100,
        resourceNotes: ['2 slots free'],
        resourceDeferred: false,
        hardConstraints: [],
      });
      expect(assessment.factors.map((f) => f.key)).toEqual([
        'strategicImportance',
        'urgency',
        'dependencies',
        'expectedImpact',
        'availableResources',
        'riskReduction',
      ]);
      expect(assessment.factors.map((f) => f.weightPct)).toEqual([30, 20, 20, 15, 10, 5]);
      expect(assessment.factors.find((f) => f.key === 'urgency')?.score).toBe(90);
      expect(assessment.factors.find((f) => f.key === 'dependencies')?.score).toBe(80);
      expect(assessment.factors.find((f) => f.key === 'riskReduction')?.score).toBe(80);
      expect(assessment.score).toBe(87);
      const weighted = assessment.factors.reduce((sum, f) => sum + (f.score * f.weightPct) / 100, 0);
      expect(assessment.score).toBeCloseTo(weighted, 1);
      expect(assessment.executable).toBe(true);
      expect(assessment.rationale).toContain('Weighted score 87/100');
      expect(assessment.rationale).toContain('Priority is not execution order');
      expect(assessment.factors.find((f) => f.key === 'urgency')?.rationale).toContain('deadline in');
    });
  });

  describe('P4/P5 queues and resources', () => {
    it('classifies NOW, NEXT, LATER and BLOCKED under hard constraints and orders by explainable score', () => {
      const ready = newTodo({ title: 'Ready high', priority: 2, estimatedMinutes: 30, riskReduction: 50, acceptanceCriteria: 'Check', deadlineAt: clock + 2 * HOUR });
      const low = newTodo({ title: 'Ready low', priority: 0 });
      const base = newTodo({ title: 'Done base', priority: 1 });
      store.update(base.id, { status: 'done' }, clock);
      const waiting = newTodo({ title: 'Waiting prerequisite' });
      const next = newTodo({ title: 'Nearly ready' });
      board.execution.addDependency(next.id, { dependsOnTaskId: base.id });
      board.execution.addDependency(next.id, { dependsOnTaskId: waiting.id });
      const blocked = newTodo({ title: 'Blocked by prerequisite' });
      board.execution.addDependency(blocked.id, { dependsOnTaskId: waiting.id });
      const approval = newTodo({ title: 'Approval needed', highImpact: true, priority: 2 });
      const backlog = board.create('godlion', { description: 'An idea', status: 'backlog', priority: 2 });

      const plan = board.execution.viewSchedule();
      expect(plan.queues.NOW.map((e) => e.taskId)).toEqual([ready.id, waiting.id, low.id]);
      expect(plan.queues.LATER.map((e) => e.taskId)).toEqual([backlog.id]);
      expect(plan.queues.NEXT.map((e) => e.taskId)).toEqual([next.id]);
      expect(plan.queues.BLOCKED.map((e) => e.taskId).sort()).toEqual([blocked.id, approval.id].sort());

      const nextEntry = findEntry(plan, next.id)!;
      expect(nextEntry.bucket).toBe('NEXT');
      expect(nextEntry.bucketReason).toMatch(/prerequisites nearly complete/);
      expect(nextEntry.incompleteDependencies).toContain(waiting.id);
      expect(nextEntry.priority.hardConstraints).toContain(`dependency_incomplete:${waiting.id}`);

      const blockedEntry = findEntry(plan, blocked.id)!;
      expect(blockedEntry.bucketReason).toMatch(/waiting on prerequisites/);
      expect(blockedEntry.blockedBy).toEqual([waiting.id]);
      expect(blockedEntry.priority.executable).toBe(false);

      const approvalEntry = findEntry(plan, approval.id)!;
      expect(approvalEntry.priority.hardConstraints).toContain('approval_required');
      expect(approvalEntry.bucketReason).toMatch(/approval required/);

      const readyEntry = findEntry(plan, ready.id)!;
      expect(readyEntry.bucket).toBe('NOW');
      expect(readyEntry.bucketReason).toMatch(/ready: prerequisites complete/);
      expect(readyEntry.priority.executable).toBe(true);
      expect(readyEntry.score).toBeGreaterThan(findEntry(plan, low.id)!.score);
      expect(readyEntry.estimatedMinutes).toBe(30);
      expect(readyEntry.calibratedEstimate).toMatchObject({ rawEstimateMinutes: 30, calibratedEstimateMinutes: 30, applied: false, sampleCount: 0, basis: 'estimate_adjusted_by_measured_history' });
      expect(readyEntry.calibratedEstimate?.disclaimer).toMatch(/remains an estimate/);
      expect(readyEntry.resourceDemand.basis).toBe('heuristic_estimate_from_task_fields');
      expect(readyEntry.resourceDemand.caveat).toMatch(/not a measurement/);
      expect(plan.queues.NOW[0].priority.rationale).toContain('Weighted score');

      // Estimates are never represented as measurements
      expect(plan.daily.notes.join(' ')).toMatch(/estimates/i);
      expect(plan.weekly.notes.join(' ')).toMatch(/estimates/i);
      expect(plan.durationCalibration.status).toBe('insufficient_data');
    });

    it('defers ready work to LATER when slots, budget or external pressure leave no resources', async () => {
      const running = newTodo({ title: 'Running task' });
      const queued = newTodo({ title: 'Queued task' });
      board.run(running.id);
      try {
        const busy = board.execution.viewSchedule();
        expect(busy.resources).toMatchObject({ maxConcurrent: 1, runningCount: 1, slotsAvailable: 0, defer: true });
        expect(findEntry(busy, running.id)?.bucket).toBe('NOW');
        expect(findEntry(busy, running.id)?.bucketReason).toMatch(/currently running/);
        expect(findEntry(busy, queued.id)?.bucket).toBe('LATER');
        expect(findEntry(busy, queued.id)?.bucketReason).toMatch(/insufficient resources/);
        expect(findEntry(busy, queued.id)?.bucketReason).toMatch(/no free execution slots/);
        expect(busy.daily.items.some((i) => i.taskId === queued.id)).toBe(false);

        await finish(running.id);
        const free = board.execution.viewSchedule();
        expect(free.resources.slotsAvailable).toBe(1);
        expect(findEntry(free, queued.id)?.bucket).toBe('NOW');
      } finally {
        await board.settled();
      }

      // External deferral (e.g. voice session holding VRAM) sends ready work to LATER, not BLOCKED
      const deferred = board.execution.viewSchedule({ externalDeferReason: 'Live voice session active' });
      expect(deferred.resources.externalDeferReason).toBe('Live voice session active');
      expect(deferred.resources.defer).toBe(true);
      expect(findEntry(deferred, queued.id)?.bucket).toBe('LATER');
      expect(findEntry(deferred, queued.id)?.bucketReason).toContain('Live voice session active');
      expect(findEntry(deferred, queued.id)?.priority.hardConstraints).toEqual([]);

      // Exhausted daily budget also defers ready work
      board.saveSettings({ dailyBudgetUsd: 0 });
      const noBudget = board.execution.viewSchedule();
      expect(noBudget.resources.dailyBudgetExhausted).toBe(true);
      expect(findEntry(noBudget, queued.id)?.bucket).toBe('LATER');
      expect(findEntry(noBudget, queued.id)?.bucketReason).toMatch(/daily budget exhausted/);
    });
  });

  describe('P4/P6 recalculation and decision log', () => {
    it('records why decisions changed on create, deadline/priority change, dependency change, completion and emergency', async () => {
      const a = newTodo({ title: 'Task A', priority: 1 });
      const initial = board.execution.recentDecisions(200, a.id);
      expect(initial.some((d) => d.kind === 'task_entered_plan' && d.queue === 'NOW')).toBe(true);
      const initialDecision = initial.find((d) => d.kind === 'task_entered_plan')!;
      expect(initialDecision.reason).toContain('NOW');
      expect(initialDecision.detail?.factors).toHaveLength(6);
      expect((initialDecision.detail?.factors as Array<{ key: string }>).map((f) => f.key)).toContain('strategicImportance');

      // Deadline change => rescored with urgency explanation
      clock += 1000;
      board.update(a.id, { deadlineAt: clock + HOUR });
      const afterDeadline = board.execution.recentDecisions(200, a.id);
      const rescored = afterDeadline.find((d) => d.kind === 'rescored');
      expect(rescored).toBeDefined();
      expect(rescored!.reason).toMatch(/Score/);
      expect((rescored!.detail?.previous as { score: number }).score).toBeLessThan(rescored!.score!);

      // Priority change => rescored again
      board.update(a.id, { priority: 2 });
      expect(board.execution.recentDecisions(200, a.id).filter((d) => d.kind === 'rescored').length).toBeGreaterThanOrEqual(2);

      // Dependency change => dependent enters BLOCKED and the change is recorded
      const b = newTodo({ title: 'Task B', priority: 2 });
      expect(findEntry(board.execution.viewSchedule(), b.id)?.bucket).toBe('NOW');
      board.execution.addDependency(b.id, { dependsOnTaskId: a.id });
      const bAfterDep = board.execution.recentDecisions(200, b.id);
      const nowToBlocked = bAfterDep.find((d) => d.kind === 'bucket_changed' && d.reason.includes('NOW -> BLOCKED'));
      expect(nowToBlocked).toBeDefined();
      expect(nowToBlocked!.reason).toMatch(/waiting on prerequisites/);
      expect(findEntry(board.execution.viewSchedule(), b.id)?.bucket).toBe('BLOCKED');

      // Completion => B unblocks, A leaves the schedule, and both are recorded
      clock += 1000;
      board.run(a.id);
      clock += 10 * 60_000;
      await finish(a.id);
      const afterDone = board.execution.recentDecisions(500);
      expect(findEntry(board.execution.viewSchedule(), b.id)?.bucket).toBe('NOW');
      expect(afterDone.some((d) => d.taskId === b.id && d.kind === 'bucket_changed' && d.reason.includes('BLOCKED -> NOW'))).toBe(true);
      expect(afterDone.some((d) => d.taskId === a.id && d.kind === 'task_left_schedule' && d.reason.includes('done'))).toBe(true);
      const summary = afterDone.find((d) => d.taskId === null && d.kind === 'plan_updated' && d.reason.includes('task_settled'));
      expect(summary).toBeDefined();
      expect(summary!.reason).toMatch(/NOW \d+, NEXT \d+, LATER \d+, BLOCKED \d+/);

      // Goal addition triggers a recalculation even when no task changed
      const goal = board.createGoal('godlion', { objective: 'Grow usage', successCriteria: '10% more sessions' });
      expect(goal.id).toBeTruthy();
      const afterGoal = board.execution.recentDecisions(500);
      expect(afterGoal.some((d) => d.taskId === null && d.reason.includes('goal_added'))).toBe(true);

      // Emergency is recorded and forces urgency/alert in the schedule
      const emergency = board.execution.recordEmergency('production incident');
      expect(emergency.resources.emergency).toBe(true);
      expect(emergency.decisions.some((d) => d.kind === 'plan_recalculated' && d.reason.includes('emergency:production incident'))).toBe(true);
      expect(board.execution.recentDecisions(500).some((d) => d.kind === 'emergency_declared' && d.reason === 'production incident')).toBe(true);
      const inspected = findEntry(emergency, b.id)!;
      expect(inspected.priority.factors.find((f) => f.key === 'urgency')?.rationale).toContain('emergency declared');
    });
  });

  describe('P6/P8 daily/weekly plans, progress and calibration', () => {
    it('builds capacity-bounded daily and weekly plans from NOW/NEXT without discarding work', () => {
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) ids.push(newTodo({ title: `Task ${i}`, estimatedMinutes: 120 }).id);
      const plan = board.execution.viewSchedule({ dailyCapacityMinutes: 180 });
      expect(plan.daily.availableMinutes).toBe(180);
      expect(plan.daily.items).toHaveLength(1);
      expect(plan.daily.plannedItemCount).toBe(1);
      expect(plan.daily.plannedEstimateMinutes).toBe(120);
      expect(plan.daily.deferred).toHaveLength(7);
      expect(plan.daily.deferred.every((d) => /beyond daily capacity/.test(d.reason))).toBe(true);
      expect(plan.daily.notes.join(' ')).toMatch(/planning bound.*not a measurement/i);

      expect(plan.weekly.days).toHaveLength(7);
      expect(plan.weekly.days[0].items).toHaveLength(1);
      expect(plan.weekly.days[0].estimateMinutes).toBe(120);
      expect(plan.weekly.days.filter((d) => d.items.length === 1)).toHaveLength(7);
      expect(plan.weekly.days[6].items[0].taskId).toBeTruthy();
      expect(plan.weekly.unscheduledTaskIds).toHaveLength(1);
      expect(plan.weekly.counts).toEqual({ NOW: 8, NEXT: 0, LATER: 0, BLOCKED: 0 });
      expect(new Set([...plan.daily.items.map((i) => i.taskId), ...plan.daily.deferred.map((d) => d.taskId)])).toEqual(new Set(ids));
    });

    it('reports completed, unfinished, delayed and blocked work with estimated vs measured durations', async () => {
      const done = newTodo({ title: 'Finished with estimate', estimatedMinutes: 30 });
      const overdue = newTodo({ title: 'Overdue task', deadlineAt: clock - 2 * HOUR });
      const blocked = newTodo({ title: 'Needs approval', highImpact: true });
      const blocker = newTodo({ title: 'Blocker' });
      const waiting = newTodo({ title: 'Waiting on blocker' });
      board.execution.addDependency(waiting.id, { dependsOnTaskId: blocker.id });

      board.run(done.id);
      clock += 45 * 60_000;
      await finish(done.id);

      const report = board.execution.progress();
      expect(report.generatedAt).toBe(new Date(clock).toISOString());
      expect(report.counts.completed).toBe(1);
      const completed = report.completed.find((c) => c.taskId === done.id)!;
      expect(completed).toMatchObject({ estimatedMinutes: 30, actualMinutes: 45, varianceMinutes: 15, comparison: 'estimate_and_measured' });
      expect(report.delayed.map((d) => d.taskId)).toContain(overdue.id);
      expect(report.delayed.find((d) => d.taskId === overdue.id)?.hoursOverdue).toBe(2.75);
      expect(report.blocked.map((b) => b.taskId).sort()).toEqual([blocked.id, waiting.id].sort());
      expect(report.unfinished.map((u) => u.taskId).sort()).toEqual([overdue.id, blocked.id, blocker.id, waiting.id].sort());
      expect(report.nextBestAction).not.toBeNull();
      expect(report.notes.join(' ')).toMatch(/estimates.*measured/i);
    });

    it('calibrates estimates from measured run durations once enough samples exist and keeps them labelled as estimates', async () => {
      const specs = [
        { estimate: 20, actual: 30 },
        { estimate: 30, actual: 60 },
        { estimate: 40, actual: 50 },
      ];
      for (const [index, spec] of specs.entries()) {
        const task = newTodo({ title: `Sample ${index}`, estimatedMinutes: spec.estimate });
        board.run(task.id);
        clock += spec.actual * 60_000;
        await finish(task.id);
      }

      const calibration = board.execution.durationCalibration();
      expect(calibration).toMatchObject({
        basis: 'measured_run_durations_vs_recorded_estimates',
        status: 'ready',
        sampleCount: 3,
        ratio: 1.56,
        estimateMeanMinutes: 30,
        actualMeanMinutes: 46.67,
        meanAbsolutePercentageError: 58.33,
      });
      expect(calibration.byApp.godlion).toMatchObject({ sampleCount: 3, ratio: 1.56 });
      expect(calibration.note).toMatch(/Calibrated values remain estimates/);

      const target = newTodo({ title: 'Calibrated target', estimatedMinutes: 20 });
      const plan = board.execution.viewSchedule();
      expect(plan.durationCalibration.status).toBe('ready');
      const entry = findEntry(plan, target.id)!;
      expect(entry.estimatedMinutes).toBe(20);
      expect(entry.calibratedEstimate).toMatchObject({
        rawEstimateMinutes: 20,
        calibratedEstimateMinutes: 31.2,
        ratio: 1.56,
        sampleCount: 3,
        applied: true,
        basis: 'estimate_adjusted_by_measured_history',
      });
      expect(entry.calibratedEstimate?.disclaimer).toMatch(/estimate adjusted by measured historical run durations; it is not a measurement/);
      expect(plan.daily.plannedEstimateMinutes).toBe(31.2);
    });
  });

  describe('execution guard', () => {
    it('keeps Autopilot from starting a task whose prerequisite is not done', async () => {
      const prereq = board.create('godlion', { description: 'Prerequisite not ready', status: 'backlog' });
      const dependent = newTodo({ title: 'Dependent high', priority: 2 });
      board.execution.addDependency(dependent.id, { dependsOnTaskId: prereq.id });
      board.saveSettings({ autopilotEnabled: true });
      const logs: string[] = [];
      const autopilot = new Autopilot({
        board,
        store,
        launcher,
        now: () => clock,
        tickMs: 1e9,
        followUpMs: 1e9,
        log: (_level, message) => logs.push(message),
      });
      try {
        await autopilot.tick();
        expect(store.running()).toEqual([]);
        expect(logs.some((l) => l.includes('waiting on prerequisite'))).toBe(true);
      } finally {
        autopilot.stop();
      }
    });
  });
});
