/**
 * Lane scheduler for the local model cluster.
 *
 * Two engines share one CPU-only machine: `primary` (LM Studio, one request at a time) and `secondary` (Ollama, a few parallel slots).
 * Everything that wants a model says which lane it is in, and the scheduler decides who gets a slot:
 *
 *   - `decision`:   a person (or a channel) is waiting on the answer: chat replies, intent classification, voice. Never queues for long.
 *   - `agent`:      a pipeline run is working: its turns queue for the primary, in order, and are never cut off.
 *   - `background`: maintenance nobody asked for (idle jobs, orientation). Cut off the moment a decision needs its slot.
 *
 * A lease is held for ONE model call, not for a whole run, so a decision gets in between an agent's turns.
 *
 * What a `decision` request does when the engine is full:
 *   - the holder is `background`: the holder is aborted (the server stops generating when the connection closes) and the request waits for the slot;
 *   - the holder is `agent` and expected to finish within `decisionWaitMs` (judged from how long such calls have been taking): it waits for it;
 *   - otherwise it is refused with `spill`, and the caller sends it to the other engine (a worse answer now beats a better one in a minute).
 * `agent` and `background` requests queue (bounded, in priority order), and are shed when the queue is full or they have waited too long.
 *
 * Every lease also expires (`maxHoldMs`) so a caller that forgets to release cannot block an engine for good.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getVramSnapshot, isChannelIdle, shouldDeferBackgroundWork } from './vram_policy.js';

export type SlmEngine = 'primary' | 'secondary';
export type SlmLane = 'decision' | 'agent' | 'background';
export type SlmRefusal = 'spill' | 'shed' | 'timeout' | 'aborted';
export type SlmModelState = 'stopped' | 'idle' | 'running' | 'degraded';

export interface SlmModelTelemetry {
  id: SlmEngine;
  model: string;
  baseUrl: string;
  state: SlmModelState;
  inflight: number;
  slots: number;
  queueDepth: number;
  activeLanes: SlmLane[];
  /** True when the last health probe reached the engine endpoint; false when unreachable; undefined if not yet probed. */
  reachable?: boolean;
  /** True when the model is currently resident in VRAM (e.g. reported by Ollama `/api/ps`). */
  loadedInVram?: boolean;
  lastLatencyMs?: number;
  lastError?: string;
  seq: number;
  updatedAt: number;
}

export interface SlmDispatchRecord {
  id: string;
  lane: SlmLane;
  target: SlmEngine;
  fallbackFrom?: SlmEngine;
  ts: number;
}

export type SlmTelemetryEvent =
  | {
      kind: 'slm.model_state';
      modelId: SlmEngine;
      model: string;
      state: SlmModelState;
      inflight: number;
      queueDepth: number;
      activeLanes: SlmLane[];
      reachable?: boolean;
      loadedInVram?: boolean;
      latencyMs?: number;
      errorCode?: string;
      updatedAt: number;
    }
  | {
      kind: 'slm.dispatch';
      id: string;
      lane: SlmLane;
      target: SlmEngine;
      fallbackFrom?: SlmEngine;
      ts: number;
    };

export type SlmTelemetryListener = (event: SlmTelemetryEvent) => void;

const RANK: Record<SlmLane, number> = { decision: 0, agent: 1, background: 2 };
const LANES: SlmLane[] = ['decision', 'agent', 'background'];
const ENGINES: SlmEngine[] = ['primary', 'secondary'];

/** The holder was cut off because a request in a higher lane needed its slot. */
export class SlmPreemptedError extends Error {
  override name = 'SlmPreemptedError';
  constructor(readonly engine: SlmEngine, readonly by: SlmLane) {
    super(`The ${engine} model was needed for a ${by} request`);
  }
}

/** A request the scheduler would not take (queue full, waited too long, or told to go elsewhere). */
export class SlmRefusedError extends Error {
  override name = 'SlmRefusedError';
  constructor(readonly engine: SlmEngine, readonly lane: SlmLane, readonly reason: SlmRefusal) {
    super(`The ${engine} model is saturated for the ${lane} lane (${reason})`);
  }
}

const laneStore = new AsyncLocalStorage<SlmLane>();

/** Runs `fn`, and every model call it makes (however deep), in `lane`. */
export const runInLane = <T>(lane: SlmLane, fn: () => T): T => laneStore.run(lane, fn);
export const currentLane = (): SlmLane | undefined => laneStore.getStore();

const queuedSignals = new WeakSet<AbortSignal>();

