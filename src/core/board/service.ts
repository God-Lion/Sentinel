/**
 * The operator's side of the Task Board, and the thing that turns a board task into a run.
 *
 * A board task is not a run: each run of it is an ordinary `InitiativeService.submit()` with the task's id as the
 * initiative id, so the approval gate, change policy, sandbox, journal and quality gate apply to it unchanged. The board
 * adds what a run does not have: a place to queue work, who it is for, and a durable record of how it ended.
 *
 * Nothing here lifts a gate. `autonomousDelegation` is honoured only for a task a person made (or imported from their own
 * earlier board): a task an agent made never carries it.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { ServiceError, runUsageDetailOf, type ApprovalDecisionInput } from '../server/initiative_service.js';
import type { ApprovalDiffSnapshot } from '../execution/approval_diff.js';
import type { RunReport } from '../server/app.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { BoardStore, CLAIMABLE, type NewTaskRecord, type TaskPatch, type TaskRecord } from './store.js';
import { checkCreate, DraftError, sanitizeDraft, type DraftRecord, type TaskDraft } from './guards.js';
import { setPrimarySlmBusy } from '../channels/slm_dispatcher.js';
import type { Alerts } from './alerts.js';
import { buildDigest, clipForChat, digestWindow, parseDigestTime, renderDigest, renderDigestSlack, type Digest, type DigestTime } from './digest.js';

/** The digest as a webhook message: markdown for Discord-style readers, Block Kit for Slack. */
const digestMessage = (digest: Digest) => ({ kind: 'daily_digest', title: 'Overnight digest', text: clipForChat(renderDigest(digest)), slack: renderDigestSlack(digest) });
import { buildPlannerInput, type PlannerArtifact } from './planner.js';
import { DEFAULT_BOARD_SETTINGS, type Assignee, type BoardGoal, type BoardSettings, type BoardSnapshot, type BoardTask, type TaskResult, type TaskStatus } from './types.js';
import { MAX_BUDGET_EXTENSION_USD, STOPPED_NOTE, DISCARDED_NOTE, LOST_NOTE, RESTART_NOTE, NO_DECISION_NOTE, MAX_RESTART_RETRIES, RESTART_AGAIN_NOTE, MS_PER_MINUTE, DEADLINE_GRACE_MS, deadlineNote, MS_PER_HOUR, STOP_GRACE_MS, MAX_TITLE_CHARS, MAX_DESCRIPTION_CHARS } from './limits.js';
import { claimantAlive, messageOf, asRecord, clip, titleFrom, newTaskId } from './helpers.js';
import type { BoardLaunchResult, BoardLauncher, BoardServiceOptions, SettledEvent, AgentTaskView } from './contracts.js';
import { openStatusOf, priorityOf, budgetOf, textOf, listOf, costLimitOf } from './input.js';
import { toView, toInitiative, runCostUsd } from './views.js';
import { isZeroDiffFailure } from './defaults.js';
import { GoalDirector } from './goals.js';
import { BacklogGrooming } from './grooming.js';
import { outcomeOf } from './outcome.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { canRunConcurrently, normalizeScopePath } from './concurrency.js';
import { resolveFastPathAssignee } from './fast_path.js';
import { parseEnvProbes, sweepBlockedTasks, type EnvProbeResult } from './env_probe.js';
import { buildTaskUpdatePatch, parseApprovalDecision, raiseApprovalWaitingAlert, raiseEnvBlockedAlert, runPreFlightEnvProbes, validateBoardSettingsPatch } from './service_ops.js';

// What the rest of the code base imports from here, though it now lives in a module of its own
export { toView, toInitiative, runCostUsd } from './views.js';
export { STOPPED_NOTE } from './limits.js';
export type { BoardLaunchResult, BoardLauncher, BoardServiceOptions, SettledEvent, AgentTaskView } from './contracts.js';

/** `board_meta` key: when the last scheduled digest went out. */
const DIGEST_SENT_META = 'digest_sent_at';

const PATH_LEASE_TTL_MS = 5 * 60_000;
const PATH_LEASE_HEARTBEAT_MS = 60_000;

