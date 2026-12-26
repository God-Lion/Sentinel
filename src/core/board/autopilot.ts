/**
 * Autopilot: the board starting its own To Do tasks, one at a time, when a person has switched it on.
 *
 * It is a worker that does what a person pressing Run would do, and nothing more. Every task it starts is an ordinary run
 * (`BoardService.run`), so the human approval gate, the change policy, the sandbox, the journal and the quality gate apply to
 * it unchanged, and a run that parks at the gate is left parked: Autopilot never approves anything. What it adds are limits,
 * because nobody is watching:
 *   - off unless switched on, and it switches itself off after repeated failures;
 *   - one task at a time, and not while anything else is running, a planner is reading a run, or too many runs wait for a
 *     decision (so approvals do not pile up);
 *   - a run the model provider failed (rate limit, outage) is not the work's fault: the task goes back to To Do, Autopilot
 *     waits longer after each such failure in a row, and it only gives up when the provider stays down;
 *   - a spending limit per local day and per tree of tasks (what an agent or the planner added counts toward it);
 *   - a high-impact task is not started in a profile that has no human gate: there is nobody to sign off, so a person runs it;
 *   - the best task first: priority, then the shallowest (what a person queued before what agents derived), then the oldest;
 *   - when nothing is ready to run, the standing goals say what comes next: the goal planner adds the next tasks toward each active
 *     goal, within that goal's own budget and rounds (`BoardService.planGoals`). A task whose goal is paused, or has used its
 *     budget, is not started.
 *
 * Whatever stops it from going on without a person (a gate nobody answers, the day's budget, the provider, its own switching
 * off) is raised as an alert (`alerts.ts`), because nobody is watching the board.
 *
 * One server runs it at a time: servers sharing a board file compete for a lease kept in that file (the way the scheduler does).
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { leaseFromEnv, type LeaseBackend } from '../utils/lease.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { ServiceError } from '../server/initiative_service.js';
import { canRunConcurrently, clampMaxConcurrent, isGitRepoDir } from './concurrency.js';
import { shouldDeferBackgroundWork } from '../models/vram_policy.js';
import { backoffMs } from './failures.js';
import type { Alerts } from './alerts.js';
import type { BoardService } from './service.js';
import type { BoardLauncher } from './service.js';
import { startOfLocalDay, type BoardStore, type TaskRecord } from './store.js';
import { defaultPartitionKey, partitionLeaseName, type IoWaitRecord } from './partition_store.js';
import type { EventBusBridge } from '../events/event_bus_bridge.js';
import type { AutopilotPartitionStatus, AutopilotStatus } from './types.js';

export type { AutopilotPartitionStatus, AutopilotStatus } from './types.js';

export interface AutopilotOptions {
  board: BoardService;
  store: BoardStore;
  launcher: Pick<BoardLauncher, 'hasGate' | 'activeRuns'>;
  /** Injected in tests. */
  now?: () => number;
  /** How often it looks for work. Default 15 seconds. */
  tickMs?: number;
  /** How long a server keeps the right to start tasks after its last tick. Default four ticks, at least a minute. */
  leaseMs?: number;
  /** Where the lease is kept. Default: the board's own file (`PIPELINE_LEASE=redis` for Redis). */
  lease?: LeaseBackend;
  /** Failed runs in a row after which it switches itself off. Default 3. */
  maxConsecutiveFailures?: number;
  /** Runs in a row the model provider failed after which it switches itself off. Default 6 (with the waits between them, about half an hour of outage). */
  maxProviderFailures?: number;
  /** How long it waits after the first provider failure; each one in a row doubles it, up to half an hour. Default one minute. */
  providerBackoffMs?: number;
  /** Where it says it needs a person. Absent: only the log says so. */
  alerts?: Alerts;
  /** How soon after a run ends it looks for the next task, instead of waiting for its tick. Default 200 ms. */
  followUpMs?: number;
  /** Looked at on every tick, whether or not Autopilot is on: the owner's standing permissions for what waits at the gate (`core/trust`). */
  trust?: { sweep(): void };
  /** Hook called when the board has no tasks to run and goal planning added no new tasks. */
  onIdle?: (context: { now: number }) => Promise<void> | void;
  /** Optional partition key extractor (defaults to `task.app`). */
  partitionKeyOf?: (task: TaskRecord) => string;
  /** When set, acquires independent leases per partition (`autopilot:partition:<p>`) instead of one global lease. */
  partitions?: readonly string[];
  /** Optional Phase 2 Event Sourcing bridge for emitting `task.waiting_io`, `task.io_resumed`, and `task.io_expired`. */
  eventBridge?: EventBusBridge;
  log?: (level: 'info' | 'warn', message: string) => void;
}

