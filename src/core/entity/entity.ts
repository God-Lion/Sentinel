/**
 * Master Living Entity Core.
 *
 * Coordinates the autonomic nervous system:
 * - Internal Monologue streaming
 * - Metabolic budget & burn rate sensing
 * - Neural Coherence & trauma avoidance (lessons / quality gate)
 * - Autonomic idle routines: dream (mnemory), patrol (graphify), reflect (improver)
 * - Consciousness state transitions
 */
import { existsSync } from 'node:fs';
import type { BoardService } from '../board/service.js';
import type { BoardStore } from '../board/store.js';
import type { AppDirectory } from '../server/app_directory.js';
import { getLessonStore } from '../memory/lessons.js';
import { getImprovementStore } from '../improvement/store.js';
import { ideationSettings } from './ideation.js';
import { MonologueStream, sharedMonologue } from './monologue.js';
import { MetabolismTracker } from './metabolism.js';
import { COHERENCE_BASELINE_KEY, computeNeuralCoherence, resetNeuralCoherence } from './vitals.js';
import { canRunProactiveIdeation, verifyWorkspace, type WorkspaceCheck } from './recovery.js';
import { BREAKER_THRESHOLD, MAX_OUTCOMES, ROUTINE_COOLDOWN_MS, YIELD_WINDOW, backoffMs, isSuspended, isUnproductive, routineDue, type RoutineName, type RoutineStore } from './routine_policy.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { areFrontierModelsEnabled } from '../config/env.js';
import {
  runDreamRoutine,
  runIdeateRoutine,
  runOrientRoutine,
  runPatrolRoutine,
  runReflectRoutine,
  type EntityRoutineContext,
} from './entity_routines.js';
import type {
  ConsciousnessState,
  EntityVitals,
  Quarantine,
  RoutineRecord,
  Thought,
  ThoughtTone,
} from './state.js';

/** The part of the alerts the entity uses: it tells a person when it is holding still. */
export interface EntityAlerts {
  raise(alert: { key: string; kind: 'workspace_quarantined' | 'routine_suspended'; severity: 'critical' | 'warning'; title: string; detail?: string }): unknown;
  resolve(key: string): unknown;
}

export interface EntityOptions {
  name?: string;
  monologue?: MonologueStream;
  board?: BoardService;
  store?: BoardStore;
  directory?: AppDirectory;
  alerts?: EntityAlerts;
  /** Switches Autopilot off, with the reason. Absent: the entity switches off the board's Autopilot setting itself. */
  suspendAutopilot?: (reason: string) => void;
  /** Where the routines' last runs and failure counts are kept. Absent: in the process only, so a restart makes every routine due. */
  routineStore?: RoutineStore;
  now?: () => number;
}

/** How long to wait before checking a held workspace again: a type-check is not free, and nothing changes a tree nobody is editing. */
const RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
const QUARANTINE_ALERT_KEY = 'workspace-quarantine';

export class Entity {
  public readonly name: string;
  public readonly monologue: MonologueStream;
  public readonly metabolism: MetabolismTracker;

  private board?: BoardService;
  private store?: BoardStore;
  private directory?: AppDirectory;
  private alerts?: EntityAlerts;
  private suspendAutopilot?: (reason: string) => void;
  private routineStore?: RoutineStore;
  private routinesLoaded = false;
  private readonly clock: () => number;
  private readonly startedAt: number;

  private state: ConsciousnessState = 'AWAKE';
  private stateReason = 'Initialized and vigilant';
  private pulseTimer: NodeJS.Timeout | null = null;
  private lastPatrolGraphStats: { totalNodes: number; totalEdges: number } | null = null;
  private lastIdleActivityAt = 0;
  /** Set when a check of the workspace failed; cleared only by a check that passes, or by the operator. */
  private quarantine: Quarantine | null = null;
  private lastRecoveryAt = 0;
  private recovering = false;