/**
 * Marks a run's abort signal as "waiting its turn for a model slot" while it is. A run that judges its model by silence (no first
 * word within N seconds) asks `isQueuedForModel` before giving up: a turn in the queue is waiting, not stalled.
 */
export function markQueuedForModel(signal: AbortSignal | undefined, queued: boolean): void {
  if (!signal) return;
  if (queued) queuedSignals.add(signal);
  else queuedSignals.delete(signal);
}

export const isQueuedForModel = (signal: AbortSignal): boolean => queuedSignals.has(signal);

export interface SlmLease {
  readonly engine: SlmEngine;
  readonly lane: SlmLane;
  /** Fires when a higher lane takes the slot (or the lease expires). Pass it to the model call. */
  readonly signal: AbortSignal;
  readonly waitedMs: number;
  /** A `decision` lease that took its slot right after a background call was cut off for it: its first tokens come from a cold cache. */
  readonly afterCutOff: boolean;
  /** Idempotent. */
  release(): void;
}

export type SlmAdmission = { ok: true; lease: SlmLease } | { ok: false; reason: SlmRefusal };

export interface AcquireOptions {
  /** The caller's own signal: aborting it leaves the queue. */
  signal?: AbortSignal;
  /** How long to wait for a slot. Default depends on the lane. */
  maxWaitMs?: number;
  /** A `decision` request waits for the slot instead of being told to `spill` (it still cuts off background work). */
  queue?: boolean;
}

export interface SlmSchedulerOptions {
  enabled?: boolean;
  slots?: Partial<Record<SlmEngine, number>>;
  /** Optional combined in-flight cap when primary and secondary share one local inference server (e.g. Ollama). */
  sharedSlots?: number;
  /** Slots background work may never take, per engine (so a chat always finds one free). */
  reserve?: Partial<Record<SlmEngine, number>>;
  decisionWaitMs?: number;
  maxQueued?: Partial<Record<SlmLane, number>>;
  maxWaitMs?: Partial<Record<SlmLane, number>>;
  maxHoldMs?: number;
  /** How long a decision waits for a cut-off holder to let go before giving up and spilling. */
  preemptGraceMs?: number;
  now?: () => number;
  /** Told when a call is cut off and how long it had run, so it shows whether long generations are being wasted. Default: silent. */
  log?: (message: string) => void;
}

interface Holder {
  id: number;
  engine: SlmEngine;
  lane: SlmLane;
  since: number;
  abort: AbortController;
  preempted: boolean;
  /** When the cut-off was ordered: the distance to the release is how long the server took to let go. */
  preemptedAt?: number;
}

interface Waiter {
  seq: number;
  engine: SlmEngine;
  lane: SlmLane;
  enqueuedAt: number;
  grant(): void;
  refuse(reason: SlmRefusal): void;
}

interface LaneStats {
  granted: number;
  spilled: number;
  shed: number;
  timedOut: number;
  preemptedOthers: number;
  /** Calls of this lane that were cut off for a decision, how long they had run in all, and the longest one. */
  cutOff: number;
  cutOffRunMs: number;
  cutOffLongestMs: number;
  /** Cut-off calls that have let go since, the time they took to do so (abort to release) in all, and the longest. */
  cutOffReleased: number;
  cutOffReleaseMs: number;
  cutOffReleaseLongestMs: number;
  waits: number[];
}

export interface SlmSchedulerSnapshot {
  enabled: boolean;
  engines: Record<
    SlmEngine,
    {
      slots: number;
      inFlight: Array<{ lane: SlmLane; ageMs: number; preempted: boolean }>;
      queued: Record<SlmLane, number>;
    }
  >;
  lanes: Record<SlmLane, { granted: number; spilled: number; shed: number; timedOut: number; preemptedOthers: number; cutOff: number; cutOffRunMs: number; cutOffLongestMs: number; cutOffReleased: number; cutOffReleaseMs: number; cutOffReleaseLongestMs: number; waitP50Ms: number; waitP95Ms: number }>;
}

const WAIT_SAMPLES = 64;
const EWMA_ALPHA = 0.3;
/** A cut-off older than this was not what a decision's slot was freed for. */
const CUT_OFF_CLAIM_MS = 30_000;

const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
};