export class BoardService {
  private readonly store: BoardStore;
  private readonly launcher: BoardLauncher;
  private readonly clock: () => number;
  private readonly artifactsOf: (taskId: string) => Promise<string[]>;
  private readonly artifactDocs: NonNullable<BoardServiceOptions['artifactDocs']>;
  private readonly recallMemory: BoardServiceOptions['recallMemory'];
  private readonly goalDirector: GoalDirector;
  readonly grooming: BacklogGrooming;
  private readonly settledListeners = new Set<(event: SettledEvent) => void>();
  private readonly createdListeners = new Set<(task: BoardTask) => void>();
  private readonly queueChangedListeners = new Set<() => void>();
  /** Tasks whose finished run the planner is reading. */
  private readonly planningIds = new Set<string>();
  private readonly log: NonNullable<BoardServiceOptions['log']>;
  /** Names this process in a task's claim. */
  readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 6)}`;
  /** Tasks the operator has asked to stop, so a run that ends any other way meanwhile is still recorded as stopped. */
  private readonly stopping = new Set<string>();
  /** Tasks stopped because their run outlived `runDeadlineMinutes`, so that stop is recorded as a failure, not as the operator's. */
  private readonly timedOut = new Set<string>();
  /** Tasks this process is running, so a restart's leftovers are told apart from live work. */
  private readonly live = new Set<string>();
  private readonly inflight = new Set<Promise<void>>();
  /** Tasks agents have asked for during a run, by the task that is running: queued when it ends well, dropped otherwise. */
  private readonly proposals = new Map<string, DraftRecord[]>();
  private readonly alerts: Alerts | undefined;
  private readonly digestAt: DigestTime | undefined;
  private digestInFlight = false;
  /** After a send that did not arrive: not again before this, so a down webhook is not tried at every tick. */
  private digestRetryAt = 0;

  constructor(options: BoardServiceOptions) {
    this.store = options.store;
    this.launcher = options.launcher;
    this.alerts = options.alerts;
    this.digestAt = parseDigestTime(options.digestAt);
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Board] ${message}`));
    this.artifactsOf =
      options.artifactsOf ??
      (async (taskId) => (await mnemoryClient.listArtifacts()).filter((a) => a.taskId === taskId).map((a) => a.artifactId));
    this.recallMemory = options.recallMemory;
    this.goalDirector = new GoalDirector({ store: this.store, launcher: this.launcher, clock: this.clock, alerts: this.alerts, log: this.log, planningIds: this.planningIds });
    this.grooming = new BacklogGrooming({ store: this.store, clock: this.clock, goals: () => this.goals() });
    this.artifactDocs =
      options.artifactDocs ??
      (async (taskId) =>
        (await mnemoryClient.listArtifacts())
          .filter((a) => a.taskId === taskId)
          .map((a) => ({ artifactId: a.artifactId, title: a.title, tags: a.tags ?? [], content: a.content, savedAt: Date.parse(a.updatedAt ?? a.createdAt) || 0 })));

    // Always release the primary SLM busy lock when no board task remains running
    this.onSettled((_event) => {
      if (this.live.size === 0) setPrimarySlmBusy(false);
    });
  }

  /** Called whenever a run of a task has ended or parked, with how it ended and what started it. Returns a function that stops listening. */
  onSettled(listener: (event: SettledEvent) => void): () => void {
    this.settledListeners.add(listener);
    return () => void this.settledListeners.delete(listener);
  }

  /** Called with every task a person makes on the board (not those agents, the planner or a schedule make). Returns a function that stops listening. */
  onCreated(listener: (task: BoardTask) => void): () => void {
    this.createdListeners.add(listener);
    return () => void this.createdListeners.delete(listener);
  }

  /** Called whenever runnable work may have entered `todo` or a blocking condition/slot cleared. */
  onQueueChanged(listener: () => void): () => void {
    this.queueChangedListeners.add(listener);
    return () => void this.queueChangedListeners.delete(listener);
  }

  /** True while the planner is reading a finished run: Autopilot does not start more work meanwhile, so what it proposes is seen first. */
  get planning(): boolean {
    return this.planningIds.size > 0;
  }

  /** Resolves when every run started so far has ended or parked (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  // ---- reading ----

  snapshot(app?: string): BoardSnapshot {
    const snapshot: BoardSnapshot = {
      revision: this.store.revision,
      tasks: this.tasks(app),
      goals: this.goals(app),
      running: this.store.runningIds(),
    };
    if (app !== undefined) {
      // A board is one profile's; say where the rest of the work is, so an empty tab is not mistaken for an empty system
      const elsewhere = this.store.taskCountsByApp();
      delete elsewhere[app];
      if (Object.keys(elsewhere).length > 0) snapshot.elsewhere = elsewhere;
    }
    return snapshot;
  }

  /** Just the tasks, newest first: `snapshot().tasks` without the goals, the running list and the counts it also works out. */
  tasks(app?: string): BoardTask[] {
    return this.store.list(app === undefined ? {} : { app }).map(toView);
  }

  /** The tasks in one status, newest first. */
  tasksWithStatus(status: TaskStatus): BoardTask[] {
    return this.store.list({ status }).map(toView);
  }

  get revision(): number {
    return this.store.revision;
  }

  get(id: string): BoardTask {
    return toView(this.require(id));
  }

  settings(): BoardSettings {
    return this.store.settings();
  }

  /** What happened in the last `hours` (default 12, at most a week): see `board/digest.ts`. */
  digest(hours = 12): Digest {
    const span = Math.min(Math.max(Number.isFinite(hours) ? hours : 12, 1), 168) * 3_600_000;
    const to = this.clock();
    return this.digestBetween(to - span, to);
  }

  /** Whether the digest goes out on a schedule: a time is set and there is a webhook to send it to. */
  get digestScheduled(): boolean {
    return this.digestAt !== undefined && this.alerts?.webhook === true;
  }

  /**
   * Posts the morning digest when today's time (`digestAt`) has passed and none went out since. Called from every Autopilot tick by
   * the server that holds the lease, so only one server sends. It is marked sent only once the webhook took it: a webhook that is
   * down is tried again after ten minutes, and the digest is still one GET away meanwhile. Never throws.
   */
  async sendDigestIfDue(): Promise<boolean> {
    if (!this.digestAt || !this.alerts?.webhook || this.digestInFlight) return false;
    const now = this.clock();
    if (now < this.digestRetryAt) return false;
    const window = digestWindow(now, this.store.getMeta(DIGEST_SENT_META), this.digestAt);
    if (!window.due) return false;
    this.digestInFlight = true;
    try {
      const sent = await this.alerts.push(digestMessage(this.digestBetween(window.since, now)));
      if (sent) {
        this.store.setMeta(DIGEST_SENT_META, now);
        this.log('info', 'the overnight digest was sent to the webhook');
      } else {
        this.digestRetryAt = now + 10 * MS_PER_MINUTE;
      }
      return sent;
    } catch (err) {
      this.digestRetryAt = now + 10 * MS_PER_MINUTE;
      this.log('warn', `the overnight digest could not be sent: ${messageOf(err)}`);
      return false;
    } finally {
      this.digestInFlight = false;
    }
  }

  /** Posts the digest now, whatever the schedule says, to try the webhook. Does not count as the day's digest. */
  async sendDigestNow(hours = 12): Promise<boolean> {
    if (!this.alerts?.webhook) return false;
    return this.alerts.push(digestMessage(this.digest(hours)));
  }

  private digestBetween(from: number, to: number): Digest {
    return buildDigest({
      from,
      to,
      finished: this.store.tasksFinishedSince(from),
      running: this.store.running(),
      awaiting: this.store.awaitingApproval(),
      todoCount: this.store.nextTodo().length,
      runs: this.store.runsSince(from),
      external: this.store.externalRunsSince(from),
      alerts: this.alerts?.recent(),
    });
  }

  saveSettings(raw: unknown): BoardSettings {
    const saved = this.store.saveSettings(validateBoardSettingsPatch(raw));
    this.notifyQueueChanged();
    return saved;
  }

  /** Puts every limit back to its default (the Autopilot switch stays as it is). */
  resetSettings(): BoardSettings {
    const saved = this.store.resetSettings();
    this.notifyQueueChanged();
    return saved;
  }

  /** Adds `amountUsd` to today's budget only. A person's decision to spend more, so it has a sane ceiling rather than none. */
  extendBudget(raw: unknown): BoardSettings {
    const amount = asRecord(raw)?.amountUsd;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) throw new ServiceError(400, 'amountUsd must be a number above 0');
    if (amount > MAX_BUDGET_EXTENSION_USD) throw new ServiceError(400, `amountUsd may be at most ${MAX_BUDGET_EXTENSION_USD} at a time`);
    this.store.extendBudget(Math.round(amount * 100) / 100, this.clock());
    this.notifyQueueChanged();
    return this.store.settings();
  }

  /** Starts counting today's spending from nothing. The runs keep their cost in the history. */
  resetSpending(): BoardSettings {
    this.store.resetSpending(this.clock());
    this.notifyQueueChanged();
    return this.store.settings();
  }

  // ---- the operator's side ----

  /** `by`: a card filed on another account than the operator's (the system's own, or a stranger on a chat channel), so the board shows where it came from. */
  create(app: string, raw: unknown, by?: { origin: 'agent' | 'human'; createdBy: string }): BoardTask {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    if (!description) throw new ServiceError(400, 'description is required');
    if (description.length > MAX_DESCRIPTION_CHARS) throw new ServiceError(400, `description is longer than ${MAX_DESCRIPTION_CHARS} characters`);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : titleFrom(description);
    if (title.length > MAX_TITLE_CHARS) throw new ServiceError(400, `title is longer than ${MAX_TITLE_CHARS} characters`);

    const assignee = this.assigneeOf(app, body.assignee);
    const status = body.status === undefined ? (assignee ? 'todo' : 'backlog') : openStatusOf(body.status);
    const highImpact = body.highImpact === true;
    const id = newTaskId();

    const created = toView(
      this.insert({
        id,
        app,
        title,
        description,
        status,
        assignee: status === 'todo' ? (assignee ?? { kind: 'team' }) : assignee,
        priority: priorityOf(body.priority),
        highImpact,
        autonomous: body.autonomous === true && !highImpact,
        targetDirectory: textOf(body.targetDirectory, 'targetDirectory') ?? 'src',
        workspaceRoot: textOf(body.workspaceRoot, 'workspaceRoot') ?? null,
        budgetUsd: budgetOf(body.budgetUsd),
        verificationCommands: listOf(body.verificationCommands, 'verificationCommands'),
        // An explicit `requireChanges: false` or `readOnly: true` is the operator's waiver; omitted derives.
        requireChanges: body.requireChanges === true,
        readOnly: body.readOnly === true || body.requireChanges === false,
        referenceArtifactIds: listOf(body.referenceArtifactIds, 'referenceArtifactIds'),
        envProbes: parseEnvProbes(body.envProbes),
        origin: by?.origin ?? 'human',
        createdBy: by?.createdBy ?? 'operator',
        parentTaskId: null,
        rootTaskId: id,
        depth: 0,
        sourceArtifactIds: [],
        fingerprint: null,
        createdByRunId: null,
      })
    );
    for (const listener of this.createdListeners) {
      try {
        listener(created);
      } catch (err) {
        this.log('warn', `a listener failed on the creation of ${id}: ${messageOf(err)}`);
      }
    }
    if (created.status === 'todo') this.notifyQueueChanged();
    return created;
  }

  /** Changes a task that is not running or waiting for a decision. */
  update(id: string, raw: unknown): BoardTask {
    const body = asRecord(raw);
    if (!body) throw new ServiceError(400, 'Body must be a JSON object');
    const task = this.require(id);
    if (task.status === 'running' || task.status === 'awaiting_approval') {
      throw new ServiceError(409, `A task that is ${task.status === 'running' ? 'running' : 'waiting for a decision'} cannot be changed; stop it first`);
    }
    const patch = buildTaskUpdatePatch(body, task, (app, a) => this.assigneeOf(app, a));
    const updated = toView(this.store.update(id, patch, this.clock())!);
    if (updated.status === 'todo') this.notifyQueueChanged();
    return updated;
  }

  remove(id: string): void {
    const task = this.require(id);
    if (task.status === 'running') throw new ServiceError(409, 'Stop the task before deleting it');
    // A run parked at the gate that is deleted will never report back, so it is discarded with the card
    if (task.status === 'awaiting_approval') {
      try {
        this.launcher.cancel(id);
      } catch {
        // the run is already gone
      }
    }
    this.store.remove(id);
  }

  /**
   * Starts a task now. The run goes on in the background: the caller gets the initiative id and follows the run through
   * `GET /api/initiatives/:id/events`. Throws 409 when the task cannot run from where it is, or another task is running.
   */
  run(id: string, trigger: 'human' | 'autopilot' = 'human'): { initiativeId: string } {
    const task = this.require(id);
    if (!CLAIMABLE.includes(task.status)) throw new ServiceError(409, `A task that is ${task.status} cannot be started`);
    const baseInitiative = toInitiative(task);
    const fastPath =
      trigger === 'autopilot' ? resolveFastPathAssignee(task, this.launcher.assignableAgents(task.app)) : { eligible: false, reason: 'manual run' };
    const initiative =
      fastPath.eligible && fastPath.agentId
        ? { ...baseInitiative, assignee: { kind: 'agent', agentId: fastPath.agentId }, fastPath: true }
        : baseInitiative;
    this.launcher.validate(task.app, initiative);
    if (fastPath.eligible && fastPath.agentId) {
      this.log('info', `fast-path: '${task.title}' (${id}) -> ${fastPath.agentId} (${fastPath.reason})`);
    }
    const maxConcurrent = this.store.settings().maxConcurrentTasks;
    const now = this.clock();
    const concurrency = canRunConcurrently(this.store.running(), task, maxConcurrent, getWorkspaceRoot());
    if (!concurrency.ok) throw new ServiceError(409, concurrency.reason);
    const leaseResult = this.store.acquirePathLease(
      id,
      task.workspaceRoot ?? getWorkspaceRoot(),
      task.targetDirectory,
      this.owner,
      now,
      PATH_LEASE_TTL_MS
    );
    if (!leaseResult.ok) {
      throw new ServiceError(
        409,
        `Path lease conflict: scope '${normalizeScopePath(task.targetDirectory)}' overlaps active task '${leaseResult.conflict.taskId}' ('${leaseResult.conflict.scopePath}')`
      );
    }
    if (!this.store.claim(id, this.owner, now, CLAIMABLE, maxConcurrent)) {
      this.store.releasePathLease(id, this.owner);
      throw new ServiceError(409, 'Another task is running; the team does one at a time');
    }
    this.begin(this.require(id), trigger, () => this.launcher.launch(task.app, initiative, undefined, { unattended: trigger === 'autopilot' }));
    return { initiativeId: id };
  }

  /** Returns the staged diff captured when a task paused at the approval gate, or null if unavailable. */
  getApprovalDiff(id: string): ApprovalDiffSnapshot | null {
    const task = this.require(id);
    return this.launcher.getApprovalDiff?.(task.app, id) ?? null;
  }

  /** Records the approver's verdict on a task parked at the gate and resumes it. */
  decide(id: string, raw: unknown): { initiativeId: string } {
    const decision = parseApprovalDecision(raw, this.store.settings().usdPerMillionTokens);
    const task = this.require(id);
    if (task.status !== 'awaiting_approval') throw new ServiceError(409, `Task '${id}' is not awaiting a decision`);
    const maxConcurrent = this.store.settings().maxConcurrentTasks;
    const now = this.clock();
    const concurrency = canRunConcurrently(this.store.running(), task, maxConcurrent, getWorkspaceRoot());
    if (!concurrency.ok) throw new ServiceError(409, concurrency.reason);
    const leaseResult = this.store.acquirePathLease(
      id,
      task.workspaceRoot ?? getWorkspaceRoot(),
      task.targetDirectory,
      this.owner,
      now,
      PATH_LEASE_TTL_MS
    );
    if (!leaseResult.ok) {
      throw new ServiceError(
        409,
        `Path lease conflict: scope '${normalizeScopePath(task.targetDirectory)}' overlaps active task '${leaseResult.conflict.taskId}' ('${leaseResult.conflict.scopePath}')`
      );
    }
    if (!this.store.claim(id, this.owner, now, ['awaiting_approval'], maxConcurrent)) {
      this.store.releasePathLease(id, this.owner);
      throw new ServiceError(409, 'Another task is running; the team does one at a time');
    }
    this.alerts?.resolve(`approval:${id}`);
    this.begin(this.require(id), 'human', () => this.launcher.launch(task.app, { initiativeId: id }, decision));
    return { initiativeId: id };
  }

  /**
   * Stops a task. A running one winds down and its card goes back to wait once the run reports it; one parked at the gate
   * is discarded at once. `UNKNOWN`: the server no longer held the run, so there was nothing to stop.
   */
  cancel(id: string): { status: 'CANCELLING' | 'CANCELLED' | 'UNKNOWN' } {
    const task = this.require(id);
    if (task.status !== 'running' && task.status !== 'awaiting_approval') throw new ServiceError(409, `A task that is ${task.status} is not running`);

    let outcome: 'CANCELLING' | 'CANCELLED' | 'UNKNOWN';
    if (task.status === 'running') this.stopping.add(id);
    try {
      outcome = this.launcher.cancel(id).status;
    } catch (err) {
      if (!(err instanceof ServiceError && err.status === 404)) {
        this.stopping.delete(id);
        throw err;
      }
      outcome = 'UNKNOWN';
    }

    if (outcome === 'CANCELLED') this.release(id, DISCARDED_NOTE);
    else if (outcome === 'UNKNOWN') this.release(id, LOST_NOTE);
    else {
      // The run's own end reports it; if that never comes the card must not stay stuck
      const timer = setTimeout(() => this.release(id, STOPPED_NOTE), STOP_GRACE_MS);
      timer.unref();
    }
    return { status: outcome };
  }

  /**
   * How a task that waited at the gate ended, when the decision (or a stop) was dealt with outside the board, through
   * the initiative's own routes. It ignores initiatives no board task made and tasks that are not waiting.
   */
  recordOutcome(initiativeId: string, outcome: { report: RunReport } | { error: unknown }): void {
    const task = this.store.get(initiativeId);
    if (!task || task.status !== 'awaiting_approval') return;
    setPrimarySlmBusy(false);
    const now = this.clock();
    const result: BoardLaunchResult = 'error' in outcome ? { error: outcome.error, events: [] } : { report: outcome.report, events: [] };
    const done = outcomeOf(task, result, task.startedAt ?? now, now, false);
    if (done.status === 'awaiting_approval') return;
    this.store.update(initiativeId, { status: done.status, note: done.note, result: done.result, finishedAt: now }, now);
    this.notifyQueueChanged();
  }

  // ---- goals ----
  // Goals are worked out by `GoalDirector` (goals.ts); these are the board's front for them.

  goals(app?: string): BoardGoal[] {
    return this.goalDirector.goals(app);
  }

  getGoal(id: string): BoardGoal {
    return this.goalDirector.getGoal(id);
  }

  /** A person's own goal. Nobody else makes one: not an agent, not the planner. */
  createGoal(app: string, raw: unknown): BoardGoal {
    return this.goalDirector.createGoal(app, raw);
  }

  /** Changes a goal. `status: 'active'` resumes one that is paused, blocked or complete, and gives it a clean start. */
  updateGoal(id: string, raw: unknown): BoardGoal {
    return this.goalDirector.updateGoal(id, raw);
  }

  /** Deletes a goal. What was still waiting in To Do for it goes back to the Backlog; a task that is running carries on. */
  removeGoal(id: string): void {
    this.goalDirector.removeGoal(id);
  }

  /** The next step for the one active goal that has waited longest and may be planned now: called by Autopilot when nothing is ready to run. */
  planGoals(): Promise<number> {
    return this.goalDirector.planGoals();
  }

  /** A person asks for the goal's next step now, whether or not Autopilot is on. */
  planGoalNow(id: string): Promise<BoardGoal> {
    return this.goalDirector.planGoalNow(id);
  }

  // ---- what agents add ----

  /**
   * An agent's request, during a task's run, to add a task to the board. Nothing reaches the board now: the request is held
   * until the run ends well (`flushProposals`), so work an agent asked for before a sign-off, in a run that is then vetoed,
   * stopped or lost, is never queued. Every limit in `guards.ts` is checked here, so the agent learns why it was refused,
   * and again when the run ends, because the board may have changed meanwhile.
   */
  propose(initiativeId: string, draft: TaskDraft, by: string): { queued: true; assignedTo: string } | { queued: false; reason: string } {
    const refuse = (reason: string) => ({ queued: false as const, reason });
    const parent = this.store.get(initiativeId);
    if (!parent || parent.status !== 'running') return refuse('This run is not a task on the board, so it cannot add tasks to it.');

    let record: DraftRecord;
    try {
      const app = draft.app?.trim() || parent.app;
      let assignable: string[];
      try {
        assignable = this.launcher.assignableAgents(app);
      } catch {
        return refuse(`"${app}" is not a known profile.`);
      }

      record = sanitizeDraft(draft, {
        app,
        parent,
        assignable,
        origin: 'agent',
        createdBy: `agent:${by}`,
        createdByRunId: null,
      });
    } catch (err) {
      if (err instanceof DraftError) return refuse(err.message);
      throw err;
    }

    const held = this.proposals.get(initiativeId) ?? [];
    if (held.some((h) => h.fingerprint === record.fingerprint)) return refuse('You already asked for this task in this run.');
    const reason = checkCreate({
      settings: this.store.settings(),
      parent,
      askedThisRun: held.length,
      treeSpentUsd: this.store.spentByTree(parent.rootTaskId),
      openAgentTasks: this.store.openAgentTasks(record.app) + held.length,
      duplicate: this.store.findDuplicate(record.app, record.fingerprint!, parent.rootTaskId),
    });
    if (reason) return refuse(reason);

    this.proposals.set(initiativeId, [...held, record]);
    const assignedTo = record.assignee === null ? 'nobody yet (Backlog)' : record.assignee.kind === 'team' ? 'the studio team' : record.assignee.agentId;
    return { queued: true, assignedTo };
  }

  /** What an agent may see of the board during a run: its own tree of tasks, and what is ready to be picked up. */
  listForAgent(initiativeId: string, limit = 50): { tree: AgentTaskView[]; ready: AgentTaskView[] } | undefined {
    const parent = this.store.get(initiativeId);
    if (!parent) return undefined;
    const view = (t: TaskRecord): AgentTaskView => ({
      id: t.id,
      title: t.title,
      status: t.status,
      assignee: t.assignee === null ? null : t.assignee.kind === 'team' ? 'team' : t.assignee.agentId,
      depth: t.depth,
      parent: t.parentTaskId,
      origin: t.origin,
    });
    return {
      tree: this.store.tree(parent.rootTaskId).slice(0, limit).map(view),
      ready: this.store.nextTodo(parent.app).slice(0, limit).map(view),
    };
  }

  /** Puts what a run asked for on the board, when it ended well enough for that, and forgets it otherwise. */
  private flushProposals(parentId: string, runId: number, keep: boolean): void {
    const held = this.proposals.get(parentId);
    this.proposals.delete(parentId);
    if (!held?.length || !keep) return;
    const parent = this.store.get(parentId);
    if (!parent) return;
    const settings = this.store.settings();
    let created = 0;
    for (const draft of held) {
      const reason = checkCreate({
        settings,
        parent,
        askedThisRun: created,
        treeSpentUsd: this.store.spentByTree(parent.rootTaskId),
        openAgentTasks: this.store.openAgentTasks(draft.app),
        duplicate: this.store.findDuplicate(draft.app, draft.fingerprint!, parent.rootTaskId),
      });
      if (reason) {
        this.log('warn', `a task asked for by '${parent.title}' (${parent.id}) was not added: ${reason}`);
        continue;
      }
      this.store.insert({ ...draft, id: newTaskId(), createdByRunId: runId }, this.clock());
      created++;
    }
    if (created > 0) {
      this.log('info', `'${parent.title}' (${parent.id}) added ${created} task(s) to the board`);
      this.notifyQueueChanged();
    }
  }

  /**
   * What to tell a task that the provider failed, when it is to go back to To Do: its note, or undefined when it has been tried
   * as often as `maxAutoRetries` allows (it then fails with the provider's own words, for a person to look at).
   */
  private retryAfterProviderTrouble(id: string, reason: string): string | undefined {
    const limit = this.store.settings().maxAutoRetries;
    const tried = this.store.countRunsEndedAs(id, 'transient');
    if (tried >= limit) return undefined;
    return `The model provider failed this run (${clip(reason, 200)}). Put back in To Do to try again automatically (retry ${tried + 1} of ${limit}).`;
  }

  // ---- housekeeping ----

  /**
   * Tasks marked running whose run this process does not hold can never end by themselves (the server restarted), and a
   * task waiting for approval whose run no longer exists (it waited too long) can never be decided. Both are closed.
   * `parked` looks only at the second kind, which can happen at any time; the first only after a restart, so it is done
   * once, by whichever process takes over the board (a task running in another process sharing the file is not this one's to close).
   */
  reconcile(scope: 'all' | 'parked' = 'all'): number {
    const now = this.clock();
    let closed = 0;
    let requeued = 0;
    if (scope === 'all') {
      for (const task of this.store.running()) {
        if (this.live.has(task.id)) continue;
        // Running in another process on this machine that is still there (a second server on the same board file): not ours to close
        if (task.claimedBy !== this.owner && claimantAlive(task.claimedBy)) continue;
        // What Autopilot was working on is tried once more; what a person started is theirs to run again
        const again = this.openRunWasAutopilot(task.id) && task.assignee !== null && this.store.countRunsEndedAs(task.id, 'interrupted') < MAX_RESTART_RETRIES;
        this.closeRun(task.id, again ? 'interrupted' : 'failed', RESTART_NOTE, now);
        this.store.releasePathLease(task.id);
        if (again) {
          requeued++;
          this.store.update(task.id, { status: 'todo', note: RESTART_AGAIN_NOTE, finishedAt: now }, now);
        } else {
          this.store.update(task.id, { status: 'failed', note: RESTART_NOTE, finishedAt: now }, now);
        }
        closed++;
      }
    }
    for (const task of this.store.awaitingApproval()) {
      if (this.launcher.isActive(task.id)) continue;
      this.store.update(task.id, { status: 'failed', note: NO_DECISION_NOTE, finishedAt: now }, now);
      closed++;
    }
    if (closed > 0) this.log('warn', `${closed} task(s) were left over from before the server restarted and were closed${requeued > 0 ? ` (${requeued} put back in To Do to run again)` : ''}`);
    if (scope === 'all') {
      this.store.abandonRunsOfIdleTasks(now);
      // Drop any lingering path leases whose task is no longer running
      const activeIds = new Set(this.store.running().map((t) => t.id));
      for (const lease of this.store.listPathLeases()) {
        if (!activeIds.has(lease.taskId) && (lease.owner === this.owner || !claimantAlive(lease.owner))) {
          this.store.releasePathLease(lease.taskId);
        }
      }
    }
    if (closed > 0) this.notifyQueueChanged();
    return closed;
  }

  private openRunWasAutopilot(taskId: string): boolean {
    return this.store.openRun(taskId)?.trigger === 'autopilot';
  }

  /** Runs pre-flight environment probes for a task before starting it; parks it in `blocked_by_env` on failure. */
  checkTaskEnv(id: string): Promise<EnvProbeResult | null> {
    return runPreFlightEnvProbes(this.store, this.require(id), this.alerts, this.clock, this.log);
  }

  /** Re-checks tasks parked in `blocked_by_env` and re-queues those whose environment has recovered. */
  sweepEnvBlocked(): Promise<number> {
    return sweepBlockedTasks(this.store, this.alerts, this.clock, this.log);
  }

  /**
   * Looks after runs parked at the approval gate, which nobody may be around to decide: reminds a person about each one at
   * `approvalReminderMinutes`, and discards one that has waited `approvalExpiryHours`, so the work behind it can go on instead of
   * the board waiting for a decision that is not coming. A discarded run had applied nothing; its task fails with that reason and
   * can be run again. Called by whichever server holds Autopilot's lease, whether or not Autopilot is on.
   */
  sweepApprovals(): void {
    const settings = this.store.settings();
    const now = this.clock();
    const reminderMs = settings.approvalReminderMinutes * MS_PER_MINUTE;
    const expiryMs = settings.approvalExpiryHours * MS_PER_HOUR;
    for (const task of this.store.awaitingApproval()) {
      // A run that is gone is closed by `reconcile`
      if (!this.launcher.isActive(task.id)) continue;
      const waitedMs = now - (task.finishedAt ?? task.updatedAt);
      if (expiryMs > 0 && waitedMs >= expiryMs) {
        this.expire(task, settings.approvalExpiryHours);
      } else if (reminderMs > 0) {
        const hours = Math.floor(waitedMs / MS_PER_HOUR);
        const minutes = Math.floor(waitedMs / MS_PER_MINUTE);
        this.alerts?.raise({
          key: `approval:${task.id}`,
          kind: 'approval_waiting',
          severity: 'warning',
          title: `'${task.title}' (${task.id}) is waiting for approval`,
          detail: `Waiting ${hours >= 1 ? `${hours} h` : `${minutes} min`}.${expiryMs > 0 ? ` It is discarded after ${settings.approvalExpiryHours} h without a decision.` : ''}`,
          repeatAfterMs: reminderMs,
        });
      }
    }
  }

  /** Discards a run that waited too long at the gate. */
  private expire(task: TaskRecord, hours: number): void {
    const now = this.clock();
    try {
      this.launcher.cancel(task.id);
    } catch (err) {
      // Not held any more: nothing is left to discard
      if (!(err instanceof ServiceError && err.status === 404)) {
        this.log('warn', `could not discard '${task.title}' (${task.id}) after it waited ${hours} h: ${messageOf(err)}`);
        return;
      }
    }
    const note = `No decision came within ${hours} h, so the run was discarded and nothing was applied. Run it again when someone can decide.`;
    this.closeRun(task.id, 'cancelled', note, now);
    this.store.update(task.id, { status: 'failed', note, finishedAt: now }, now);
    this.alerts?.resolve(`approval:${task.id}`);
    this.alerts?.raise({
      key: `approval-expired:${task.id}`,
      kind: 'approval_expired',
      severity: 'warning',
      title: `'${task.title}' (${task.id}) was discarded: nobody decided within ${hours} h`,
      detail: 'Nothing was applied. Run it again when someone can sign it off.',
    });
    this.log('warn', `'${task.title}' (${task.id}) waited ${hours} h at the gate and was discarded`);
    this.notifyQueueChanged();
  }

  /**
   * One-time import of a board kept in the browser before it moved to the server. A task already on the server is left
   * as it is, so importing twice changes nothing. Returns how many tasks were new.
   */
  importTasks(app: string, raw: unknown): { imported: number; skipped: number } {
    if (!Array.isArray(raw)) throw new ServiceError(400, 'tasks must be an array');
    const now = this.clock();
    let imported = 0;
    let skipped = 0;
    for (const item of raw.slice(0, 1000)) {
      const old = asRecord(item);
      const id = typeof old?.id === 'string' ? old.id : '';
      if (!old || !/^TASK-[A-Z0-9]+$/.test(id) || typeof old.description !== 'string' || this.store.get(id)) {
        skipped++;
        continue;
      }
      let status = (['backlog', 'running', 'awaiting_approval', 'done', 'failed'].includes(String(old.status)) ? old.status : 'backlog') as TaskStatus;
      let note = typeof old.note === 'string' ? old.note : null;
      if (status === 'running') {
        status = 'backlog';
        note = 'Was running when the board moved to the server. Run it again when you are ready.';
      } else if (status === 'awaiting_approval' && !this.launcher.isActive(id)) {
        status = 'failed';
        note = NO_DECISION_NOTE;
      }
      const highImpact = old.highImpact === true;
      const created = Date.parse(String(old.createdAt));
      const record: NewTaskRecord = {
        id,
        app,
        title: typeof old.title === 'string' && old.title.trim() ? old.title.trim().slice(0, MAX_TITLE_CHARS) : titleFrom(old.description),
        description: old.description.slice(0, MAX_DESCRIPTION_CHARS),
        status,
        assignee: null,
        priority: 1,
        highImpact,
        autonomous: old.autonomous === true && !highImpact,
        targetDirectory: typeof old.targetDirectory === 'string' ? old.targetDirectory : 'src',
        workspaceRoot: null,
        budgetUsd: typeof old.budgetUsd === 'number' && old.budgetUsd >= 0 ? old.budgetUsd : 25000,
        verificationCommands: Array.isArray(old.verificationCommands) ? old.verificationCommands.filter((c): c is string => typeof c === 'string') : null,
        requireChanges: old.requireChanges === true,
        readOnly: old.readOnly === true,
        referenceArtifactIds: Array.isArray(old.referenceArtifactIds) ? old.referenceArtifactIds.filter((c): c is string => typeof c === 'string') : null,
        origin: 'import',
        createdBy: 'operator',
        parentTaskId: null,
        rootTaskId: id,
        depth: 0,
        sourceArtifactIds: [],
        fingerprint: null,
        createdByRunId: null,
        note,
        result: (asRecord(old.result) as unknown as TaskResult | undefined) ?? null,
        artifactIds: Array.isArray(old.artifactIds) ? old.artifactIds.filter((c): c is string => typeof c === 'string') : [],
        startedAt: Number.isFinite(Date.parse(String(old.startedAt))) ? Date.parse(String(old.startedAt)) : null,
      };
      this.store.insert(record, now, Number.isFinite(created) ? created : now);
      imported++;
    }
    if (imported > 0) {
      this.log('info', `imported ${imported} task(s) from the browser's board`);
      this.notifyQueueChanged();
    }
    return { imported, skipped };
  }

  // ---- running ----

  /** Records the run and starts it without waiting: a long run must not hold up the request that asked for it. */
  private begin(task: TaskRecord, trigger: 'human' | 'autopilot', start: () => Promise<BoardLaunchResult>): void {
    const startedAt = this.clock();
    const runId = this.store.addRun({
      taskId: task.id,
      rootTaskId: task.rootTaskId,
      initiativeId: task.id,
      mode: task.assignee?.kind === 'agent' ? 'agent' : 'team',
      trigger,
      startedAt,
    });
    this.live.add(task.id);
    setPrimarySlmBusy(true, 30_000);
    this.proposals.delete(task.id);
    this.log('info', `running '${task.title}' (${task.id})${trigger === 'autopilot' ? ' on autopilot' : ''}`);
    const stopWatching = this.watchDeadline(task, runId, trigger);
    const heartbeat = setInterval(() => {
      try {
        this.store.heartbeatPathLease(task.id, this.owner, this.clock(), PATH_LEASE_TTL_MS);
      } catch {
        // Store may already be closing during shutdown
      }
    }, PATH_LEASE_HEARTBEAT_MS);
    heartbeat.unref?.();

    // Started now, not on a later turn: the run is in the journal before the request that asked for it is answered
    let started: Promise<BoardLaunchResult>;
    try {
      started = start();
    } catch (error) {
      started = Promise.resolve({ error, events: [] });
    }
    const work = started
      .then(
        (result) => result,
        (error): BoardLaunchResult => ({ error, events: [] })
      )
      .then((result) => this.settle(task.id, runId, startedAt, result))
      .catch((err) => this.log('warn', `could not record the end of ${task.id}: ${messageOf(err)}`))
      .finally(() => {
        clearInterval(heartbeat);
        this.safeReleasePathLease(task.id);
        stopWatching();
        this.live.delete(task.id);
        if (this.live.size === 0) {
          setPrimarySlmBusy(false);
        }
      });
    this.inflight.add(work);
    void work.finally(() => this.inflight.delete(work));
  }

  /**
   * Gives a run Autopilot started a whole-run limit (`runDeadlineMinutes`): the agent turns have their own timeouts, but a
   * run that keeps finding something else to do would otherwise hold the one-at-a-time board for ever. At the limit the run is
   * stopped the way an operator stops it (its changes are rolled back) and the task fails. If the stop is not honoured within
   * `DEADLINE_GRACE_MS` the task is failed anyway, so Autopilot goes on. Runs a person started have no limit: they are watching.
   * Returns the function that ends the watch.
   */
  private watchDeadline(task: TaskRecord, runId: number, trigger: 'human' | 'autopilot'): () => void {
    const minutes = trigger === 'autopilot' ? this.store.settings().runDeadlineMinutes : 0;
    if (!(minutes > 0)) return () => {};
    const id = task.id;
    const timers: NodeJS.Timeout[] = [];
    const limit = setTimeout(() => {
      if (this.store.openRun(id)?.id !== runId) return;
      this.timedOut.add(id);
      this.stopping.add(id);
      this.log('warn', `'${task.title}' (${id}) ran past its ${minutes} minute limit and is being stopped`);
      try {
        this.launcher.cancel(id);
      } catch (err) {
        this.timedOut.delete(id);
        this.stopping.delete(id);
        this.log('warn', `could not stop '${task.title}' (${id}) at its time limit: ${messageOf(err)}`);
        return;
      }
      const grace = setTimeout(() => this.abandon(task, runId, minutes), DEADLINE_GRACE_MS);
      grace.unref?.();
      timers.push(grace);
    }, minutes * MS_PER_MINUTE);
    limit.unref?.();
    timers.push(limit);
    return () => timers.forEach(clearTimeout);
  }

  /** Fails a task whose run did not stop when it was told to at its time limit, so the board is not held by it for ever. */
  private abandon(task: TaskRecord, runId: number, minutes: number): void {
    if (this.store.openRun(task.id)?.id !== runId) return;
    const now = this.clock();
    const note = deadlineNote(minutes);
    this.timedOut.delete(task.id);
    this.stopping.delete(task.id);
    this.proposals.delete(task.id);
    this.closeRun(task.id, 'failed', note, now);
    this.store.update(task.id, { status: 'failed', note, finishedAt: now }, now);
    this.raiseDeadlineAlert(task, minutes);
    this.notifySettled({ taskId: task.id, outcome: 'failed', trigger: 'autopilot', transient: false });
  }

  private raiseDeadlineAlert(task: TaskRecord, minutes: number): void {
    this.alerts?.raise({
      key: `run-deadline:${task.id}`,
      kind: 'run_deadline',
      severity: 'warning',
      title: `'${task.title}' (${task.id}) was stopped: it ran past ${minutes} min`,
      detail: 'Its changes were rolled back. Look at what it was doing before running it again.',
    });
  }

  private notifyQueueChanged(): void {
    for (const listener of this.queueChangedListeners) {
      try {
        listener();
      } catch (err) {
        this.log('warn', `a queue listener failed: ${messageOf(err)}`);
      }
    }
  }

  private notifySettled(event: SettledEvent): void {
    if (this.live.size === 0) setPrimarySlmBusy(false);
    for (const listener of this.settledListeners) {
      try {
        listener(event);
      } catch (err) {
        this.log('warn', `a listener failed on the end of ${event.taskId}: ${messageOf(err)}`);
      }
    }
  }

  /** Writes how a run ended on its task, and what it cost. */
  private async settle(id: string, runId: number, startedAt: number, result: BoardLaunchResult): Promise<void> {
    const task = this.store.get(id);
    const now = this.clock();
    // The card was released meanwhile (a stop that was not reported in time, a restart): that already closed the run
    if (!task || task.status !== 'running' || this.store.openRun(id)?.id !== runId) return;

    const usage = result.report?.usage ?? runUsageDetailOf(result.error);
    const tokens = usage?.totalTokens ?? 0;
    const costUsd = runCostUsd(usage, this.store.settings().usdPerMillionTokens);
    const stopped = this.stopping.delete(id);
    const pastDeadline = this.timedOut.delete(id);
    let done = outcomeOf(task, result, startedAt, now, stopped);
    if (pastDeadline && done.label === 'cancelled') {
      // The limit stopped it, not the operator: a failure, so Autopilot counts it and does not take the same task again
      const minutes = this.store.settings().runDeadlineMinutes;
      done = { ...done, status: 'failed', label: 'failed', note: deadlineNote(minutes) };
      this.raiseDeadlineAlert(task, minutes);
    }
    const trigger = this.store.runsOf(id).find((r) => r.id === runId)?.trigger ?? 'human';
    // Only what Autopilot started is put back by itself: a person who pressed Run is looking at the card and decides
    const retry = done.transient && trigger === 'autopilot' && task.assignee !== null ? this.retryAfterProviderTrouble(id, done.note) : undefined;
    if (retry) done = { ...done, status: 'todo', note: retry };

    this.store.finishRun(runId, {
      status: done.transient ? 'transient' : done.envBlocked ? 'blocked_by_env' : done.label,
      tokens,
      costUsd,
      finishedAt: now,
      detail: done.note,
    });
    this.store.addSpend(id, tokens, costUsd, now);
    let artifactIds = task.artifactIds;
    try {
      artifactIds = [...new Set([...task.artifactIds, ...(await this.artifactsOf(id))])];
    } catch {
      // Best effort: the run's outcome never depends on linking its artifacts
    }
    this.store.update(id, { status: done.status, note: done.note, result: done.result, artifactIds, finishedAt: now }, this.clock());
    this.safeReleasePathLease(id);
    if (done.envBlocked) raiseEnvBlockedAlert(this.alerts, task, done.note);
    else this.alerts?.resolve(`env-blocked:${id}`);
    if (done.status === 'awaiting_approval') {
      const reminderMin = this.store.settings().approvalReminderMinutes;
      if (reminderMin > 0) raiseApprovalWaitingAlert(this.alerts, task, done.note, reminderMin);
    } else {
      this.alerts?.resolve(`approval:${id}`);
    }
    this.log(done.label === 'failed' ? 'warn' : 'info', `'${task.title}' (${id}) ${done.label}`);
    // What the run asked for is queued only if it ran to an end: finished, or judged and failed by the quality gate (a
    // reviewer has the most to say then). One that parked at the gate, was vetoed, was stopped or broke leaves nothing
    // behind, like the changes it made
    this.notifySettled({ taskId: id, outcome: done.label, trigger, transient: done.transient === true, ...(done.envBlocked && { envBlocked: true }) });
    const ranToAnEnd = result.error === undefined && (done.label === 'completed' || done.label === 'failed');
    await this.settleFollowUps(id, runId, startedAt, task, done.label, ranToAnEnd, result.report);
  }

  /**
   * What follows a settled run: its queued proposals and the planner's follow-up work. A run that failed having changed
   * no files is a scope problem, not a seed for more work: its proposals are dropped and the planner is not asked.
   */
  private async settleFollowUps(
    id: string,
    runId: number,
    startedAt: number,
    task: TaskRecord,
    label: string,
    ranToAnEnd: boolean,
    report: RunReport | undefined
  ): Promise<void> {
    // Also catches an older run path that reported success but left no files: the outcome still marks it failed.
    const zeroDiffFailure =
      isZeroDiffFailure(report) || (label === 'failed' && Array.isArray(report?.mutatedFiles) && report.mutatedFiles.length === 0);
    this.flushProposals(id, runId, ranToAnEnd && !zeroDiffFailure);
    if (!ranToAnEnd) return;
    if (zeroDiffFailure) {
      this.log('warn', `no follow-up work derived for '${task.title}' (${id}): the run changed no files, so its scope needs a person.`);
      return;
    }
    await this.deriveFollowUps(id, runId, startedAt, label === 'completed' ? 'completed' : 'failed', report);
  }

  /**
   * After a run that ran to an end, has the planner read it (the outcome, the gate's findings, the artifacts it saved) and
   * queue the follow-up work it proposes: into To Do for the agent or team it names, under the same limits as an agent's own
   * request. Best effort: a planner that fails or answers badly means no follow-up, never a failed task. What it costs is
   * charged to the task and its tree like any run.
   */
  private async deriveFollowUps(id: string, runId: number, startedAt: number, outcome: 'completed' | 'failed', report: RunReport | undefined): Promise<void> {
    const settings = this.store.settings();
    const plan = this.launcher.planFollowUps;
    const parent = this.store.get(id);
    if (!settings.autoDerive || !plan || !parent || !report) return;
    if (isZeroDiffFailure(report)) return;

    const limits = (askedThisRun: number, duplicate?: TaskRecord) =>
      checkCreate({
        settings,
        parent,
        askedThisRun,
        treeSpentUsd: this.store.spentByTree(parent.rootTaskId),
        openAgentTasks: this.store.openAgentTasks(parent.app),
        duplicate,
      });
    // A task that could not have a child anyway does not cost the planner a turn
    const blocked = limits(this.store.countCreatedByRun(runId));
    if (blocked) {
      this.log('info', `no follow-up work was planned for '${parent.title}' (${id}): ${blocked}`);
      return;
    }

    this.planningIds.add(id);
    try {
      let artifacts: PlannerArtifact[] = [];
      try {
        artifacts = (await this.artifactDocs(id)).filter((a) => a.savedAt >= startedAt - 1000);
      } catch {
        // The planner still has the report
      }
      let memory = '';
      try {
        memory = (await this.recallMemory?.(`${parent.title} ${parent.description}`.slice(0, 600), parent.workspaceRoot ?? undefined)) ?? '';
      } catch {
        // The planner still has the report
      }
      const prompt = buildPlannerInput({
        task: parent,
        outcome,
        report: report as Record<string, any>,
        artifacts,
        memory,
        tree: this.store.tree(parent.rootTaskId),
        ready: this.store.nextTodo(parent.app),
        maxTasks: Math.max(0, settings.maxTasksPerRun - this.store.countCreatedByRun(runId)),
      });
      const planned = await plan.call(this.launcher, parent.app, prompt, parent.workspaceRoot ?? undefined);
      if (!planned) return;

      // Charged like a run: to the day, and to the whole tree of tasks
      const now = this.clock();
      const costUsd = (planned.totalTokens / 1_000_000) * settings.usdPerMillionTokens;
      const trigger = this.store.runsOf(id).find((r) => r.id === runId)?.trigger ?? 'human';
      const plannerRun = this.store.addRun({ taskId: id, rootTaskId: parent.rootTaskId, initiativeId: null, mode: 'planner', trigger, startedAt: now });
      this.store.finishRun(plannerRun, { status: 'completed', tokens: planned.totalTokens, costUsd, finishedAt: now, detail: planned.plan.reasoning });
      this.store.addSpend(id, planned.totalTokens, costUsd, now);

      let created = 0;
      for (const proposed of planned.plan.tasks) {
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
            {
              app: parent.app,
              parent,
              assignable: this.launcher.assignableAgents(parent.app),
              origin: 'artifact-derivation',
              createdBy: 'planner',
              createdByRunId: runId,
            }
          );
        } catch (err) {
          if (err instanceof DraftError) {
            this.log('warn', `the planner proposed a task for '${parent.title}' (${id}) that could not be used: ${err.message}`);
            continue;
          }
          throw err;
        }
        const reason = limits(this.store.countCreatedByRun(runId), this.store.findDuplicate(parent.app, record.fingerprint!, parent.rootTaskId));
        if (reason) {
          this.log('info', `a follow-up task for '${parent.title}' (${id}) was not added: ${reason}`);
          continue;
        }
        this.store.insert({ ...record, id: newTaskId() }, this.clock());
        created++;
      }
      this.log('info', `the planner read '${parent.title}' (${id}) and added ${created} follow-up task(s): ${planned.plan.reasoning}`);
    } catch (err) {
      this.log('warn', `could not plan follow-up work for '${parent.title}' (${id}): ${messageOf(err)}`);
    } finally {
      this.planningIds.delete(id);
      this.notifyQueueChanged();
    }
  }

  /** Puts a stopped task's card back to wait when nothing will report the end of its run. */
  private release(id: string, note: string): void {
    const task = this.store.get(id);
    if (!task || (task.status !== 'running' && task.status !== 'awaiting_approval')) return;
    const now = this.clock();
    this.live.delete(id);
    if (this.live.size === 0) setPrimarySlmBusy(false);
    this.stopping.delete(id);
    this.proposals.delete(id);
    this.closeRun(id, 'cancelled', note, now);
    this.store.releasePathLease(id);
    this.store.update(id, { status: task.assignee ? 'todo' : 'backlog', note, finishedAt: now }, now);
    this.notifyQueueChanged();
  }

  private safeReleasePathLease(id: string): void {
    try {
      this.store.releasePathLease(id, this.owner);
    } catch {
      // Store may already be closed
    }
  }

  private closeRun(taskId: string, status: string, detail: string, now: number): void {
    const run = this.store.openRun(taskId);
    if (run) this.store.finishRun(run.id, { status, tokens: 0, costUsd: 0, finishedAt: now, detail });
  }

  // ---- helpers ----

  private require(id: string): TaskRecord {
    const task = this.store.get(id);
    if (!task) throw new ServiceError(404, `Unknown task '${id}'`);
    return task;
  }

  private insert(record: NewTaskRecord): TaskRecord {
    return this.store.insert(record, this.clock());
  }

  /** `null` clears the assignee. An agent must be one the application can run on its own. */
  private assigneeOf(app: string, raw: unknown): Assignee | null {
    if (raw === undefined || raw === null) return null;
    const given = asRecord(raw);
    if (given?.kind === 'team') return { kind: 'team' };
    if (given?.kind === 'agent' && typeof given.agentId === 'string' && given.agentId) {
      const available = this.launcher.assignableAgents(app);
      if (!available.includes(given.agentId)) {
        throw new ServiceError(400, `"${given.agentId}" is not an agent that can be assigned a task (have: ${available.join(', ') || 'none'})`);
      }
      return { kind: 'agent', agentId: given.agentId };
    }
    throw new ServiceError(400, "assignee must be { kind: 'team' } or { kind: 'agent', agentId }");
  }

  /** Returns assignable agents for the given app (or default app) */
  listAgents(app?: string): string[] {
    try {
      const targetApp = app || this.launcher.defaultApp();
      return this.launcher.assignableAgents(targetApp);
    } catch {
      return ['triage', 'product-manager', 'system-architect', 'software-engineer', 'dev-ops', 'code-reviewer'];
    }
  }
}


let current: BoardService | undefined;

/**
 * The board the agents' tools talk to. A tool is built once and has no way to be handed a service, so the server that keeps
 * the board says which one it is (the same way the improvement service and the lesson store are made known). Undefined: no
 * board, and the tools answer that they cannot add anything.
 */
export function useBoardService(service: BoardService | undefined): void {
  current = service;
}

export const getBoardService = (): BoardService | undefined => current;