  private readonly routines: EntityVitals['routines'] = {
    dream: { lastExecutedAt: null, status: 'idle' },
    patrol: { lastExecutedAt: null, status: 'idle' },
    reflect: { lastExecutedAt: null, status: 'idle' },
    ideate: { lastExecutedAt: null, status: 'idle' },
    orient: { lastExecutedAt: null, status: 'idle' },
  };

  constructor(options: EntityOptions = {}) {
    this.name = options.name ?? 'Antigravity Entity';
    this.monologue = options.monologue ?? sharedMonologue;
    this.board = options.board;
    this.store = options.store;
    this.directory = options.directory;
    this.alerts = options.alerts;
    this.suspendAutopilot = options.suspendAutopilot;
    this.routineStore = options.routineStore;
    this.clock = options.now ?? Date.now;
    this.startedAt = this.clock();

    this.metabolism = new MetabolismTracker(() => this.store);
  }

  attachServices(services: {
    board?: BoardService;
    store?: BoardStore;
    directory?: AppDirectory;
    alerts?: EntityAlerts;
    suspendAutopilot?: (reason: string) => void;
    routineStore?: RoutineStore;
  }): void {
    if (services.routineStore) {
      this.routineStore = services.routineStore;
      this.routinesLoaded = false;
    }
    if (services.board) this.board = services.board;
    if (services.store) this.store = services.store;
    if (services.directory) this.directory = services.directory;
    if (services.alerts) this.alerts = services.alerts;
    if (services.suspendAutopilot) this.suspendAutopilot = services.suspendAutopilot;
  }

  startHeartbeat(intervalMs = 30000): void {
    if (this.pulseTimer) return;
    this.pulseTimer = setInterval(() => { this.pulse().catch((err) => console.error('[Entity Pulse Error]', err)); }, intervalMs);
    this.pulseTimer.unref();

    this.monologue.think(
      `Consciousness initialized. Vital sensors online. Ready to perceive and evolve.`,
      { state: 'AWAKE', tone: 'contemplative', now: this.clock() }
    );
  }

  stopHeartbeat(): void {
    if (this.pulseTimer) {
      clearInterval(this.pulseTimer);
      this.pulseTimer = null;
    }
  }

  /**
   * "Reset": the operator has seen the failures, so the entity stops counting them against its health and settles back to
   * AWAKE. Nothing is deleted. Does nothing to the state of a run that is still going.
   */
  resetCoherence(): { acknowledged: number } {
    const { acknowledged } = resetNeuralCoherence();
    this.lastIdleActivityAt = this.clock();
    // The operator's word also lifts a routine's backoff and its pause for yielding nothing: it may try again at its next turn
    this.ensureRoutinesLoaded();
    for (const name of Object.keys(this.routines) as RoutineName[]) {
      const record = this.routines[name];
      delete record.consecutiveFailures;
      delete record.outcomes;
      record.lastExecutedAt = null;
      try {
        this.alerts?.resolve(`routine-suspended:${name}`);
        this.alerts?.resolve(`routine-unproductive:${name}`);
      } catch {
        // See enterQuarantine
      }
    }
    this.routineStore?.save({ ...this.routines });
    // The operator's word is the one thing besides a passing check that lifts the hold
    if (this.quarantine) this.liftQuarantine();
    if (this.state === 'ALERT') this.transitionState('AWAKE', 'Reset by the operator: earlier failures acknowledged.');
    this.monologue.think(
      acknowledged > 0 ? `Operator reset: ${acknowledged} earlier failed run(s) acknowledged. Counting afresh.` : 'Operator reset: nothing outstanding. Counting afresh.',
      { state: this.state, tone: 'contemplative', now: this.clock() }
    );
    return { acknowledged };
  }

