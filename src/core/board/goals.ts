/**
 * Goals of the Task Board: what a person wants achieved, and the planning rounds that turn it into tasks. Split from `BoardService`,
 * which keeps the public front for it; nothing here knows about running a task.
 */
import { ServiceError } from '../server/initiative_service.js';
import { goalCostKey, type BoardStore, type GoalPatch, type GoalRecord, type TaskRecord } from './store.js';
import { checkCreate, DraftError, sanitizeDraft, type DraftRecord } from './guards.js';
import { backoffMs } from './failures.js';
import type { Alerts } from './alerts.js';
import { buildGoalPlannerInput } from './goal_planner.js';
import type { GoalPlan } from '../app/handoffs.js';
import type { BoardGoal } from './types.js';
import { MAX_PLAN_FAILURES, MAX_GOAL_FAILURES, MAX_GOAL_TEXT_CHARS, MAX_TITLE_CHARS } from './limits.js';
import { messageOf, asRecord, clip, titleFrom, newGoalId, newTaskId } from './helpers.js';
import type { BoardLauncher, BoardServiceOptions } from './contracts.js';
import { goalTextOf, goalBudgetOf, goalRoundsOf, priorityOf, textOf } from './input.js';

export interface GoalDirectorOptions {
  store: BoardStore;
  launcher: BoardLauncher;
  clock: () => number;
  alerts: Alerts | undefined;
  log: NonNullable<BoardServiceOptions['log']>;
  /** Ids of the work being planned, shared with the board so it can tell planning from running. */
  planningIds: Set<string>;
}

/** Goals: a person states an outcome, and the planner breaks it into tasks a round at a time, under the goal's own limits. */
export class GoalDirector {
  private readonly store: BoardStore;
  private readonly launcher: BoardLauncher;
  private readonly clock: () => number;
  private readonly alerts: Alerts | undefined;
  private readonly log: NonNullable<BoardServiceOptions['log']>;
  private readonly planningIds: Set<string>;

  constructor(options: GoalDirectorOptions) {
    this.store = options.store;
    this.launcher = options.launcher;
    this.clock = options.clock;
    this.alerts = options.alerts;
    this.log = options.log;
    this.planningIds = options.planningIds;
  }

  private requireGoal(id: string): GoalRecord {
    const goal = this.store.getGoal(id);
    if (!goal) throw new ServiceError(404, `Unknown goal '${id}'`);
    return goal;
  }

  /** A goal as the API shows it: what it is, what it has cost, and where its tasks stand. */
  private goalView(record: GoalRecord): BoardGoal {
    const counts = this.store.goalCounts(record.id);
    return {
      id: record.id,
      app: record.app,
      title: record.title,
      objective: record.objective,
      successCriteria: record.successCriteria,
      status: record.status,
      ...(record.statusNote && { statusNote: record.statusNote }),
      budgetUsd: record.budgetUsd,
      spentUsd: this.store.goalSpentUsd(record.id),
      autoQueue: record.autoQueue,
      rounds: record.rounds,
      maxRounds: record.maxRounds,
      priority: record.priority,
      highImpact: record.highImpact,
      targetDirectory: record.targetDirectory,
      ...(record.workspaceRoot && { workspaceRoot: record.workspaceRoot }),
      ...(record.progress && { progress: record.progress }),
      ...counts,
      ...(record.lastPlannedAt !== null && { lastPlannedAt: new Date(record.lastPlannedAt).toISOString() }),
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
    };
  }

  goals(app?: string): BoardGoal[] {
    return this.store.listGoals(app).map((g) => this.goalView(g));
  }

  getGoal(id: string): BoardGoal {
    return this.goalView(this.requireGoal(id));
  }

  /** A person's own goal. Nobody else makes one: not an agent, not the planner. */
  createGoal(app: string, raw: unknown): BoardGoal {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    // An unknown application is a 404
    this.launcher.assignableAgents(app);
    const objective = typeof body.objective === 'string' ? body.objective.trim() : '';
    if (!objective) throw new ServiceError(400, 'objective is required: say what the goal is to achieve');
    if (objective.length > MAX_GOAL_TEXT_CHARS) throw new ServiceError(400, `objective is longer than ${MAX_GOAL_TEXT_CHARS} characters`);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : titleFrom(objective);
    if (title.length > MAX_TITLE_CHARS) throw new ServiceError(400, `title is longer than ${MAX_TITLE_CHARS} characters`);
    const goal = this.store.insertGoal(
      {
        id: newGoalId(),
        app,
        title,
        objective,
        successCriteria: goalTextOf(body.successCriteria, 'successCriteria') ?? '',
        budgetUsd: goalBudgetOf(body.budgetUsd) ?? 5,
        autoQueue: body.autoQueue === true,
        maxRounds: goalRoundsOf(body.maxRounds) ?? 10,
        priority: priorityOf(body.priority),
        highImpact: body.highImpact === true,
        targetDirectory: textOf(body.targetDirectory, 'targetDirectory') ?? 'src',
        workspaceRoot: textOf(body.workspaceRoot, 'workspaceRoot') ?? null,
      },
      this.clock()
    );
    return this.goalView(goal);
  }