export class SlmScheduler {
  private readonly enabled: boolean;
  private readonly slots: Record<SlmEngine, number>;
  private readonly sharedSlots: number | undefined;
  private readonly reserve: Record<SlmEngine, number>;
  private readonly decisionWaitMs: number;
  private readonly maxQueued: Record<SlmLane, number>;
  private readonly maxWaitMs: Record<SlmLane, number>;
  private readonly maxHoldMs: number;
  private readonly preemptGraceMs: number;
  private readonly clock: () => number;
  private readonly log: (message: string) => void;
  private readonly holders: Holder[] = [];
  private readonly queue: Waiter[] = [];
  /** How long a call has been taking, per engine and lane: the basis for "will it be done soon". */
  private readonly holdEwma = new Map<string, number>();
  /** When a call was last cut off on an engine and no decision has taken the freed slot yet. */
  private readonly cutOffAt = new Map<SlmEngine, number>();
  private readonly stats: Record<SlmLane, LaneStats> = {
    decision: { granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0, cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0, waits: [] },
    agent: { granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0, cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0, waits: [] },
    background: { granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0, cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0, waits: [] },
  };
  private holderSeq = 0;
  private waiterSeq = 0;
  private telemetrySeq = 0;
  private dispatchSeq = 0;
  private readonly listeners = new Set<SlmTelemetryListener>();
  private readonly lastEmitAt = new Map<string, number>();
  private readonly lastErrorByEngine: Partial<Record<SlmEngine, { code: string; at: number }>> = {};
  private readonly lastLatencyByEngine: Partial<Record<SlmEngine, number>> = {};
  private readonly healthByEngine: Partial<Record<SlmEngine, { reachable: boolean; loadedInVram?: boolean; checkedAt: number }>> = {};
  private readonly recentDispatches: SlmDispatchRecord[] = [];
  private readonly throttleMs = 300;