  /** Current biological and cognitive readout */
  getVitals(): EntityVitals {
    this.ensureRoutinesLoaded();
    const now = this.clock();
    const metabolism = this.metabolism.getVitals(now);
    const coherence = computeNeuralCoherence();

    let currentFocus: EntityVitals['currentFocus'] = undefined;
    // 1. Check Kanban Task Board running tasks
    if (this.store) {
      const running = this.store.running();
      if (running.length > 0) {
        currentFocus = {
          taskId: running[0].id,
          title: running[0].title,
          app: running[0].app,
        };
      }
    }

    // 2. Check active initiatives in hosted applications / InitiativeService
    if (!currentFocus && this.directory && typeof (this.directory as any).runningInitiatives === 'function') {
      const runningInits = (this.directory as any).runningInitiatives();
      if (runningInits.length > 0) {
        currentFocus = {
          taskId: runningInits[0].initiativeId,
          title: runningInits[0].title,
          app: runningInits[0].app,
        };
      }
    }

    // 3. Check active autonomic routines (orient, patrol, reflect, dream, ideate)
    if (!currentFocus) {
      const routineEntries: Array<[keyof EntityVitals['routines'], string]> = [
        ['orient', 'Autonomic Workspace Orientation'],
        ['patrol', 'Continuous Codebase Security & Integrity Patrol'],
        ['reflect', 'Cognitive Self-Reflection & Memory Synthesis'],
        ['dream', 'Subconscious Memory Consolidation & Dreaming'],
        ['ideate', 'Autonomous Task Ideation'],
      ];
      for (const [key, label] of routineEntries) {
        if (this.routines[key]?.status === 'running') {
          currentFocus = {
            taskId: `routine-${key}`,
            title: label,
            app: 'autonomic',
          };
          break;
        }
      }
    }

    return {
      name: this.name,
      state: this.state,
      stateReason: !currentFocus && /^Executing active task\b/i.test(this.stateReason) ? 'Idle / Vigilant — no active runs' : this.stateReason,
      ...(this.quarantine && { quarantine: { ...this.quarantine } }),
      uptimeSeconds: Math.floor((now - this.startedAt) / 1000),
      timestamp: now,
      metabolism,
      coherence,
      currentFocus,
      routines: { ...this.routines },
    };
  }

  /** Express an internal reflection or deliberate intention */
  deliberate(thoughtText: string, tone: ThoughtTone = 'deliberate', context?: Record<string, unknown>): Thought {
    return this.monologue.think(thoughtText, {
      state: this.state,
      tone,
      context,
      now: this.clock(),
    });
  }

  /** Register an external sensory perception (GitHub, chat, email, watcher) */
  perceive(sensor: string, observation: string, meta?: Record<string, unknown>): Thought {
    const text = `I perceived input from sensory channel "${sensor}": ${observation}`;
    return this.monologue.think(text, {
      state: this.state === 'MEDITATING' || this.state === 'HIBERNATING' ? 'AWAKE' : this.state,
      tone: 'observing',
      context: { sensor, ...meta },
      now: this.clock(),
    });
  }

  /** Record a self-healing or rollback immune reflex */
  heal(action: string, reason: string): Thought {
    this.transitionState('ALERT', `Self-healing reflex: ${action} due to ${reason}`);
    const text = `Immune response: ${action}. Reason: ${reason}`;
    return this.monologue.think(text, {
      state: 'ALERT',
      tone: 'healing',
      now: this.clock(),
    });
  }