  /** Changes a goal. `status: 'active'` resumes one that is paused, blocked or complete, and gives it a clean start. */
  updateGoal(id: string, raw: unknown): BoardGoal {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const goal = this.requireGoal(id);
    const patch: GoalPatch = {};
    if (body.title !== undefined) {
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title || title.length > MAX_TITLE_CHARS) throw new ServiceError(400, `title must be 1-${MAX_TITLE_CHARS} characters`);
      patch.title = title;
    }
    if (body.objective !== undefined) {
      const objective = typeof body.objective === 'string' ? body.objective.trim() : '';
      if (!objective || objective.length > MAX_GOAL_TEXT_CHARS) throw new ServiceError(400, `objective must be 1-${MAX_GOAL_TEXT_CHARS} characters`);
      patch.objective = objective;
    }
    if (body.successCriteria !== undefined) patch.successCriteria = goalTextOf(body.successCriteria, 'successCriteria') ?? '';
    if (body.budgetUsd !== undefined) patch.budgetUsd = goalBudgetOf(body.budgetUsd);
    if (body.maxRounds !== undefined) patch.maxRounds = goalRoundsOf(body.maxRounds);
    if (body.autoQueue !== undefined) patch.autoQueue = body.autoQueue === true;
    if (body.priority !== undefined) patch.priority = priorityOf(body.priority);
    // Care can be added by anyone who may edit the goal, and taken off only by that same person: it is theirs
    if (body.highImpact !== undefined) patch.highImpact = body.highImpact === true;
    if (body.targetDirectory !== undefined) patch.targetDirectory = textOf(body.targetDirectory, 'targetDirectory') ?? goal.targetDirectory;
    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'paused') throw new ServiceError(400, "status must be 'active' or 'paused'");
      patch.status = body.status;
      if (body.status === 'active') Object.assign(patch, { statusNote: null, planFailures: 0, nextPlanAt: null });
    }
    const updated = this.store.updateGoal(id, patch, this.clock())!;
    if (patch.status === 'active') this.resolveGoalAlerts(id);
    return this.goalView(updated);
  }

  /** Deletes a goal. What was still waiting in To Do for it goes back to the Backlog; a task that is running carries on. */
  removeGoal(id: string): void {
    this.requireGoal(id);
    this.store.removeGoal(id, this.clock());
    this.resolveGoalAlerts(id);
  }

  /**
   * The next step for the one active goal that has waited longest and may be planned now: called by Autopilot when nothing on the
   * board is ready to run. Returns how many goals it planned (0 or 1). A goal that cannot go on stops itself and says why.
   */
  async planGoals(): Promise<number> {
    for (const goal of this.store.activeGoals(this.clock())) {
      // Work for it is still on the board: not ready for its next step
      if (this.store.goalCounts(goal.id).open > 0) continue;
      const reason = this.goalCannotGoOn(goal);
      if (reason) {
        this.stopGoal(goal, 'blocked', reason);
        continue;
      }
      await this.runGoalRound(goal, 'autopilot');
      return 1;
    }
    return 0;
  }

  /** A person asks for the goal's next step now, whether or not Autopilot is on. The same limits apply; a refusal says why. */
  async planGoalNow(id: string): Promise<BoardGoal> {
    const goal = this.requireGoal(id);
    if (goal.status !== 'active') throw new ServiceError(409, `A goal that is ${goal.status} is not planned: resume it first`);
    if (this.store.goalCounts(id).open > 0) throw new ServiceError(409, 'The goal still has tasks on the board; plan its next step when they are done');
    const reason = this.goalCannotGoOn(goal);
    if (reason) {
      this.stopGoal(goal, 'blocked', reason);
      throw new ServiceError(409, reason);
    }
    await this.runGoalRound(goal, 'human', true);
    return this.getGoal(id);
  }

  /** Why a goal may not be planned again, or undefined when it may. */
  private goalCannotGoOn(goal: GoalRecord): string | undefined {
    const spent = this.store.goalSpentUsd(goal.id);
    if (spent >= goal.budgetUsd) return `The goal has used its budget ($${spent.toFixed(2)} of $${goal.budgetUsd}). Raise the budget and resume it to carry on.`;
    if (goal.rounds >= goal.maxRounds) return `The goal has had its ${goal.maxRounds} planning rounds. Raise the limit and resume it to carry on.`;
    // The most recent tasks, newest first: how many failed before one finished
    let failedInARow = 0;
    for (const task of this.store.goalTasks(goal.id).reverse()) {
      if (task.status === 'done') break;
      if (task.status === 'failed') failedInARow++;
    }
    if (failedInARow >= MAX_GOAL_FAILURES) return `The last ${failedInARow} tasks made for this goal failed, with none finishing in between. Look at why they failed, then resume it.`;
    return undefined;
  }

  private stopGoal(goal: GoalRecord, status: 'blocked' | 'complete', note: string): void {
    this.store.updateGoal(goal.id, { status, statusNote: note }, this.clock());
    this.log(status === 'complete' ? 'info' : 'warn', `goal '${goal.title}' (${goal.id}) is ${status}: ${note}`);
    this.alerts?.raise({
      key: `goal-${status}:${goal.id}`,
      kind: status === 'complete' ? 'goal_complete' : 'goal_blocked',
      severity: status === 'complete' ? 'info' : 'warning',
      title: status === 'complete' ? `Goal '${goal.title}' is complete` : `Goal '${goal.title}' needs you`,
      detail: note,
    });
  }

  private resolveGoalAlerts(goalId: string): void {
    this.alerts?.resolve(`goal-blocked:${goalId}`);
    this.alerts?.resolve(`goal-complete:${goalId}`);
  }

  /** One planning round: the planner reads where the goal stands, and what it proposes is added under the goal's limits. */
  private async runGoalRound(goal: GoalRecord, trigger: 'human' | 'autopilot', rethrow = false): Promise<void> {
    const plan = this.launcher.planGoal;
    if (!plan) {
      this.stopGoal(goal, 'blocked', 'This application has no goal planner, so its goals cannot be worked on.');
      return;
    }
    const settings = this.store.settings();
    const key = goalCostKey(goal.id);
    this.planningIds.add(key);
    try {
      const spent = this.store.goalSpentUsd(goal.id);
      const prompt = buildGoalPlannerInput({
        goal,
        spentUsd: spent,
        tasks: this.store.goalTasks(goal.id),
        maxTasks: settings.maxTasksPerRun,
      });
      let planned: { plan: GoalPlan; totalTokens: number } | undefined;
      try {
        planned = await plan.call(this.launcher, goal.app, prompt, goal.workspaceRoot ?? undefined);
      } catch (err) {
        this.goalPlanFailed(goal, err);
        if (rethrow) throw new ServiceError(502, `The goal planner failed: ${messageOf(err)}`);
        return;
      }
      if (!planned) {
        this.stopGoal(goal, 'blocked', 'This application has no goal planner, so its goals cannot be worked on.');
        return;
      }

      // Charged like a run: to the day, and to the goal
      const now = this.clock();
      const costUsd = (planned.totalTokens / 1_000_000) * settings.usdPerMillionTokens;
      const runId = this.store.addRun({ taskId: key, rootTaskId: key, initiativeId: null, mode: 'planner', trigger, startedAt: now });
      this.store.finishRun(runId, { status: 'completed', tokens: planned.totalTokens, costUsd, finishedAt: now, detail: planned.plan.progress });

      const base: GoalPatch = { rounds: goal.rounds + 1, lastPlannedAt: now, progress: planned.plan.progress, planFailures: 0, nextPlanAt: null };
      const { verdict } = planned.plan;
      if (verdict === 'complete' || verdict === 'blocked') {
        this.store.updateGoal(goal.id, base, now);
        this.stopGoal({ ...goal, ...base, rounds: goal.rounds + 1 } as GoalRecord, verdict === 'complete' ? 'complete' : 'blocked', planned.plan.progress);
        return;
      }

      // The planner's own turn used up what was left: what it proposes is not added, and a person says whether to go on
      if (spent + costUsd >= goal.budgetUsd) {
        this.store.updateGoal(goal.id, base, now);
        this.stopGoal(goal, 'blocked', `The goal used its budget ($${(spent + costUsd).toFixed(2)} of $${goal.budgetUsd}) on this planning round, so its proposals were not added. Raise the budget and resume it to carry on.`);
        return;
      }

      const { created, refused } = this.addGoalTasks(goal, planned.plan, runId, spent + costUsd);
      this.store.updateGoal(goal.id, base, now);
      if (created === 0) {
        const why = refused.length > 0 ? refused.join(' ') : 'The planner proposed no task.';
        this.stopGoal(goal, 'blocked', `The planner had no usable next step. ${why}`);
        return;
      }
      this.log('info', `the planner added ${created} task(s) for goal '${goal.title}' (${goal.id}), round ${goal.rounds + 1}: ${planned.plan.progress}`);
      if (!goal.autoQueue) {
        this.alerts?.raise({
          key: `goal-review:${goal.id}:${goal.rounds + 1}`,
          kind: 'goal_review',
          severity: 'info',
          title: `Goal '${goal.title}' proposed ${created} task(s) for your review`,
          detail: 'They are in the Backlog. Move the ones you approve to To Do.',
        });
      }
    } finally {
      this.planningIds.delete(key);
    }
  }

  /** A goal's planning turn failed: try again later (a minute, doubling), and after a few in a row stop and ask a person. */
  private goalPlanFailed(goal: GoalRecord, err: unknown): void {
    const now = this.clock();
    const failures = goal.planFailures + 1;
    this.log('warn', `could not plan goal '${goal.title}' (${goal.id}): ${messageOf(err)}`);
    if (failures >= MAX_PLAN_FAILURES) {
      this.store.updateGoal(goal.id, { planFailures: failures }, now);
      this.stopGoal(goal, 'blocked', `The planner failed ${failures} times in a row: ${clip(messageOf(err), 300)}`);
      return;
    }
    this.store.updateGoal(goal.id, { planFailures: failures, nextPlanAt: now + backoffMs(failures) }, now);
  }

  /** Adds what the goal planner proposed, under the same limits as any work made without a person, and the goal's own budget. */
  private addGoalTasks(goal: GoalRecord, plan: GoalPlan, runId: number, spentUsd: number): { created: number; refused: string[] } {
    const settings = this.store.settings();
    const parent = goalParent(goal);
    const assignable = this.launcher.assignableAgents(goal.app);
    const refused: string[] = [];
    let created = 0;
    for (const proposed of plan.tasks) {
      let record: DraftRecord;
      try {
        record = sanitizeDraft(
          {
            title: proposed.title,
            description: `${proposed.description}\n\nWhy: ${proposed.rationale}`,
            assignee: proposed.assignee || undefined,
            priority: proposed.priority,
            targetDirectory: proposed.targetDirectory || undefined,
            highImpact: proposed.highImpact,
            dedupKey: proposed.dedupKey || undefined,
            sourceArtifactIds: proposed.sourceArtifactIds,
          },
          { app: goal.app, parent, assignable, origin: 'goal', createdBy: 'goal-planner', createdByRunId: runId }
        );
      } catch (err) {
        if (err instanceof DraftError) {
          refused.push(`A proposed task could not be used: ${err.message}`);
          continue;
        }
        throw err;
      }
      const reason = checkCreate({
        // The goal's budget is the one that bounds it, not the budget of one line of work
        settings: { ...settings, treeBudgetUsd: goal.budgetUsd },
        parent,
        askedThisRun: created,
        treeSpentUsd: spentUsd,
        openAgentTasks: this.store.openAgentTasks(goal.app),
        duplicate: this.store.findGoalDuplicate(goal.id, record.fingerprint!) ?? this.store.findDuplicate(goal.app, record.fingerprint!, ''),
      });
      if (reason) {
        refused.push(reason);
        continue;
      }
      const id = newTaskId();
      this.store.insert(
        {
          ...record,
          id,
          // Each task of a goal is the start of its own line of work, so follow-ups from it are bounded like any other
          rootTaskId: id,
          parentTaskId: null,
          depth: 0,
          goalId: goal.id,
          // Where it waits is the goal's choice: To Do (Autopilot starts it) or the Backlog (a person moves it on)
          status: goal.autoQueue && record.assignee ? 'todo' : 'backlog',
          createdByRunId: runId,
        },
        this.clock()
      );
      created++;
    }
    return { created, refused };
  }
}