  constructor(options: SlmSchedulerOptions = {}) {
    this.enabled = options.enabled ?? true;
    const slotsFor = (engine: SlmEngine) => Math.max(1, Math.floor(options.slots?.[engine] ?? (engine === 'primary' ? 1 : 2)));
    this.slots = { primary: slotsFor('primary'), secondary: slotsFor('secondary') };
    this.sharedSlots = options.sharedSlots !== undefined && Number.isFinite(options.sharedSlots) ? Math.max(1, Math.floor(options.sharedSlots)) : undefined;
    // By default the secondary keeps one slot free of background work (when it has more than one); the primary relies on cutting work off instead
    this.reserve = {
      primary: Math.max(0, options.reserve?.primary ?? 0),
      secondary: Math.max(0, options.reserve?.secondary ?? (this.slots.secondary > 1 ? 1 : 0)),
    };
    this.decisionWaitMs = options.decisionWaitMs ?? 1000;
    this.maxQueued = { decision: 8, agent: 16, background: 2, ...options.maxQueued };
    this.maxWaitMs = { decision: 4000, agent: 10 * 60_000, background: 60_000, ...options.maxWaitMs };
    this.maxHoldMs = options.maxHoldMs ?? 20 * 60_000;
    this.preemptGraceMs = options.preemptGraceMs ?? 2000;
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  async acquire(engine: SlmEngine, lane: SlmLane, options: AcquireOptions = {}): Promise<SlmAdmission> {
    if (options.signal?.aborted) return { ok: false, reason: 'aborted' };
    if (!this.enabled) return { ok: true, lease: this.grant(engine, lane, this.clock()) };
    this.reap();
    if (lane === 'background' && shouldDeferBackgroundWork().defer) return this.shed(lane);

    if (this.canGrant(engine, lane)) return { ok: true, lease: this.grant(engine, lane, this.clock()) };

    const queued = this.queue.filter((w) => w.engine === engine && w.lane === lane).length;
    if (lane === 'decision') {
      // Background work is cut off whatever happens next: a person is waiting
      const cutOff = this.preemptBackground(engine);
      if (options.queue) {
        if (queued >= this.maxQueued.decision) return this.shed(lane);
        return this.enqueue(engine, lane, options, options.maxWaitMs ?? this.maxWaitMs.decision, false);
      }
      const patience = cutOff ? this.preemptGraceMs : this.expectedWaitMs(engine) <= this.decisionWaitMs ? this.decisionWaitMs : 0;
      if (patience <= 0 || queued >= this.maxQueued.decision) {
        this.stats.decision.spilled++;
        return { ok: false, reason: 'spill' };
      }
      return this.enqueue(engine, lane, options, Math.min(patience, options.maxWaitMs ?? patience), true);
    }

    if (lane === 'agent') this.preemptBackground(engine, 'agent');
    if (queued >= this.maxQueued[lane]) return this.shed(lane);
    return this.enqueue(engine, lane, options, options.maxWaitMs ?? this.maxWaitMs[lane], false);
  }

  private shed(lane: SlmLane): SlmAdmission {
    this.stats[lane].shed++;
    return { ok: false, reason: 'shed' };
  }

  /** Runs `fn` holding a lease; throws `SlmRefusedError` when none is given. */
  async run<T>(engine: SlmEngine, lane: SlmLane, options: AcquireOptions, fn: (lease: SlmLease) => Promise<T>): Promise<T> {
    const admission = await this.acquire(engine, lane, options);
    if (!admission.ok) throw new SlmRefusedError(engine, lane, admission.reason);
    try {
      return await fn(admission.lease);
    } finally {
      admission.lease.release();
    }
  }

  snapshot(): SlmSchedulerSnapshot {
    this.reap();
    const now = this.clock();
    const engine = (e: SlmEngine) => ({
      slots: this.slots[e],
      inFlight: this.holders.filter((h) => h.engine === e).map((h) => ({ lane: h.lane, ageMs: Math.max(0, now - h.since), preempted: h.preempted })),
      queued: Object.fromEntries(LANES.map((l) => [l, this.queue.filter((w) => w.engine === e && w.lane === l).length])) as Record<SlmLane, number>,
    });
    return {
      enabled: this.enabled,
      engines: { primary: engine('primary'), secondary: engine('secondary') },
      lanes: Object.fromEntries(
        LANES.map((l) => {
          const { waits, ...counts } = this.stats[l];
          return [l, { ...counts, waitP50Ms: percentile(waits, 0.5), waitP95Ms: percentile(waits, 0.95) }];
        })
      ) as SlmSchedulerSnapshot['lanes'],
    };
  }

  /** Subscribes to throttled real-time `slm.model_state` and `slm.dispatch` telemetry events. */
  subscribeTelemetry(listener: SlmTelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Records a degraded error code (e.g. `timeout`, `ctx-400`, `500`) or fallback route for an engine. */
  recordEngineOutcome(engine: SlmEngine, opts: { errorCode?: string; latencyMs?: number; fallbackFrom?: SlmEngine; lane?: SlmLane }): void {
    const now = this.clock();
    if (opts.latencyMs !== undefined) this.lastLatencyByEngine[engine] = Math.round(opts.latencyMs);
    if (opts.errorCode) {
      this.lastErrorByEngine[engine] = { code: opts.errorCode, at: now };
    } else if (opts.latencyMs !== undefined) {
      delete this.lastErrorByEngine[engine];
    }
    if (opts.fallbackFrom && opts.lane) {
      this.emitDispatch(engine, opts.lane, opts.fallbackFrom);
    }
    this.emitModelState(engine, true);
  }

  /** Updates probed reachability and VRAM residency for an engine, emitting a state frame when visibility changes. */
  setEngineHealth(engine: SlmEngine, health: { reachable: boolean; loadedInVram?: boolean; checkedAt?: number }): void {
    const prev = this.healthByEngine[engine];
    const next = {
      reachable: health.reachable,
      ...(health.loadedInVram !== undefined ? { loadedInVram: health.loadedInVram } : {}),
      checkedAt: health.checkedAt ?? this.clock(),
    };
    this.healthByEngine[engine] = next;
    const changed = !prev || prev.reachable !== next.reachable || prev.loadedInVram !== next.loadedInVram;
    if (changed) this.emitModelState(engine, true);
  }

  /** Normalized dual-model snapshot for `/api/slm-lanes` hydration. */
  modelTelemetry(env: NodeJS.ProcessEnv = process.env): {
    models: Record<SlmEngine, SlmModelTelemetry>;
    recentDispatches: SlmDispatchRecord[];
  } {
    this.reap();
    const now = this.clock();
    const build = (engine: SlmEngine): SlmModelTelemetry => {
      const model =
        engine === 'primary'
          ? (env.PRIMARY_SLM_MODEL || env.LOCAL_LLM_MODEL || '').trim()
          : (env.SECONDARY_SLM_MODEL || '').trim();
      const baseUrl =
        engine === 'primary'
          ? (env.PRIMARY_SLM_BASE_URL || env.LOCAL_LLM_BASE_URL || 'http://127.0.0.1:11434/v1').trim()
          : (env.SECONDARY_SLM_BASE_URL || 'http://127.0.0.1:11434/v1').trim();
      const disabled = !model || /^(off|false|0|none)$/i.test(model);
      const holders = this.holdersOf(engine);
      const queueDepth = this.queue.filter((w) => w.engine === engine).length;
      const err = this.lastErrorByEngine[engine];
      const health = this.healthByEngine[engine];
      // Treat an error as active degradation for 60s unless cleared by a healthy completion
      const degraded = Boolean(err && now - err.at < 60_000);
      const unreachable = health !== undefined && !health.reachable;
      const state: SlmModelState = disabled
        ? 'stopped'
        : holders.length > 0
          ? 'running'
          : unreachable
            ? 'stopped'
            : degraded
              ? 'degraded'
              : 'idle';
      return {
        id: engine,
        model: disabled ? 'unconfigured' : model,
        baseUrl,
        state,
        inflight: holders.length,
        slots: this.slots[engine],
        queueDepth,
        activeLanes: [...new Set(holders.map((h) => h.lane))],
        ...(health !== undefined ? { reachable: health.reachable } : {}),
        ...(health?.loadedInVram !== undefined ? { loadedInVram: health.loadedInVram } : {}),
        ...(this.lastLatencyByEngine[engine] !== undefined ? { lastLatencyMs: this.lastLatencyByEngine[engine] } : {}),
        ...(degraded && err ? { lastError: err.code } : {}),
        seq: this.telemetrySeq,
        updatedAt: now,
      };
    };
    return {
      models: { primary: build('primary'), secondary: build('secondary') },
      recentDispatches: this.recentDispatches.slice(-10),
    };
  }

  private emitDispatch(target: SlmEngine, lane: SlmLane, fallbackFrom?: SlmEngine): void {
    const now = this.clock();
    const record: SlmDispatchRecord = {
      id: `slm-${++this.dispatchSeq}`,
      lane,
      target,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      ts: now,
    };
    this.recentDispatches.push(record);
    if (this.recentDispatches.length > 20) this.recentDispatches.shift();
    const throttleKey = `dispatch:${target}:${lane}`;
    const prev = this.lastEmitAt.get(throttleKey) ?? 0;
    if (!fallbackFrom && now - prev < this.throttleMs) return;
    this.lastEmitAt.set(throttleKey, now);
    this.broadcast({ kind: 'slm.dispatch', ...record });
  }

  private emitModelState(engine: SlmEngine, force = false): void {
    const now = this.clock();
    const throttleKey = `state:${engine}`;
    const prev = this.lastEmitAt.get(throttleKey) ?? 0;
    if (!force && now - prev < this.throttleMs) return;
    this.lastEmitAt.set(throttleKey, now);
    this.telemetrySeq++;
    const snap = this.modelTelemetry().models[engine];
    this.broadcast({
      kind: 'slm.model_state',
      modelId: engine,
      model: snap.model,
      state: snap.state,
      inflight: snap.inflight,
      queueDepth: snap.queueDepth,
      activeLanes: snap.activeLanes,
      ...(snap.reachable !== undefined ? { reachable: snap.reachable } : {}),
      ...(snap.loadedInVram !== undefined ? { loadedInVram: snap.loadedInVram } : {}),
      ...(snap.lastLatencyMs !== undefined ? { latencyMs: snap.lastLatencyMs } : {}),
      ...(snap.lastError ? { errorCode: snap.lastError } : {}),
      updatedAt: now,
    });
  }

  private broadcast(event: SlmTelemetryEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Telemetry listeners never break scheduling
      }
    }
  }