  /** Continuous autonomic pulse */
  async pulse(): Promise<void> {
    const now = this.clock();
    const vitals = this.getVitals();
    const alwaysAwake = process.env.PIPELINE_ALWAYS_AWAKE === '1' || process.env.PIPELINE_ALWAYS_AWAKE === 'true';
    const frontierActive = areFrontierModelsEnabled();

    // 1. Check frontier energy levels (energy constraints strictly apply to commercial frontier models, never local SLMs)
    if (frontierActive && !alwaysAwake && (vitals.metabolism.energyPercent <= 5 || vitals.metabolism.spentTodayUsd >= vitals.metabolism.dailyBudgetUsd)) {
      this.transitionState(
        'HIBERNATING',
        `Daily frontier energy reserve spent ($${vitals.metabolism.spentTodayUsd}/$${vitals.metabolism.dailyBudgetUsd}). Frontier operations paused.`
      );
      return;
    }

    if (this.state === 'HIBERNATING' && (alwaysAwake || !frontierActive || vitals.metabolism.energyPercent > 10)) {
      this.settleState(!frontierActive ? 'Operating on unmetered local SLMs. Active and vigilant.' : 'Energy reserves active and vigilant. Returned to wakefulness.');
      return;
    }

    // 2. Check active running tasks (preserve meditative/dreaming states for internal autonomic routines)
    if (vitals.currentFocus && !vitals.currentFocus.taskId?.startsWith('routine-')) {
      this.transitionState('AWAKE', `Executing active task "${vitals.currentFocus.title}" (${vitals.currentFocus.taskId})`);
      return;
    }
    if (!vitals.currentFocus && this.state === 'AWAKE' && /^Executing active task\b/i.test(this.stateReason)) this.stateReason = 'Idle / Vigilant — no active runs';
    // A held workspace stays on alert until a check passes: a quiet spell is not evidence
    if (this.quarantine) {
      this.transitionState('ALERT', `Workspace held: ${this.quarantine.reason}`);
      return;
    }

    // 3. Check health and trauma
    if (vitals.coherence.healthStatus === 'UNHEALTHY' || vitals.coherence.unresolvedTraumas >= 3) {
      this.transitionState(
        'ALERT',
        `Neural Coherence degraded (${vitals.coherence.healthStatus}): quality-gate pass rate ${vitals.coherence.qualityGatePassRate}%, ` +
          `risk index ${vitals.coherence.zeroTrustRiskIndex}, ${vitals.coherence.unresolvedTraumas} consecutive trauma failure(s).`
      );
      return;
    }

    // If completely idle for a while and state is ALERT, gently recover to AWAKE
    if (this.state === 'ALERT' && !vitals.currentFocus && now - this.lastIdleActivityAt > 30000) {
      this.transitionState('AWAKE', 'Restored equilibrium after incident resolution.');
    }
  }

  /**
   * Called during idle time when the board queue is empty and standing goals are satisfied.
   * Executes autonomic maintenance: dream, patrol, reflect.
   */
  async idle(): Promise<void> {
    const now = this.clock();
    this.lastIdleActivityAt = now;

    try {
      const alwaysAwake = process.env.PIPELINE_ALWAYS_AWAKE === '1' || process.env.PIPELINE_ALWAYS_AWAKE === 'true';
      const frontierActive = areFrontierModelsEnabled();

      // Energy constraints only apply to commercial frontier models.
      // Idling does not recharge energy, and local SLMs run maintenance routines freely with zero cost.
      if (frontierActive && !alwaysAwake && this.metabolism.isLowEnergy(now)) {
        this.transitionState('HIBERNATING', 'Frontier model budget exhausted; standing by for budget reset.');
        return;
      }

      // 0. Recover: unresolved failures are settled by a check of the workspace, before any new work is thought up
      await this.recover();
      const held = !this.mayIdeate();

      // Cooldowns (ROUTINE_COOLDOWN_MS) are remembered across restarts when a routine store is attached, and a routine that keeps
      // failing waits longer each time (routine_policy.ts)
      // 1. Dream: Consolidate episodic memory into Mnemory
      if (this.due('dream', now)) {
        await this.dream();
        return;
      }

      // 2. Patrol: AST Dependency drift check via Graphify
      if (this.due('patrol', now)) {
        await this.patrol();
        return;
      }

      // 3. Reflect: Self-critic analyzes engine & profiles via improver. Not while the workspace is held:
      // redesigning the engine does not mend a tree that does not build
      // Reflect and orient (and ideate below) each run a model, so they only start by themselves when idle work is switched on.
      // Dream and patrol stay: they are local bookkeeping (lessons into memory, Graphify stats) and spend no tokens.
      const modelWork = ideationSettings().enabled;
      if (modelWork && !held && this.due('reflect', now)) {
        // A routine that had nothing to work on (not enough run history, no such profile) steps aside, so the next one is still reached
        if (await this.reflect()) return;
      }

      // 4. Ideate: Proactively find tasks based on workspace and memory context
      if (modelWork && !held && this.due('ideate', now)) {
        if (await this.ideate()) return;
      }

      // 5. Orient: Workspace orientation and semantic learning
      if (modelWork && this.due('orient', now)) {
        if (await this.orient()) return;
      }
    } catch (err: any) {
      this.monologue.think(`Autonomic routine error: ${err?.message ?? err}. Re-centering equilibrium.`, {
        state: 'AWAKE',
        tone: 'alert',
        now: this.clock(),
      });
      this.settleState('Restored equilibrium after autonomic routine exception.');
    }
  }