/**
 * The task a goal's work hangs from, for the limits that look at a parent: it makes work one level below nothing (depth -1, so what
 * the planner adds is depth 0), at no higher priority than the goal's, and at least as careful as the goal asks.
 */
function goalParent(goal: GoalRecord): TaskRecord {
  return {
    id: goalCostKey(goal.id),
    app: goal.app,
    title: goal.title,
    description: goal.objective,
    status: 'running',
    assignee: null,
    priority: goal.priority,
    highImpact: goal.highImpact,
    autonomous: false,
    targetDirectory: goal.targetDirectory,
    workspaceRoot: goal.workspaceRoot,
    budgetUsd: 25000,
    verificationCommands: null,
    requireChanges: false,
    readOnly: false,
    referenceArtifactIds: null,
    origin: 'goal',
    createdBy: 'goal-planner',
    parentTaskId: null,
    rootTaskId: goalCostKey(goal.id),
    depth: -1,
    sourceArtifactIds: [],
    fingerprint: null,
    createdByRunId: null,
    goalId: goal.id,
    projectId: null,
    milestoneId: null,
    deadlineAt: null,
    estimatedMinutes: null,
    acceptanceCriteria: null,
    riskReduction: 0,
    note: null,
    result: null,
    artifactIds: [],
    tokensSpent: 0,
    costUsd: 0,
    claimedBy: null,
    startedAt: null,
    finishedAt: null,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    revision: 0,
  };
}