  /** Preempts any in-flight background call on `engine` (e.g. when a live voice session pins that engine). */
  preemptBackgroundOn(engine: SlmEngine): boolean {
    return this.preemptBackground(engine, 'decision');
  }

  /** One line for a health report. */
  describe(): string {
    const s = this.snapshot();
    const part = (e: SlmEngine) => {
      const x = s.engines[e];
      const queued = LANES.reduce((n, l) => n + x.queued[l], 0);
      return `${e} ${x.inFlight.length}/${x.slots} busy${x.inFlight.length ? ` (${x.inFlight.map((h) => h.lane).join(',')})` : ''}${queued ? `, ${queued} queued` : ''}`;
    };
    const d = s.lanes.decision;
    return `${part('primary')}; ${part('secondary')}; decision wait p95 ${d.waitP95Ms} ms, spilled ${d.spilled}`;
  }

  // ---- internals ----

  private holdersOf(engine: SlmEngine): Holder[] {
    return this.holders.filter((h) => h.engine === engine);
  }

  /**
   * Effective reserved slots for `engine`. On `secondary`, `SLM_SECONDARY_RESERVE` stays strictly
   * protected during active or recently active voice/chat windows, and relaxes for background work
   * only when `isChannelIdle()` is true and VRAM pressure is `normal`.
   */
  private effectiveReserve(engine: SlmEngine): number {
    const base = this.reserve[engine];
    if (base <= 0) return 0;
    if (engine === 'secondary' && isChannelIdle() && getVramSnapshot().pressure === 'normal') {
      return 0;
    }
    return base;
  }