  /** Loads the remembered routine records once, so a restart does not make every routine due at the same moment. */
  private ensureRoutinesLoaded(): void {
    if (this.routinesLoaded || !this.routineStore) return;
    this.routinesLoaded = true;
    const saved = this.routineStore.load();
    for (const name of Object.keys(this.routines) as RoutineName[]) {
      const record = saved[name];
      if (record) this.routines[name] = record;
    }
  }

  private due(name: RoutineName, now: number): boolean {
    this.ensureRoutinesLoaded();
    return routineDue(this.routines[name], ROUTINE_COOLDOWN_MS[name], now, name);
  }

  /**
   * Ends a routine's run: the cooldown starts whatever happened (or the routine would be retried on every idle tick), a failure
   * lengthens the wait, a success clears the count, and a routine that fails `BREAKER_THRESHOLD` times in a row is reported once.
   */
  private settleRoutine(name: RoutineName, outcome: { ok: true; summary?: string; productive?: boolean } | { ok: false; error: string }): void {
    const record = this.routines[name];
    record.lastExecutedAt = this.clock();
    const wasUnproductive = isUnproductive(name, record);
    record.outcomes = [...(record.outcomes ?? []), outcome.ok ? (outcome.productive === false ? 'empty' : 'productive') : 'failed'].slice(-MAX_OUTCOMES) as NonNullable<typeof record.outcomes>;
    if (outcome.ok) {
      const wasSuspended = isSuspended(record);
      record.status = 'completed';
      delete record.consecutiveFailures;
      delete record.error;
      if (outcome.summary !== undefined) record.summary = outcome.summary;
      if (wasSuspended) {
        try {
          this.alerts?.resolve(`routine-suspended:${name}`);
        } catch {
          // See enterQuarantine
        }
      }
    } else {
      record.status = 'failed';
      record.error = outcome.error;
      record.consecutiveFailures = (record.consecutiveFailures ?? 0) + 1;
      if (record.consecutiveFailures === BREAKER_THRESHOLD) {
        const hours = Math.round(backoffMs(ROUTINE_COOLDOWN_MS[name], record.consecutiveFailures) / 360_000) / 10;
        try {
          this.alerts?.raise({
            key: `routine-suspended:${name}`,
            kind: 'routine_suspended',
            severity: 'warning',
            title: `The "${name}" routine failed ${BREAKER_THRESHOLD} times in a row and is backing off (next try in ${hours} h)`,
            detail: outcome.error,
          });
        } catch {
          // An alert that cannot be sent never changes the backoff
        }
      }
    }
    // A model-time routine that has yielded nothing in a row is left alone for a week; a person is told once, and again when it yields
    const unproductive = isUnproductive(name, record);
    if (unproductive && !wasUnproductive) {
      try {
        this.alerts?.raise({
          key: `routine-unproductive:${name}`,
          kind: 'routine_suspended',
          severity: 'warning',
          title: `The "${name}" routine produced nothing in its last ${YIELD_WINDOW} runs and is paused for a week`,
          detail: 'It spends model time on its own initiative. Reset the entity from its panel to try it again sooner.',
        });
      } catch {
        // An alert that cannot be sent never changes the schedule
      }
    } else if (!unproductive && wasUnproductive) {
      try {
        this.alerts?.resolve(`routine-unproductive:${name}`);
      } catch {
        // See above
      }
    }
    this.routineStore?.save({ ...this.routines });
  }

