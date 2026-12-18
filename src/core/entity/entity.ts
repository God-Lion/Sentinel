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
import { randomUUID } from 'node:crypto';
import type { BoardService } from '../board/service.js';
import type { BoardStore } from '../board/store.js';
import type { AppDirectory } from '../server/app_directory.js';
import { getLessonStore } from '../memory/lessons.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { graphifyClient } from '../tools/graphify/client.js';
import { getImprovementStore } from '../improvement/store.js';
import { MonologueStream, sharedMonologue } from './monologue.js';
import { MetabolismTracker } from './metabolism.js';
import { COHERENCE_BASELINE_KEY, computeNeuralCoherence, resetNeuralCoherence } from './vitals.js';
import { canRunProactiveIdeation, verifyWorkspace, type WorkspaceCheck } from './recovery.js';
import { BREAKER_THRESHOLD, MAX_OUTCOMES, ROUTINE_COOLDOWN_MS, YIELD_WINDOW, backoffMs, isSuspended, isUnproductive, routineDue, type RoutineName, type RoutineStore } from './routine_policy.js';
import { dedupeIdeationCard, ideationBacklogCard, ideationSettings, mayAutoExecute, readOnlyIdeationBrief, READ_ONLY_ARCHETYPE } from './ideation.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { setPrimarySlmBusy } from '../channels/slm_dispatcher.js';
import { runInLane } from '../models/slm_lanes.js';
import { areFrontierModelsEnabled } from '../config/env.js';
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

  /** The folder the newest unresolved failure ran in; the process workspace when that is not known. */
  private failedWorkspace(): string {
    try {
      const baseline = Number(getImprovementStore().getMeta(COHERENCE_BASELINE_KEY)) || 0;
      const failed = getImprovementStore()
        .recentRunsAll(30, { excludeSelfMaintenance: true })
        .find((r) => r.id > baseline && (r.status === 'FAILED_EXECUTION' || r.status === 'failed') && r.workspace);
      if (failed) return failed.workspace;
    } catch {
      // The run history is a convenience here
    }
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

  /**
   * Routine: Dream
   * Consolidates episodic lessons into persistent Mnemory associative storage.
   */
  async dream(): Promise<void> {
    this.routines.dream.status = 'running';
    this.transitionState('DREAMING', 'Consolidating memories and lessons learned in previous runs.');

    this.monologue.think(
      'Entering dream state: synthesizing recent lessons and consolidating episodic memory.',
      { state: 'DREAMING', tone: 'contemplative', now: this.clock() }
    );

    try {
      const lessonStore = getLessonStore();
      const consolidation = lessonStore.consolidateMemories('');
      let consolidated = consolidation.consolidatedCount;

      for (const dir of consolidation.directives) {
        try {
          await mnemoryClient.remember({
            content: `[Consolidated Directive: ${dir.title}] ${dir.directive} (files: ${dir.files.join(', ')})`,
            category: 'codebase_convention',
            agentId: 'autonomic-entity-core',
          });
        } catch {
          // Mnemory server optional
        }
      }

      const lessons = lessonStore.recent('', 10);
      if (lessons.length > 0) {
        for (const lesson of lessons) {
          try {
            await mnemoryClient.remember({
              content: `[Consolidated Lesson: ${lesson.title}] Outcome: ${lesson.outcome}. ${lesson.text} (route: ${lesson.route}, files: ${(lesson.files ?? []).join(', ')})`,
              category: 'codebase_convention',
              agentId: 'autonomic-entity-core',
            });
            consolidated++;
          } catch {
            // Mnemory server may be off or local; non-fatal
          }
        }
      }

      this.settleRoutine('dream', { ok: true, summary: `Synthesized ${consolidated} lessons into long-term associative memory.` });

      this.monologue.think(
        `Dream cycle completed: synthesized ${consolidated} memory traces. Waking with renewed clarity.`,
        { state: 'AWAKE', tone: 'contemplative', now: this.clock() }
      );
    } catch (err: any) {
      this.settleRoutine('dream', { ok: false, error: err?.message ?? String(err) });
      this.monologue.think(`Dream cycle interrupted: ${err?.message ?? err}`, {
        state: 'AWAKE',
        tone: 'alert',
        now: this.clock(),
      });
    } finally {
      this.settleState('Returned from dream cycle to baseline vigilance.');
    }
  }

  /**
   * Routine: Patrol
   * Inspects AST and code graph integrity via Graphify.
   */
  async patrol(): Promise<void> {
    this.routines.patrol.status = 'running';
    this.monologue.think(
      'Patrolling codebase: inspecting architectural topology and checking for AST drift.',
      { state: 'AWAKE', tone: 'deliberate', now: this.clock() }
    );

    try {
      const stats = await graphifyClient.getStats();
      const commCount = stats.totalCommunities ?? (stats.communities ? Object.keys(stats.communities).length : 0);
      let summary = `Graphify topology: ${stats.totalNodes} nodes, ${stats.totalEdges} edges (${commCount} communities).`;

      if (this.lastPatrolGraphStats) {
        const dNodes = stats.totalNodes - this.lastPatrolGraphStats.totalNodes;
        const dEdges = stats.totalEdges - this.lastPatrolGraphStats.totalEdges;
        if (dNodes !== 0 || dEdges !== 0) {
          summary += ` Delta since last patrol: ${dNodes >= 0 ? '+' : ''}${dNodes} nodes, ${dEdges >= 0 ? '+' : ''}${dEdges} edges.`;
        }
      }
      this.lastPatrolGraphStats = { totalNodes: stats.totalNodes, totalEdges: stats.totalEdges };

      this.settleRoutine('patrol', { ok: true, summary });

      this.monologue.think(summary, { state: 'AWAKE', tone: 'observing', now: this.clock() });
    } catch (err: any) {
      this.settleRoutine('patrol', { ok: false, error: err?.message ?? String(err) });
      this.monologue.think(`Code patrol notice: Graphify query skipped (${err?.message ?? err}).`, {
        state: 'AWAKE',
        tone: 'observing',
        now: this.clock(),
      });
    }
  }

  /**
   * Routine: Reflect
   * Invokes the improver profile to introspect on recent run performance.
   */
  async reflect(): Promise<boolean> {
    if (!this.directory) {
      return false;
    }
    if (!this.mayIdeate()) {
      this.monologue.think('Self-reflection skipped: the workspace is held after a failed check.', { state: this.state, tone: 'observing', now: this.clock() });
      return false;
    }

    let improverApp;
    try {
      improverApp = this.directory.get('improver');
    } catch {
      return false;
    }

    if (!improverApp?.service) return false;

    // Check if there are recent runs to reflect on
    const improvementStore = getImprovementStore();
    // Its own earlier attempts are not evidence about the system: reflecting on them is how it fed on its own failures
    const recent = improvementStore.recentRunsAll(5, { excludeSelfMaintenance: true });
    if (recent.length < 2) {
      return false; // Not enough activity to warrant reflection
    }

    this.routines.reflect.status = 'running';
    this.transitionState('DREAMING', 'Reflecting on recent run telemetry to formulate engine enhancements.');

    this.monologue.think(
      `Initiating self-reflection across ${recent.length} recent runs to propose self-upgrades.`,
      { state: 'DREAMING', tone: 'contemplative', now: this.clock() }
    );

    const reflectId = `reflect-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
    const proposalsBefore = (() => {
      try {
        return improvementStore.listProposals({ limit: 1 })[0]?.id ?? 0;
      } catch {
        return 0;
      }
    })();

    try {
      const report = await improverApp.service.submit(
        {
          initiativeId: reflectId,
          title: 'Autonomic Self-Reflection',
          description: 'Review recent system performance, logs, and quality gate outcomes to propose targeted prompt or engine improvements.',
          requestedBy: 'LivingEntityAutonomicCore',
          // Must name something the improver's reflect workflow routes (`src/core/<path>` is an engine upgrade); a bare
          // 'src/core/' matches no route, falls through to the agent-prompt one and fails with "Name what to improve"
          targetDirectory: 'src/core/runtime',
        },
        (event) => {
          this.monologue.think(`[Reflection]: ${event.type}`, { state: 'DREAMING', tone: 'deliberate' });
        },
        { unattended: true }
      );

      // A run that ended FAILED_EXECUTION did not reflect on anything: it counts as a failure (this used to read "completed"),
      // which is what lengthens the wait
      if (report.status === 'FAILED_EXECUTION') {
        throw new Error((report as { error?: string }).error || `Run finished with status: ${report.status}`);
      }
      // Productive when it left a proposal for a person to review
      const newest = () => getImprovementStore().listProposals({ limit: 1 })[0]?.id ?? 0;
      this.settleRoutine('reflect', { ok: true, summary: `Reflection completed with status: ${report.status}`, productive: newest() > proposalsBefore });

      this.monologue.think(
        `Self-reflection completed (${report.status}). Reviewing pending evolutionary proposals.`,
        { state: 'AWAKE', tone: 'contemplative', now: this.clock() }
      );
    } catch (err: any) {
      this.settleRoutine('reflect', { ok: false, error: err?.message ?? String(err) });
      this.monologue.think(`Self-reflection yielded: ${err?.message ?? err}`, {
        state: 'AWAKE',
        tone: 'observing',
        now: this.clock(),
      });
    } finally {
      this.settleState('Resumed standard autonomic posture.');
    }
    return true;
  }

  /**
   * Routine: Ideate
   * Proactively identifies tasks based on workspace state, memories, and standing goals.
   * Leverages the default profile to think about what needs to be done.
   */
  async ideate(): Promise<boolean> {
    if (!this.directory) {
      return false;
    }
    if (!this.mayIdeate()) {
      this.monologue.think('Proactive ideation skipped: the workspace is held after a failed check.', { state: this.state, tone: 'observing', now: this.clock() });
      return false;
    }

    let ideatorApp;
    try {
      ideatorApp = this.directory.get(this.directory.defaultName());
    } catch {
      return false;
    }

    if (!ideatorApp?.service) return false;

    this.routines.ideate.status = 'running';
    this.transitionState('MEDITATING', 'Analyzing workspace and memories to proactively identify new tasks.');

    this.monologue.think(
      `Initiating proactive ideation to discover tasks based on current environment and memories.`,
      { state: 'MEDITATING', tone: 'contemplative', now: this.clock() }
    );

    const ideateId = `ideate-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;

    try {
      const profiles = this.directory.names().join(', ');
      // Unless PIPELINE_IDLE_AUTO_EXECUTE is on, the run is the read-only inquiry route: one analyst with no write tools, so the
      // team's pipeline (and its engineer) never starts on the entity's own initiative. A profile without that route fails the run.
      // A failing quality gate also keeps it read-only (`mayAutoExecute`): nothing new is built while recent runs are being rejected.
      const settings = ideationSettings();
      const passRate = computeNeuralCoherence().qualityGatePassRate;
      const readOnly = !mayAutoExecute(settings, passRate);
      if (readOnly && settings.autoExecute) {
        this.monologue.think(`Auto-execute paused: the quality-gate pass rate is ${passRate}%, so this ideation only proposes.`, {
          state: 'MEDITATING',
          tone: 'observing',
          now: this.clock(),
        });
      }

      const report = await ideatorApp.service.submit(
        {
          initiativeId: ideateId,
          title: 'Autonomic Proactive Ideation',
          description: readOnly
            ? readOnlyIdeationBrief(profiles)
            : `Review the current workspace, recent memories, and active goals. Propose 1-2 new high-value tasks that should be done next to improve or advance the project. For each task, decide which profile is best suited to handle it from this list: [${profiles}]. Use your board tools to create these tasks, providing the chosen profile name in the \`app\` parameter, or detail your findings.`,
          requestedBy: 'LivingEntityAutonomicCore',
          ...(readOnly && { executionArchetype: READ_ONLY_ARCHETYPE }),
        },
        (event) => {
          this.monologue.think(`[Ideation]: ${event.type}`, { state: 'MEDITATING', tone: 'deliberate' });
        },
        { unattended: true }
      );

      // Read-only: the analyst's proposals wait in the Backlog, which Autopilot never picks from, until a person places them
      let filed = false;
      const proposals = typeof (report as { summary?: unknown }).summary === 'string' ? (report as { summary: string }).summary.trim() : '';
      if (readOnly && this.board && proposals && report.status === 'EXECUTED_SUCCESSFULLY') {
        try {
          const existing = this.board.snapshot().tasks;
          const dedupe = dedupeIdeationCard(proposals, existing);
          if (dedupe.duplicateOf) {
            this.monologue.think(`Skipped duplicate ideation proposals (matches ${dedupe.duplicateOf.id}).`, { state: 'AWAKE', tone: 'observing', now: this.clock() });
          } else {
            for (const stale of dedupe.staleToArchive) {
              try {
                this.board.grooming.archive(stale.id, 'Superseded by newer ideation proposals');
              } catch {
                // Best-effort archival of older untouched backlog ideation stubs
              }
            }
            this.board.create(this.directory.defaultName(), ideationBacklogCard(proposals, new Date(this.clock())), { origin: 'agent', createdBy: 'agent:ideation' });
            filed = true;
          }
        } catch (err: any) {
          this.monologue.think(`Ideation proposals could not be filed on the board: ${err?.message ?? err}`, { state: 'AWAKE', tone: 'observing', now: this.clock() });
        }
      }

      // A rolled-back or failed ideation is a failure for the backoff, though what it proposed (if anything) is still kept
      const ideationSummary = `Ideation completed with status: ${report.status}${readOnly ? (filed ? '; proposals filed in the Backlog for review' : '; read-only, nothing started') : ''}`;
      if (report.status === 'FAILED_EXECUTION') {
        this.settleRoutine('ideate', { ok: false, error: (report as { error?: string }).error || `Run finished with status: ${report.status}` });
      } else {
        // Read-only ideation is productive when its proposals reached the Backlog; with auto-execute it is when the run succeeded
        this.settleRoutine('ideate', { ok: true, summary: ideationSummary, productive: readOnly ? filed : report.status === 'EXECUTED_SUCCESSFULLY' });
      }

      this.monologue.think(
        readOnly
          ? `Proactive ideation completed (${report.status}). ${filed ? 'Proposals are in the Backlog, waiting for a person.' : 'Nothing was started.'}`
          : `Proactive ideation completed (${report.status}). Tasks have been formulated.`,
        { state: 'AWAKE', tone: 'contemplative', now: this.clock() }
      );
    } catch (err: any) {
      this.settleRoutine('ideate', { ok: false, error: err?.message ?? String(err) });
      this.monologue.think(`Self-ideation yielded: ${err?.message ?? err}`, {
        state: 'AWAKE',
        tone: 'observing',
        now: this.clock(),
      });
    } finally {
      this.settleState('Resumed standard autonomic posture.');
    }
    return true;
  }

  /**
   * Routine: Orient
   * Proactively scans the workspace structure and package.json to synthesize an overarching ontology.
   * Feeds this summary into Mnemory.
   */
  async orient(): Promise<boolean> {
    if (!this.directory) return false;

    let surveyorApp;
    try {
      surveyorApp = this.directory.get(this.directory.defaultName());
    } catch {
      return false;
    }

    if (!surveyorApp?.service) return false;

    this.routines.orient.status = 'running';
    setPrimarySlmBusy(true);
    this.transitionState('MEDITATING', 'Surveying workspace to synthesize an overarching codebase ontology.');

    this.monologue.think(
      `Initiating workspace orientation to map core domains and architectures.`,
      { state: 'MEDITATING', tone: 'contemplative', now: this.clock() }
    );

    const orientId = `orient-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;

    try {
      const submitSurvey = () =>
        surveyorApp.service.submit(
          {
            initiativeId: orientId,
            title: 'What is the structure, purpose, and technology stack of this workspace?',
            description: `Analyze the project workspace (including package.json, READMEs, and root directory structure). Provide a concise high-level summary of its primary purpose, architecture, and technology stack.`,
            requestedBy: 'LivingEntityAutonomicCore',
            assignee: { kind: 'agent', agentId: 'workspace-analyst' },
          },
          (event) => this.monologue.think(`[Orientation]: ${event.type}`, { state: 'MEDITATING', tone: 'observing' }), { unattended: true }
        );
      const report = await runInLane('background', submitSurvey); // nobody asked for it: background work, gives way to a person

      const failed = report.status === 'FAILED_EXECUTION' || (report as any).status === 'failed';
      if (failed) {
        throw new Error((report as any).error || `Run finished with status: ${report.status}`);
      }

      this.settleRoutine('orient', { ok: true, summary: `Workspace orientation completed with status: ${report.status}` });

      if (report.summary) {
        try {
          await mnemoryClient.remember({
            content: `Workspace Architectural Ontology:\n${report.summary}`,
            category: 'architectural_decision',
            agentId: 'autonomic-entity-core',
          });
        } catch {
          // Mnemory server optional
        }
      }

      this.monologue.think(
        `Workspace orientation complete. Core architectural ontology saved to Mnemory.`,
        { state: 'AWAKE', tone: 'contemplative', now: this.clock() }
      );
    } catch (err: any) {
      this.settleRoutine('orient', { ok: false, error: err?.message ?? String(err) });
      this.monologue.think(`Workspace orientation yielded: ${err?.message ?? err}`, {
        state: 'AWAKE',
        tone: 'alert',
        now: this.clock(),
      });
    } finally {
      setPrimarySlmBusy(false);
      this.settleState('Resumed standard autonomic posture.');
    }
    return true;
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