  /** A free slot, that this lane may take, with nobody of the same or a higher priority already waiting for it. */
  private canGrant(engine: SlmEngine, lane: SlmLane): boolean {
    if (this.sharedSlots !== undefined && this.holders.length >= this.sharedSlots) return false;
    const held = this.holdersOf(engine).length;
    if (held >= this.slots[engine]) return false;
    const reserve = this.effectiveReserve(engine);
    if (lane === 'background' && this.slots[engine] - reserve <= held && reserve > 0) return false;
    return !this.queue.some((w) => w.engine === engine && RANK[w.lane] <= RANK[lane]);
  }

  private grant(engine: SlmEngine, lane: SlmLane, enqueuedAt: number): SlmLease {
    const now = this.clock();
    const abort = new AbortController();
    const holder: Holder = { id: ++this.holderSeq, engine, lane, since: now, abort, preempted: false };
    this.holders.push(holder);
    const waitedMs = Math.max(0, now - enqueuedAt);
    const stats = this.stats[lane];
    stats.granted++;
    stats.waits.push(waitedMs);
    if (stats.waits.length > WAIT_SAMPLES) stats.waits.shift();
    // The first decision to get a slot after a cut-off is the one the cut-off was for
    const cutAt = this.cutOffAt.get(engine);
    const afterCutOff = lane === 'decision' && cutAt !== undefined && now - cutAt <= CUT_OFF_CLAIM_MS;
    if (lane === 'decision') this.cutOffAt.delete(engine);
    this.emitDispatch(engine, lane);
    this.emitModelState(engine);
    let released = false;
    return {
      engine,
      lane,
      signal: abort.signal,
      waitedMs,
      afterCutOff,
      release: () => {
        if (released) return;
        released = true;
        this.drop(holder);
        this.pump(engine);
        this.emitModelState(engine);
      },
    };
  }

  private drop(holder: Holder): void {
    const at = this.holders.indexOf(holder);
    if (at < 0) return;
    this.holders.splice(at, 1);
    const key = `${holder.engine}:${holder.lane}`;
    const now = this.clock();
    const took = Math.max(0, now - holder.since);
    if (holder.preempted && holder.preemptedAt !== undefined) this.noteReleased(holder, Math.max(0, now - holder.preemptedAt));
    const before = this.holdEwma.get(key);
    // A call that was cut off says nothing about how long such calls take
    if (!holder.preempted) {
      this.holdEwma.set(key, before === undefined ? took : before + EWMA_ALPHA * (took - before));
      this.lastLatencyByEngine[holder.engine] = took;
      delete this.lastErrorByEngine[holder.engine];
    }
  }

  /** A cut-off call let go `releaseMs` after it was told to: how long the server took to stop generating and free the slot. */
  private noteReleased(holder: Holder, releaseMs: number): void {
    const victim = this.stats[holder.lane];
    victim.cutOffReleased++;
    victim.cutOffReleaseMs += releaseMs;
    victim.cutOffReleaseLongestMs = Math.max(victim.cutOffReleaseLongestMs, releaseMs);
    this.log(`the cut-off ${holder.lane} call on the ${holder.engine} let go ${releaseMs} ms after it was told to (average ${Math.round(victim.cutOffReleaseMs / victim.cutOffReleased)} ms, longest ${victim.cutOffReleaseLongestMs} ms)`);
  }

  /** Aborts the newest background holder (it has done the least). True when one was cut off or is already being. */
  private preemptBackground(engine: SlmEngine, by: SlmLane = 'decision'): boolean {
    const background = this.holdersOf(engine).filter((h) => h.lane === 'background');
    if (background.length === 0) return false;
    const target = background.find((h) => !h.preempted) ?? background[0];
    if (!target.preempted) {
      target.preempted = true;
      target.preemptedAt = this.clock();
      if (by === 'decision') this.cutOffAt.set(engine, target.preemptedAt);
      target.abort.abort(new SlmPreemptedError(engine, by));
      this.stats[by].preemptedOthers++;
      const ranMs = Math.max(0, this.clock() - target.since);
      const victim = this.stats[target.lane];
      victim.cutOff++;
      victim.cutOffRunMs += ranMs;
      victim.cutOffLongestMs = Math.max(victim.cutOffLongestMs, ranMs);
      this.log(`cut off a ${target.lane} call on the ${engine} for a ${by} after it had run ${(ranMs / 1000).toFixed(1)} s (${victim.cutOff} so far, longest ${(victim.cutOffLongestMs / 1000).toFixed(1)} s)`);
    }
    return true;
  }