  /** Whether proactive work (ideation, engine reflection) may start now. */
  private mayIdeate(): boolean {
    return canRunProactiveIdeation({ state: this.state, quarantined: this.quarantine !== null });
  }

  /**
   * Routine: Recover
   * A trauma (consecutive failed runs) is settled by evidence: the workspace's own type-check/build runs, and only a pass
   * clears it. A failure holds the entity (no proactive work, Autopilot off, a person told) until a later check passes.
   * Does nothing while a task runs, when nothing is unresolved, or inside the cooldown after the last check.
   */
  async recover(): Promise<WorkspaceCheck | null> {
    const now = this.clock();
    if (this.recovering) return null;
    if (computeNeuralCoherence().unresolvedTraumas === 0 && !this.quarantine) return null;
    if (this.lastRecoveryAt && now - this.lastRecoveryAt < RECOVERY_COOLDOWN_MS) return null;
    // A tree being edited fails for the wrong reason
    if (this.store && this.store.running().length > 0) return null;

    this.recovering = true;
    this.lastRecoveryAt = now;
    try {
      const workspace = this.failedWorkspace();
      this.monologue.think(`Verifying the workspace after failed runs: ${workspace}`, { state: this.state, tone: 'observing', now });
      const check = await verifyWorkspace({ workspace });

      if (check.status === 'passed') {
        const { acknowledged } = resetNeuralCoherence();
        this.liftQuarantine();
        this.recordRecovery(check, `Workspace verified after ${acknowledged} failed run(s)`);
        this.monologue.think(`Workspace verified healthy (${check.summary}). ${acknowledged} earlier failure(s) cleared.`, { state: 'AWAKE', tone: 'healing', now: this.clock() });
        if (this.state === 'ALERT') this.transitionState('AWAKE', 'Verified: the workspace passes its checks again.');
      } else if (check.status === 'failed') {
        this.enterQuarantine(check);
      } else {
        // Nothing to run is no evidence of a fault, and none of health: the failures stay counted, and a hold already in
        // place stays until someone or something proves it over
        this.monologue.think(`Workspace could not be verified: ${check.summary}`, { state: this.state, tone: 'observing', now: this.clock() });
      }
      return check;
    } catch (err: any) {
      this.monologue.think(`Workspace verification could not run: ${err?.message ?? err}`, { state: this.state, tone: 'alert', now: this.clock() });
      return null;
    } finally {
      this.recovering = false;
    }
  }

  private failedWorkspace(): string {
    try {
      const baseline = Number(getImprovementStore().getMeta(COHERENCE_BASELINE_KEY)) || 0;
      const failed = getImprovementStore()
        .recentRunsAll(30, { excludeSelfMaintenance: true })
        .find((r) => r.id > baseline && (r.status === 'FAILED_EXECUTION' || r.status === 'failed') && r.workspace);
      if (failed && existsSync(failed.workspace)) return failed.workspace;
    } catch {}
    return getWorkspaceRoot();
  }

  private enterQuarantine(check: WorkspaceCheck): void {
    const now = this.clock();
    const first = this.quarantine === null;
    this.quarantine = {
      since: this.quarantine?.since ?? now,
      lastCheckedAt: now,
      reason: check.summary,
      workspace: check.workspace,
      ...(check.command && { command: check.command }),
      ...(check.exitCode !== undefined && { exitCode: check.exitCode }),
      ...(check.outputTail && { outputTail: check.outputTail }),
    };
    this.transitionState('ALERT', `Workspace held: ${check.summary}`);
    this.monologue.think(`Workspace failed verification and is held: ${check.summary}. No new work until it passes again.`, { state: 'ALERT', tone: 'alert', now });
    if (!first) return;

    const reason = `Workspace held after a failed check, no proactive work until it passes: ${check.summary}`;
    try {
      if (this.suspendAutopilot) this.suspendAutopilot(reason);
      else if (this.store?.settings().autopilotEnabled) this.store.saveSettings({ autopilotEnabled: false });
    } catch {
      // The hold does not depend on Autopilot having heard it
    }
    try {
      this.alerts?.raise({ key: QUARANTINE_ALERT_KEY, kind: 'workspace_quarantined', severity: 'critical', title: 'Workspace failed verification: the entity is holding still', detail: check.summary });
    } catch {
      // An alert that cannot be sent never changes the hold
    }
    this.recordRecovery(check, 'Workspace failed verification');
  }