/** Why nothing should be started now. `kind` is for the alert it may call for. */
interface Wait {
  kind: 'running' | 'busy' | 'planning' | 'approvals' | 'budget' | 'provider';
  message: string;
}

const HOUR_MS = 3_600_000;

const messageOf = (err: unknown): string => (err as { message?: string })?.message ?? String(err);

export class Autopilot {
  private readonly board: BoardService;
  private readonly store: BoardStore;
  private readonly launcher: Pick<BoardLauncher, 'hasGate' | 'activeRuns'>;
  private readonly clock: () => number;
  private readonly tickMs: number;
  private readonly leaseMs: number;
  private readonly maxFailures: number;
  private readonly maxProviderFailures: number;
  private readonly providerBackoffMs: number;
  private readonly alerts: Alerts | undefined;
  private readonly trust: { sweep(): void } | undefined;
  private readonly followUpMs: number;
  private readonly onIdle?: (context: { now: number }) => Promise<void> | void;
  private readonly log: NonNullable<AutopilotOptions['log']>;
  private readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 6)}`;
  private leading = false;
  private timer: NodeJS.Timeout | null = null;
  private followUpTimer: NodeJS.Timeout | null = null;
  private ticking = false;
  private pendingTick = false;
  /** Set by `stop`: a timer that fires after it must not touch the store, which may be closed by then. */
  private stopped = false;
  private unsubscribe: (() => void) | null = null;
  private wasEnabled = false;
  private failures = 0;
  /** Runs in a row the provider failed, and when it may be tried again. */
  private providerFailures = 0;
  private retryAt = 0;
  /** The alert for today's budget, so it is cleared when the day turns, not only when that day's own key is looked at again. */
  private budgetAlertKey: string | null = null;
  private readonly activeTasks = new Set<string>();
  private paused: string | null = null;
  private stoppedBecause: string | null = null;
  /** Tasks it said it would not start, so the log says it once. */
  private readonly skippedAlready = new Set<string>();
  private readonly lease: LeaseBackend;
  private leaseEpoch = 0;
  private readonly partitionEpochs = new Map<string, number>();
  private readonly partitionKeyOf: (task: TaskRecord) => string;
  private readonly configuredPartitions: readonly string[] | null;
  private readonly heldPartitions = new Set<string>();
  private readonly partitionMetrics = new Map<string, { completedCount: number; totalWaitIoMs: number }>();
  private readonly eventBridge: EventBusBridge | undefined;

  constructor(options: AutopilotOptions) {
    this.board = options.board;
    this.store = options.store;
    this.launcher = options.launcher;
    this.clock = options.now ?? Date.now;
    this.tickMs = options.tickMs ?? 15_000;
    this.leaseMs = options.leaseMs ?? Math.max(this.tickMs * 4, 60_000);
    this.lease = options.lease ?? leaseFromEnv(this.store.leases());
    this.maxFailures = options.maxConsecutiveFailures ?? 3;
    this.maxProviderFailures = options.maxProviderFailures ?? 6;
    this.providerBackoffMs = options.providerBackoffMs ?? 60_000;
    this.alerts = options.alerts;
    this.trust = options.trust;
    this.followUpMs = options.followUpMs ?? 200;
    this.onIdle = options.onIdle;
    this.partitionKeyOf = options.partitionKeyOf ?? defaultPartitionKey;
    this.configuredPartitions = options.partitions?.length ? [...new Set(options.partitions)] : null;
    this.eventBridge = options.eventBridge;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Autopilot] ${message}`));
  }

  // ---- lifecycle ----

  /** Starts looking for work now and on every tick. */
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.listen();
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref();
    void this.tick();
  }

  /** Learns how the runs end and when runnable work enters To Do. Done by `start`, and by the first tick of one that is driven by hand. */
  private listen(): void {
    if (this.unsubscribe) return;
    const offSettled = this.board.onSettled((event) => this.settled(event));
    const offQueue = this.board.onQueueChanged(() => {
      if (!this.stopped && this.store.settings().autopilotEnabled) this.wake();
    });
    this.unsubscribe = () => {
      offSettled();
      offQueue();
    };
  }

  /** Stops, and gives up the lease. A task it started carries on: the board owns it. */
  stop(): void {
    this.stopped = true;
    this.pendingTick = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.followUpTimer) clearTimeout(this.followUpTimer);
    this.followUpTimer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.configuredPartitions) {
      const toRelease = [...this.heldPartitions];
      this.heldPartitions.clear();
      this.leading = false;
      for (const p of toRelease) {
        void Promise.resolve(this.lease.release(partitionLeaseName(p), this.owner)).catch(() => undefined);
      }
    } else if (this.leading) {
      this.leading = false;
      // The lease runs out by itself if this fails
      void Promise.resolve(this.lease.release('autopilot', this.owner)).catch(() => undefined);
    }
  }

  /** Suspends a running task into `WAITING_IO`, releasing its path lease & worker slot immediately. */
  suspendForIo(
    taskId: string,
    params: { idempotencyKey: string; reason: string; ttlMs?: number; callbackToken?: string }
  ): IoWaitRecord {
    const now = this.clock();
    const task = this.store.get(taskId);
    const partitionKey = task ? this.partitionKeyOf(task) : 'default';
    const record = this.store.partitions().suspendForIo(taskId, {
      partitionKey,
      idempotencyKey: params.idempotencyKey,
      reason: params.reason,
      callbackToken: params.callbackToken,
      ttlMs: params.ttlMs,
      now,
    });
    this.activeTasks.delete(taskId);
    this.emitTaskEvent(taskId, 'task.waiting_io', `${taskId}:io:${params.idempotencyKey}:suspend`, {
      partitionKey,
      reason: record.reason,
      expiresAt: record.expiresAt,
    });
    this.soon();
    return record;
  }

  /** Extends the TTL of an active `WAITING_IO` suspension. */
  heartbeatIoWait(taskId: string, ttlMs?: number): boolean {
    return this.store.partitions().heartbeatIoWait(taskId, this.clock(), ttlMs);
  }

  /** Resumes a `WAITING_IO` task idempotently into `todo` and wakes Autopilot. */
  resumeFromIo(
    taskId: string,
    params: { idempotencyKey: string; payload?: Record<string, unknown> }
  ): { resumed: boolean; deduplicated?: boolean; reason?: string; waitedMs?: number; partitionKey?: string } {
    const result = this.store.partitions().resumeFromIo(taskId, {
      idempotencyKey: params.idempotencyKey,
      payload: params.payload,
      now: this.clock(),
    });
    if (result.resumed && result.partitionKey) {
      const m = this.ensurePartitionMetrics(result.partitionKey);
      m.totalWaitIoMs += result.waitedMs ?? 0;
      this.emitTaskEvent(taskId, 'task.io_resumed', `${taskId}:io:${params.idempotencyKey}:resume`, {
        partitionKey: result.partitionKey,
        waitedMs: result.waitedMs ?? 0,
      });
      this.wake();
    }
    return result;
  }

  private ensurePartitionMetrics(partitionKey: string): { completedCount: number; totalWaitIoMs: number } {
    let m = this.partitionMetrics.get(partitionKey);
    if (!m) {
      if (this.partitionMetrics.size >= 500) {
        const oldest = this.partitionMetrics.keys().next().value;
        if (oldest !== undefined) this.partitionMetrics.delete(oldest);
      }
      m = { completedCount: 0, totalWaitIoMs: 0 };
      this.partitionMetrics.set(partitionKey, m);
    }
    return m;
  }

  private emitTaskEvent(
    taskId: string,
    eventType: string,
    idempotencyKey: string,
    payload: Record<string, unknown>
  ): void {
    if (!this.eventBridge) return;
    const task = this.store.get(taskId);
    void this.eventBridge
      .publish({
        idempotencyKey,
        aggregateType: 'task',
        aggregateId: taskId,
        eventType,
        correlationId: task?.rootTaskId ?? taskId,
        payload: { taskId, ...payload },
      })
      .catch(() => undefined);
  }

  private sweepIoWaits(now: number): void {
    const expired = this.store.partitions().sweepExpiredIoWaits(now);
    for (const item of expired) {
      const m = this.ensurePartitionMetrics(item.partitionKey);
      m.totalWaitIoMs += item.waitedMs;
      this.emitTaskEvent(item.taskId, 'task.io_expired', `${item.taskId}:io:expired:${now}`, {
        partitionKey: item.partitionKey,
        waitedMs: item.waitedMs,
      });
    }
  }

  private partitionStatusSnapshot(): Record<string, AutopilotPartitionStatus> | undefined {
    const keys = new Set<string>([
      ...(this.configuredPartitions ?? []),
      ...this.partitionMetrics.keys(),
    ]);
    if (keys.size === 0) return undefined;
    const running = this.store.running();
    const waits = this.store.partitions().listActiveIoWaits();
    const out: Record<string, AutopilotPartitionStatus> = {};
    for (const key of keys) {
      const m = this.partitionMetrics.get(key) ?? { completedCount: 0, totalWaitIoMs: 0 };
      out[key] = {
        active: this.configuredPartitions ? this.heldPartitions.has(key) : this.leading,
        runningTaskIds: running.filter((t) => this.partitionKeyOf(t) === key).map((t) => t.id),
        waitingIoCount: waits.filter((w) => w.partitionKey === key).length,
        completedCount: m.completedCount,
        totalWaitIoMs: m.totalWaitIoMs,
      };
    }
    return out;
  }

  status(): AutopilotStatus {
    const settings = this.store.settings();
    const waitingIo = this.store.partitions().waitingIoTaskIds();
    const partitions = this.partitionStatusSnapshot();
    return {
      enabled: settings.autopilotEnabled,
      active: this.leading,
      // Read now, not as of the last tick: it is what the screen shows
      paused: settings.autopilotEnabled && this.leading ? (this.reasonToWait(settings, this.clock())?.message ?? null) : null,
      stoppedBecause: settings.autopilotEnabled ? null : this.stoppedBecause,
      current: [...this.activeTasks][0] ?? null,
      ...(clampMaxConcurrent(settings.maxConcurrentTasks) > 1 && { activeTasks: [...this.activeTasks] }),
      ...(waitingIo.length > 0 && { waitingIo }),
      ...(partitions && { partitions }),
      spentTodayUsd: this.store.spentToday(this.clock()),
      dailyBudgetUsd: this.store.dailyLimit(this.clock()),
      budgetExtraUsd: this.store.budgetExtraToday(this.clock()),
      failures: this.failures,
      providerFailures: this.providerFailures,
      retryAt: this.providerFailures > 0 && this.retryAt > this.clock() ? new Date(this.retryAt).toISOString() : null,
      alerts: (this.alerts?.recent() ?? [])
        .filter((a) => a.resolvedAt === null && a.key !== 'autopilot-stopped')
        .map((a) => ({ id: a.id, at: new Date(a.at).toISOString(), severity: a.severity, title: a.title, detail: a.detail })),
    };
  }

  // ---- the clock's side ----

  /** Starts the next task if one may be started. Safe to call at any time; a call while another is running schedules a re-check. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.ticking) {
      this.pendingTick = true;
      return;
    }
    this.ticking = true;
    this.pendingTick = false;
    this.listen();
    try {
      const now = this.clock();
      const vramDefer = shouldDeferBackgroundWork();
      this.board.execution.recalculateSafely('autopilot_tick', {
        ...(vramDefer.defer && /VRAM/i.test(vramDefer.reason ?? '') ? { vramPressure: 'high' as const } : {}),
        externalDeferReason: vramDefer.defer && !/VRAM/i.test(vramDefer.reason ?? '') ? vramDefer.reason ?? 'background work deferred' : null,
      });
      const led = this.lead(now);
      if (!(typeof led === 'boolean' ? led : await led)) return;
      // A run parked at the gate whose run is gone (it waited too long) can never be decided
      this.board.reconcile('parked');
      // Whether or not it is on: a person who runs tasks by hand is as unlikely to be at the gate as Autopilot is
      this.board.sweepApprovals();
      // Re-check tasks parked in blocked_by_env so recovered dependencies unblock automatically
      await this.board.sweepEnvBlocked();
      // Expire timed-out WAITING_IO suspensions cleanly
      this.sweepIoWaits(now);
      // A permission the owner granted may cover what waits at the gate; it never decides what it was not granted for
      try {
        this.trust?.sweep();
      } catch (trustErr) {
        this.log('warn', `trust sweep failed: ${messageOf(trustErr)}`);
      }
      // Not awaited: a slow webhook must not hold up the tick (the service guards against two sends at once)
      void this.board.sendDigestIfDue();

      const settings = this.store.settings();
      if (!settings.autopilotEnabled) {
        this.wasEnabled = false;
        this.paused = null;
        return;
      }
      if (!this.wasEnabled) {
        // Switched on (again): a fresh start, whatever happened the last time
        this.wasEnabled = true;
        this.failures = 0;
        this.providerFailures = 0;
        this.retryAt = 0;
        this.paused = null;
        this.stoppedBecause = null;
        this.skippedAlready.clear();
        this.alerts?.resolve('autopilot-stopped');
        this.alerts?.resolve('provider');
      }

      const wait = this.reasonToWait(settings, now);
      this.paused = wait?.message ?? null;
      this.raiseOrResolve(wait, now);
      if (wait) return;

      const started = await this.fillSlots(settings, now);

      if (started === 0 && this.store.running().length === 0) {
        // The board is dry: the goals say what comes next, and the tasks they add are picked up straight away
        if ((await this.board.planGoals()) > 0) {
          this.soon();
        } else if (this.onIdle) {
          try {
            await this.onIdle({ now });
          } catch (idleErr) {
            this.log('warn', `idle routine encountered error: ${messageOf(idleErr)}`);
          }
        }
      }
    } catch (err) {
      this.log('warn', `tick failed: ${messageOf(err)}`);
    } finally {
      this.ticking = false;
      if (this.pendingTick && !this.stopped) {
        this.pendingTick = false;
        this.soon();
      }
    }
  }

  private relevantRunning(running: readonly TaskRecord[]): readonly TaskRecord[] {
    if (!this.configuredPartitions) return running;
    return running.filter((t) => this.heldPartitions.has(this.partitionKeyOf(t)));
  }

  /** Claims and starts up to `maxConcurrent` eligible To Do tasks, skipping tasks blocked by env probes or scope conflicts. */
  private async fillSlots(settings: ReturnType<BoardStore['settings']>, now: number): Promise<number> {
    const maxConcurrent = clampMaxConcurrent(settings.maxConcurrentTasks);
    const activeRunning = this.relevantRunning(this.store.running());
    const occupied = this.configuredPartitions
      ? activeRunning.length
      : Math.max(activeRunning.length, this.launcher.activeRuns());
    const slots = Math.max(0, maxConcurrent - occupied);
    const tried = new Set<string>();
    let started = 0;

    while (started < slots) {
      const task = this.nextTask(settings, tried);
      if (!task) break;
      tried.add(task.id);
      if (task.envProbes?.length) {
        const probe = await this.board.checkTaskEnv(task.id);
        if (probe && !probe.ok) continue;
      }
      this.log('info', `starting '${task.title}' (${task.id})`);
      try {
        this.activeTasks.add(task.id);
        this.board.run(task.id, 'autopilot');
        started++;
      } catch (err) {
        this.activeTasks.delete(task.id);
        if (err instanceof ServiceError && err.status === 409) {
          const msg = messageOf(err);
          this.log('info', `could not start '${task.title}' (${task.id}) yet: ${msg}`);
          // A path-lease or scope conflict only blocks this task; another disjoint task may still fill the slot
          if (/path lease|overlaps/i.test(msg)) continue;
          break;
        }
        const note = `Autopilot could not start it: ${messageOf(err)}`;
        this.log('warn', `'${task.title}' (${task.id}): ${note}`);
        this.store.update(task.id, { status: 'failed', note, finishedAt: now }, now);
        break;
      }
    }
    return started;
  }

  /** Why nothing should be started now, or null when something may be. */
  private reasonToWait(settings: ReturnType<BoardStore['settings']>, now: number): Wait | null {
    const maxConcurrent = clampMaxConcurrent(settings.maxConcurrentTasks);
    const runningCount = this.relevantRunning(this.store.running()).length;
    if (runningCount >= maxConcurrent) {
      return { kind: 'running', message: maxConcurrent === 1 ? 'A task is running.' : `${runningCount} tasks are running (limit is ${maxConcurrent}).` };
    }
    if (!this.configuredPartitions && this.launcher.activeRuns() >= maxConcurrent) return { kind: 'busy', message: 'Another run is in progress.' };
    const vramDefer = shouldDeferBackgroundWork();
    if (vramDefer.defer) return { kind: 'busy', message: vramDefer.reason ?? 'Deferred for active voice session or VRAM pressure.' };
    if (this.board.planning) return { kind: 'planning', message: 'The planner is reading a finished run.' };
    const waiting = this.store.awaitingApproval().length;
    if (waiting >= settings.maxPendingApprovals) {
      return { kind: 'approvals', message: `${waiting} task(s) are waiting for your approval (the limit is ${settings.maxPendingApprovals}).` };
    }
    const limit = this.store.dailyLimit(now);
    if (this.store.spentToday(now) >= limit) return { kind: 'budget', message: `Today's budget of $${limit} is used up. It starts again tomorrow, or extend it or reset today's spending.` };
    if (this.providerFailures > 0 && now < this.retryAt) {
      const minutes = Math.max(1, Math.ceil((this.retryAt - now) / 60_000));
      return { kind: 'provider', message: `The model provider failed ${this.providerFailures} run(s) in a row. Trying again in about ${minutes} min.` };
    }
    return null;
  }

  /** Says so when it is held up by something only a person can fix, and that it is no longer so when it is not. */
  private raiseOrResolve(wait: Wait | null, now: number): void {
    if (!this.alerts) return;
    if (wait?.kind === 'approvals') {
      this.alerts.raise({
        key: 'autopilot-blocked-by-approvals',
        kind: 'approvals_blocking',
        severity: 'critical',
        title: 'Autopilot is stalled: runs are waiting for approval',
        detail: wait.message,
        repeatAfterMs: 6 * HOUR_MS,
      });
    } else this.alerts.resolve('autopilot-blocked-by-approvals');
    if (wait?.kind === 'budget') {
      this.budgetAlertKey = `budget:${startOfLocalDay(now)}`;
      this.alerts.raise({ key: this.budgetAlertKey, kind: 'budget_exhausted', severity: 'warning', title: "Autopilot stopped for the day: today's budget is used up", detail: wait.message });
    } else if (this.budgetAlertKey) {
      this.alerts.resolve(this.budgetAlertKey);
      this.budgetAlertKey = null;
    }
  }

  /** The best task that may be started, or undefined. */
  private nextTask(settings: ReturnType<BoardStore['settings']>, skipIds?: Set<string>): TaskRecord | undefined {
    const running = this.relevantRunning(this.store.running());
    const maxConcurrent = clampMaxConcurrent(settings.maxConcurrentTasks);
    const treeSpendCache = new Map<string, number>();
    const goalCache = new Map<string, ReturnType<BoardStore['getGoal']>>();
    const goalSpendCache = new Map<string, number>();
    const gitCache = new Map<string, boolean>();
    const cachedIsGit = (dir: string): boolean => {
      if (!gitCache.has(dir)) gitCache.set(dir, isGitRepoDir(dir));
      return gitCache.get(dir)!;
    };
    for (const task of this.store.nextTodo()) {
      if (skipIds?.has(task.id)) continue;
      const unmet = this.store.planning().unmetDependencies(task.id);
      if (unmet.length > 0) {
        this.saySkipped(task, `waiting on prerequisite(s): ${unmet.map((d) => `${d.dependsOnTaskId} (${d.status ?? 'missing'})`).join(', ')}`);
        continue;
      }
      if (this.configuredPartitions && !this.heldPartitions.has(this.partitionKeyOf(task))) continue;
      if (task.highImpact && !this.launcher.hasGate(task.app)) {
        this.saySkipped(task, 'it is high-impact and this profile has no human gate, so a person has to run it');
        continue;
      }
      if (!treeSpendCache.has(task.rootTaskId)) treeSpendCache.set(task.rootTaskId, this.store.spentByTree(task.rootTaskId));
      if (treeSpendCache.get(task.rootTaskId)! >= settings.treeBudgetUsd) {
        this.saySkipped(task, `its line of work has used its $${settings.treeBudgetUsd} budget`);
        continue;
      }
      let goal: ReturnType<BoardStore['getGoal']>;
      if (task.goalId) {
        if (!goalCache.has(task.goalId)) goalCache.set(task.goalId, this.store.getGoal(task.goalId));
        goal = goalCache.get(task.goalId);
      }
      if (goal?.status === 'paused') {
        this.saySkipped(task, `its goal '${goal.title}' is paused`);
        continue;
      }
      if (goal) {
        if (!goalSpendCache.has(goal.id)) goalSpendCache.set(goal.id, this.store.goalSpentUsd(goal.id));
        if (goalSpendCache.get(goal.id)! >= goal.budgetUsd) {
          this.saySkipped(task, `its goal '${goal.title}' has used its $${goal.budgetUsd} budget`);
          continue;
        }
      }
      const concurrency = canRunConcurrently(running, task, maxConcurrent, getWorkspaceRoot(), cachedIsGit);
      if (!concurrency.ok) {
        this.saySkipped(task, concurrency.reason);
        continue;
      }
      return task;
    }
    return undefined;
  }

  private saySkipped(task: TaskRecord, why: string): void {
    if (this.skippedAlready.has(task.id)) return;
    if (this.skippedAlready.size >= 2000) {
      const oldest = this.skippedAlready.values().next().value;
      if (oldest !== undefined) this.skippedAlready.delete(oldest);
    }
    this.skippedAlready.add(task.id);
    this.log('info', `will not start '${task.title}' (${task.id}): ${why}`);
  }

  /**
   * How a run ended. Only the ones Autopilot started count toward switching it off, and a run parked at the gate counts as neither.
   * A run the provider failed is not the work's failure: it makes Autopilot wait (longer each time) and counts toward its own, much
   * higher limit; any run that reached the model and ended some other way shows the provider is back.
   */
  private settled(event: { taskId: string; outcome: string; trigger: string; transient?: boolean; envBlocked?: boolean }): void {
    this.activeTasks.delete(event.taskId);
    if (event.trigger !== 'autopilot') {
      if (!this.stopped && this.store.settings().autopilotEnabled) this.soon();
      return;
    }
    if (event.envBlocked) {
      // Missing local service/dependency is not the task's or LLM provider's fault
      this.soon();
      return;
    }
    if (event.transient) {
      this.providerFailures++;
      this.retryAt = this.clock() + backoffMs(this.providerFailures, this.providerBackoffMs);
      if (this.providerFailures >= this.maxProviderFailures) {
        const minutes = Math.round(this.totalBackoffMs() / 60_000);
        this.stopFor(`Switched off: the model provider failed ${this.providerFailures} runs in a row over about ${minutes} minutes. Check the provider (key, quota, balance, network), then switch it on again.`);
        return;
      }
      if (this.providerFailures >= 3) {
        this.alerts?.raise({
          key: 'provider',
          kind: 'provider_trouble',
          severity: 'warning',
          title: 'The model provider keeps failing, so Autopilot is backing off',
          detail: `${this.providerFailures} runs in a row failed. It tries again at ${new Date(this.retryAt).toLocaleTimeString()}.`,
          repeatAfterMs: 2 * HOUR_MS,
        });
      }
    } else {
      if (event.outcome !== 'cancelled') {
        this.providerFailures = 0;
        this.retryAt = 0;
        this.alerts?.resolve('provider');
      }
      if (event.outcome === 'completed') {
        this.failures = 0;
        const finishedTask = this.store.get(event.taskId);
        if (finishedTask) this.ensurePartitionMetrics(this.partitionKeyOf(finishedTask)).completedCount++;
      } else if (event.outcome === 'failed') {
        this.failures++;
        if (this.failures >= this.maxFailures) {
          this.stopFor(`Switched off after ${this.failures} failed runs in a row. Look at what failed, then switch it on again.`);
          return;
        }
      }
    }
    // Keep going without waiting for the next tick, when something is ready
    this.soon();
  }

  /** Switches itself off for a reason that is not its own runs' (the workspace failed its check), and says so like any other stop. */
  halt(reason: string): void {
    if (this.store.settings().autopilotEnabled) this.stopFor(reason);
  }

  /** A person changed a limit or the day's budget: look for work now, instead of at the next tick. */
  wake(): void {
    if (!this.stopped) this.soon();
  }

  /** Looks for work again in a moment, without waiting for the tick. Coalesces bursts and re-checks if a tick is in flight. */
  private soon(): void {
    if (this.stopped) return;
    if (this.ticking) {
      this.pendingTick = true;
      return;
    }
    if (this.followUpTimer) return;
    this.followUpTimer = setTimeout(() => {
      this.followUpTimer = null;
      void this.tick();
    }, this.followUpMs);
    this.followUpTimer.unref();
  }

  /** Switches itself off, and says why where a person who is not looking at the board will see it. */
  private stopFor(reason: string): void {
    this.store.saveSettings({ autopilotEnabled: false });
    this.wasEnabled = false;
    this.paused = null;
    this.stoppedBecause = reason;
    this.log('warn', reason);
    this.alerts?.raise({ key: 'autopilot-stopped', kind: 'autopilot_stopped', severity: 'critical', title: 'Autopilot switched itself off', detail: reason });
  }

  /** The waits that went before the failure that switched it off, for the message. */
  private totalBackoffMs(): number {
    let total = 0;
    for (let n = 1; n < this.providerFailures; n++) total += backoffMs(n, this.providerBackoffMs);
    return total;
  }

  /** Current monotonic fencing epoch held for Autopilot (or a specific partition). */
  currentLeaseEpoch(partition?: string): number {
    return partition ? (this.partitionEpochs.get(partition) ?? 0) : this.leaseEpoch;
  }

  /** Acquires independent leases for each configured partition (`autopilot:partition:<p>`). */
  private async leadPartitions(now: number): Promise<boolean> {
    const wasLeading = this.leading;
    const nextHeld = new Set<string>();
    for (const partition of this.configuredPartitions ?? []) {
      const name = partitionLeaseName(partition);
      try {
        if (this.lease.acquireFenced) {
          const res = await this.lease.acquireFenced(name, this.owner, this.leaseMs, now);
          if (res.acquired) {
            nextHeld.add(partition);
            this.partitionEpochs.set(partition, res.epoch);
          } else {
            this.partitionEpochs.delete(partition);
          }
        } else {
          const held = await this.lease.acquire(name, this.owner, this.leaseMs, now);
          if (held) nextHeld.add(partition);
        }
      } catch (err) {
        this.log('warn', `could not take partition lease '${name}': ${messageOf(err)}`);
      }
    }
    this.heldPartitions.clear();
    for (const p of nextHeld) this.heldPartitions.add(p);
    const heldAny = this.heldPartitions.size > 0;
    if (heldAny && !wasLeading) {
      this.log('info', `this server now runs Autopilot partitions: ${[...this.heldPartitions].join(', ')}`);
      this.board.reconcile('parked');
    } else if (!heldAny && wasLeading) {
      this.log('warn', 'another server now holds all configured Autopilot partitions; this one stands by');
    }
    this.leading = heldAny;
    return heldAny;
  }

  /** Takes or renews the lease. A server that has just taken over closes what its predecessor left running. */
  private lead(now: number): boolean | Promise<boolean> {
    if (this.configuredPartitions) return this.leadPartitions(now);
    const apply = (held: boolean, epoch?: number) => {
      if (held && epoch !== undefined) this.leaseEpoch = epoch;
      return this.led(held, now);
    };
    try {
      if (this.lease.acquireFenced) {
        const res = this.lease.acquireFenced('autopilot', this.owner, this.leaseMs, now);
        if (res instanceof Promise) {
          return res.then(
            (r) => apply(r.acquired, r.epoch),
            (err) => {
              this.log('warn', `could not take the Autopilot lease: ${messageOf(err)}`);
              return apply(false);
            }
          );
        }
        return apply(res.acquired, res.epoch);
      }
      const outcome = this.lease.acquire('autopilot', this.owner, this.leaseMs, now);
      if (typeof outcome === 'boolean') return apply(outcome);
      return outcome.then(
        (held) => apply(held),
        (err) => {
          this.log('warn', `could not take the Autopilot lease: ${messageOf(err)}`);
          return apply(false);
        }
      );
    } catch (err) {
      this.log('warn', `could not take the Autopilot lease: ${messageOf(err)}`);
      return apply(false);
    }
  }

  /** What follows from holding the lease, or not: a server that has just taken over closes what its predecessor left running. */
  private led(held: boolean, now: number): boolean {
    if (held && !this.leading) {
      this.log('info', 'this server now runs Autopilot');
      this.board.reconcile('all');
    } else if (!held && this.leading) {
      this.log('warn', 'another server now runs Autopilot; this one stands by');
    }
    this.leading = held;
    return held;
  }
}