  /**
   * How long until a holder lets go, as far as can be told: the soonest finish among the `agent` and `decision` holders,
   * judged by how long such calls have taken before. Unknown (no history) counts as never.
   */
  private expectedWaitMs(engine: SlmEngine): number {
    const now = this.clock();
    let soonest = Infinity;
    for (const h of this.holdersOf(engine)) {
      if (h.lane === 'decision') continue; // another decision: sent elsewhere rather than made to wait behind
      const typical = this.holdEwma.get(`${engine}:${h.lane}`);
      if (typical !== undefined) soonest = Math.min(soonest, Math.max(0, typical - (now - h.since)));
    }
    return soonest;
  }

  private enqueue(engine: SlmEngine, lane: SlmLane, options: AcquireOptions, maxWaitMs: number, spillOnTimeout: boolean): Promise<SlmAdmission> {
    return new Promise<SlmAdmission>((resolve) => {
      const enqueuedAt = this.clock();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const settle = (admission: SlmAdmission) => {
        if (timer) clearTimeout(timer);
        if (onAbort) options.signal?.removeEventListener('abort', onAbort);
        const at = this.queue.indexOf(waiter);
        if (at >= 0) this.queue.splice(at, 1);
        resolve(admission);
      };
      const waiter: Waiter = {
        seq: ++this.waiterSeq,
        engine,
        lane,
        enqueuedAt,
        grant: () => settle({ ok: true, lease: this.grant(engine, lane, enqueuedAt) }),
        refuse: (reason) => settle({ ok: false, reason }),
      };
      this.queue.push(waiter);
      timer = setTimeout(() => {
        if (spillOnTimeout) this.stats[lane].spilled++;
        else this.stats[lane].timedOut++;
        waiter.refuse(spillOnTimeout ? 'spill' : 'timeout');
      }, Math.max(1, maxWaitMs));
      timer.unref?.();
      if (options.signal) {
        onAbort = () => waiter.refuse('aborted');
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  private pump(engine: SlmEngine): void {
    this.reap();
    this.fill(engine);
    if (this.sharedSlots !== undefined) {
      for (const other of ENGINES) {
        if (other !== engine) this.fill(other);
      }
    }
  }

  /** Hands free slots to the waiting, highest priority first and first come first served within a lane. */
  private fill(engine: SlmEngine): void {
    const waiting = this.queue.filter((w) => w.engine === engine).sort((a, b) => RANK[a.lane] - RANK[b.lane] || a.seq - b.seq);
    for (const waiter of waiting) {
      if (this.sharedSlots !== undefined && this.holders.length >= this.sharedSlots) break;
      const held = this.holdersOf(engine).length;
      if (held >= this.slots[engine]) break;
      const reserve = this.effectiveReserve(engine);
      const blocked = waiter.lane === 'background' && reserve > 0 && this.slots[engine] - reserve <= held;
      if (!blocked) waiter.grant();
    }
  }

  /** A holder past `maxHoldMs` never released (a lost promise): cut it off and free its slot. */
  private reap(): void {
    const now = this.clock();
    let freed = false;
    for (const h of [...this.holders]) {
      if (now - h.since <= this.maxHoldMs) continue;
      if (!h.abort.signal.aborted) h.abort.abort(new Error(`${h.lane} lease on the ${h.engine} model expired`));
      this.drop(h);
      freed = true;
    }
    if (freed) for (const engine of ENGINES) this.fill(engine);
  }
}

// ---- process-wide instance ----

const int = (raw: string | undefined, fallback: number, min = 0): number => {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

function normalizedOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    const host = u.hostname === '127.0.0.1' || u.hostname === '::1' ? 'localhost' : u.hostname;
    return `${host}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return undefined;
  }
}

/** True when Primary and Secondary SLM URLs point to the same local inference server (e.g. both on Ollama :11434). */
export function sharesLocalSlmOrigin(env: NodeJS.ProcessEnv = process.env): boolean {
  const primary = normalizedOrigin(env.PRIMARY_SLM_BASE_URL || env.LOCAL_LLM_BASE_URL);
  const secondary = normalizedOrigin(env.SECONDARY_SLM_BASE_URL || 'http://localhost:11434/v1');
  return Boolean(primary && secondary && primary === secondary);
}

/** `SLM_LANES=off` turns the scheduler into a pass-through (every request is granted at once, as before it existed). */
export function slmSchedulerSettings(env: NodeJS.ProcessEnv = process.env): SlmSchedulerOptions {
  const ollamaParallel = int(env.OLLAMA_NUM_PARALLEL, 2, 1);
  const maxLoaded = int(env.OLLAMA_MAX_LOADED_MODELS, 1, 1);
  const primaryModel = (env.PRIMARY_SLM_MODEL || env.LOCAL_LLM_MODEL || '').trim();
  const secondaryModel = (env.SECONDARY_SLM_MODEL || '').trim();
  const distinctDualModels = Boolean(primaryModel && secondaryModel && primaryModel !== secondaryModel && maxLoaded >= 2);
  const defaultSharedSlots = distinctDualModels ? ollamaParallel * Math.min(2, maxLoaded) : ollamaParallel;
  const sharedSlots =
    env.SLM_SHARED_SLOTS !== undefined
      ? int(env.SLM_SHARED_SLOTS, defaultSharedSlots, 1)
      : sharesLocalSlmOrigin(env)
        ? defaultSharedSlots
        : undefined;
  return {
    enabled: !/^(off|false|0|no)$/i.test(env.SLM_LANES ?? ''),
    slots: { primary: int(env.SLM_PRIMARY_SLOTS, 1, 1), secondary: int(env.SLM_SECONDARY_SLOTS, ollamaParallel, 1) },
    ...(sharedSlots !== undefined && { sharedSlots }),
    ...(env.SLM_SECONDARY_RESERVE !== undefined && { reserve: { secondary: int(env.SLM_SECONDARY_RESERVE, 1) } }),
    decisionWaitMs: int(env.SLM_DECISION_WAIT_MS, 1000),
    maxQueued: { agent: int(env.SLM_QUEUE_AGENT, 16, 1), background: int(env.SLM_QUEUE_BACKGROUND, 2, 1) },
    maxWaitMs: { agent: int(env.SLM_AGENT_MAX_WAIT_MS, 10 * 60_000, 1), background: int(env.SLM_BACKGROUND_MAX_WAIT_MS, 60_000, 1) },
    maxHoldMs: int(env.SLM_MAX_HOLD_MS, 20 * 60_000, 1000),
  };
}

let shared: SlmScheduler | undefined;

const withLog = (o: SlmSchedulerOptions): SlmSchedulerOptions => ({ ...o, log: (m) => console.log(`[SlmLanes] ${m}`) });

export function getSlmScheduler(): SlmScheduler {
  return (shared ??= new SlmScheduler(withLog(slmSchedulerSettings())));
}

/** Replaces the process-wide scheduler (tests; also picks up changed settings). */
export function resetSlmScheduler(options?: SlmSchedulerOptions): SlmScheduler {
  shared = new SlmScheduler(options ?? withLog(slmSchedulerSettings()));
  return shared;
}

/** Which engine serves `baseUrl` (and optional `model` when both share an Ollama host). */
export function engineForBaseUrl(baseUrl: string, env: NodeJS.ProcessEnv = process.env, model?: string): SlmEngine {
  const origin = (url: string): string | undefined => {
    try {
      const u = new URL(url);
      const host = u.hostname === '127.0.0.1' || u.hostname === '::1' ? 'localhost' : u.hostname;
      return `${host}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
    } catch {
      return undefined;
    }
  };
  const secondary = origin(env.SECONDARY_SLM_BASE_URL || 'http://localhost:11434/v1');
  const target = origin(baseUrl);
  if (secondary === undefined || target !== secondary) return 'primary';
  if (model) {
    const primaryBase = env.PRIMARY_SLM_BASE_URL || env.LOCAL_LLM_BASE_URL;
    const primaryModel = (env.PRIMARY_SLM_MODEL || env.LOCAL_LLM_MODEL || '').trim().toLowerCase();
    const secondaryModel = (env.SECONDARY_SLM_MODEL || '').trim().toLowerCase();
    if (
      primaryBase &&
      origin(primaryBase) === secondary &&
      primaryModel &&
      primaryModel !== secondaryModel &&
      model.trim().toLowerCase() === primaryModel
    ) {
      return 'primary';
    }
  }
  return 'secondary';
}