  private liftQuarantine(): void {
    if (!this.quarantine) return;
    this.quarantine = null;
    try {
      this.alerts?.resolve(QUARANTINE_ALERT_KEY);
    } catch {
      // See enterQuarantine
    }
  }

  /** Keeps what the check found where the next planner will read it: a lesson for the workspace. */
  private recordRecovery(check: WorkspaceCheck, title: string): void {
    try {
      getLessonStore().record({
        workspace: check.workspace,
        outcome: check.status === 'passed' ? 'recovered' : 'failed',
        route: 'recovery',
        title,
        text: check.status === 'passed' ? check.summary : `${check.summary}\n${check.outputTail ?? ''}`.trim(),
      });
    } catch {
      // The lesson is a record, never a condition
    }
  }

  /** Where a routine rests when it ends: on alert while the workspace is held, awake otherwise. */
  private settleState(reason: string): void {
    if (this.quarantine) this.transitionState('ALERT', `Workspace held: ${this.quarantine.reason}`);
    else this.transitionState('AWAKE', reason);
  }

  private routineContext(): EntityRoutineContext {
    return {
      monologue: this.monologue,
      board: this.board,
      directory: this.directory,
      routines: this.routines,
      clock: this.clock,
      getState: () => this.state,
      mayIdeate: () => this.mayIdeate(),
      transitionState: (next, reason) => this.transitionState(next, reason),
      settleState: (reason) => this.settleState(reason),
      settleRoutine: (name, outcome) => this.settleRoutine(name, outcome),
      getLastPatrolGraphStats: () => this.lastPatrolGraphStats,
      setLastPatrolGraphStats: (stats) => {
        this.lastPatrolGraphStats = stats;
      },
    };
  }

  /** Routine: Dream — consolidates episodic lessons into persistent Mnemory associative storage. */
  async dream(): Promise<void> {
    return runDreamRoutine(this.routineContext());
  }

  /** Routine: Patrol — inspects AST and code graph integrity via Graphify. */
  async patrol(): Promise<void> {
    return runPatrolRoutine(this.routineContext());
  }

  /** Routine: Reflect — invokes the improver profile to introspect on recent run performance. */
  async reflect(): Promise<boolean> {
    return runReflectRoutine(this.routineContext());
  }

  /** Routine: Ideate — proactively identifies tasks based on workspace state, memories, and standing goals. */
  async ideate(): Promise<boolean> {
    return runIdeateRoutine(this.routineContext());
  }

  /** Routine: Orient — surveys workspace structure and package.json to synthesize an overarching ontology. */
  async orient(): Promise<boolean> {
    return runOrientRoutine(this.routineContext());
  }

  private transitionState(newState: ConsciousnessState, reason: string): void {
    if (this.state !== newState) {
      const old = this.state;
      this.state = newState;
      this.stateReason = reason;

      this.monologue.think(
        `State shift: [${old} ➔ ${newState}] - ${reason}`,
        { state: newState, tone: newState === 'ALERT' ? 'alert' : 'deliberate', now: this.clock() }
      );
    } else {
      this.stateReason = reason;
    }
  }
}

/** Singleton shared Entity instance */
let sharedEntity: Entity | undefined;

export function getEntity(options?: EntityOptions): Entity {
  if (!sharedEntity) {
    sharedEntity = new Entity(options);
  }
  return sharedEntity;
}

export function resetEntityForTesting(): void {
  sharedEntity?.stopHeartbeat();
  sharedEntity = undefined;
}
