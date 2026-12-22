/**
 * Milestone 9 — Capacity Admission Control & Lane Scheduler (with Hysteresis & Downgrade Ladders).
 *
 * Strictly SEPARATE from `src/core/channels/ingress_admission.ts` (security/trust admission):
 * this module never inspects or mutates `trustTier`, `profileSensitivity`, or sanitization verdicts.
 *
 * Features:
 *   1. Discrete headroom bands (`GREEN`, `TIGHT`, `PRESSURED`, `CRITICAL`) with configurable
 *      dwell time so transient spikes do not cause `parallel <-> deferred` oscillation.
 *   2. Priority protection (`voice` > `interactive` > `autopilot` > `idle_work`).
 *   3. Deterministic downgrade ladder:
 *      `immediate` -> `compact_context` -> `reroute_warm_slm` -> `frontier_fallback` -> `queued` -> `deferred`.
 *   4. Shadow-mode safe by default (`enforceLanes` empty unless explicitly opted in per lane).
 */
import type { ReadinessSnapshot } from './readiness_registry.js';
import type { ResourceSnapshot } from './resource_snapshot.js';

export type HeadroomBand = 'GREEN' | 'TIGHT' | 'PRESSURED' | 'CRITICAL';

export type AdmissionLane = 'voice' | 'interactive' | 'autopilot' | 'idle_work';

export type ExecutionStrategy =
  | 'immediate'
  | 'compact_context'
  | 'reroute_warm_slm'
  | 'frontier_fallback'
  | 'queued'
  | 'deferred';

export const ADMISSION_LANE_PRIORITY: Record<AdmissionLane, number> = {
  voice: 0,
  interactive: 1,
  autopilot: 2,
  idle_work: 3,
};

const BAND_SEVERITY: Record<HeadroomBand, number> = {
  GREEN: 0,
  TIGHT: 1,
  PRESSURED: 2,
  CRITICAL: 3,
};

export interface AdmissionRequest {
  lane: AdmissionLane;
  /** Target backend ID in `ReadinessRegistry` (e.g. `slm:primary`, `slm:secondary`). */
  targetBackendId?: string;
  /** Disallow cloud spillover (e.g. caller marked workload sensitive). */
  localOnly?: boolean;
  /** Base snapshot/context budget in characters for `compact_context` clamping. */
  baseContextChars?: number;
  now?: number;
}

export interface AdmissionDecision {
  lane: AdmissionLane;
  band: HeadroomBand;
  rawBand: HeadroomBand;
  strategy: ExecutionStrategy;
  /** Whether enforcement is active for this lane (false = shadow/recommend only). */
  enforced: boolean;
  admitted: boolean;
  /** Recommended backend ID when rerouting or falling back. */
  recommendedBackendId?: string;
  /** Recommended clamped context budget when strategy is `compact_context`. */
  contextBudgetChars?: number;
  reasons: string[];
  decidedAt: number;
}

export interface AdmissionControllerOptions {
  /** Minimum ms a new band must persist before transitioning (prevents flapping). Default 5s. */
  dwellMs?: number;
  /** Cooldown ms required before relaxing downward to a healthier band. Default 15s. */
  relaxCooldownMs?: number;
  /** Lanes where admission decisions are enforced (others remain shadow/advisory). */
  enforceLanes?: readonly AdmissionLane[];
  now?: () => number;
}

/** Maps a `ResourceSnapshot` (and optional `ReadinessSnapshot`) into a raw headroom band. */
export function evaluateRawHeadroomBand(
  resources: ResourceSnapshot,
  readiness?: ReadinessSnapshot
): { band: HeadroomBand; reasons: string[] } {
  const reasons: string[] = [];
  let worst = 0;
  const raise = (band: HeadroomBand, reason: string) => {
    reasons.push(reason);
    if (BAND_SEVERITY[band] > worst) worst = BAND_SEVERITY[band];
  };

  if (resources.runtime.vramPressure === 'high' || resources.runtime.partialOffload) {
    raise(
      'CRITICAL',
      resources.runtime.partialOffload
        ? 'local_model_partial_cpu_offload'
        : `vram_pressure_${resources.runtime.vramPressure}`
    );
  } else if (resources.runtime.vramPressure === 'elevated') {
    raise('PRESSURED', 'vram_pressure_elevated');
  }

  if (resources.host.memoryUsedRatio >= 0.92) {
    raise('CRITICAL', `host_ram_used_${Math.round(resources.host.memoryUsedRatio * 100)}pct`);
  } else if (resources.host.memoryUsedRatio >= 0.82) {
    raise('PRESSURED', `host_ram_used_${Math.round(resources.host.memoryUsedRatio * 100)}pct`);
  } else if (resources.host.memoryUsedRatio >= 0.72) {
    raise('TIGHT', `host_ram_used_${Math.round(resources.host.memoryUsedRatio * 100)}pct`);
  }

  if (resources.host.cpuLoadRatio >= 0.95) {
    raise('PRESSURED', `cpu_load_ratio_${resources.host.cpuLoadRatio}`);
  } else if (resources.host.cpuLoadRatio >= resources.host.cpuLoadThreshold) {
    raise('TIGHT', `cpu_load_above_threshold_${resources.host.cpuLoadRatio}`);
  }

  const gpuDevice = resources.gpu.devices[0];
  if (resources.gpu.available && gpuDevice) {
    if (gpuDevice.memoryUsedRatio >= 0.92) raise('CRITICAL', `gpu_vram_used_${Math.round(gpuDevice.memoryUsedRatio * 100)}pct`);
    else if (gpuDevice.memoryUsedRatio >= 0.82) raise('PRESSURED', `gpu_vram_used_${Math.round(gpuDevice.memoryUsedRatio * 100)}pct`);
    else if (gpuDevice.memoryUsedRatio >= 0.7) raise('TIGHT', `gpu_vram_used_${Math.round(gpuDevice.memoryUsedRatio * 100)}pct`);
  }

  if (resources.runtime.activeVoiceSessions > 0) {
    raise('TIGHT', 'live_voice_session_pinned');
  }

  if (readiness && readiness.summary.openCircuits > 0) {
    raise('PRESSURED', `open_circuits_${readiness.summary.openCircuits}`);
  }

  const ordered: HeadroomBand[] = ['GREEN', 'TIGHT', 'PRESSURED', 'CRITICAL'];
  return { band: ordered[worst]!, reasons };
}

function findWarmLocalAlternative(readiness: ReadinessSnapshot | undefined, excludeId?: string): string | undefined {
  if (!readiness) return undefined;
  return readiness.backends.find(
    (b) =>
      b.id !== excludeId &&
      (b.kind === 'ollama' || b.kind === 'lmstudio' || b.kind === 'vllm' || b.kind === 'litellm') &&
      b.ready &&
      b.warmup === 'warm'
  )?.id;
}

function findReadyFrontier(readiness: ReadinessSnapshot | undefined): string | undefined {
  if (!readiness) return undefined;
  return readiness.backends.find((b) => b.kind === 'frontier' && b.ready)?.id;
}

function clampBudget(baseChars: number | undefined, factor: number, lane: AdmissionLane): number | undefined {
  if (baseChars === undefined || !Number.isFinite(baseChars) || baseChars <= 0) return undefined;
  const floor = lane === 'voice' ? 800 : 1_000;
  return Math.max(floor, Math.min(baseChars, Math.floor(baseChars * factor)));
}

export class AdmissionController {
  private readonly dwellMs: number;
  private readonly relaxCooldownMs: number;
  private readonly enforceLanes: Set<AdmissionLane>;
  private readonly clock: () => number;

  private currentBand: HeadroomBand = 'GREEN';
  private lastTransitionAt = 0;
  private pendingBand: HeadroomBand | undefined;
  private pendingSince = 0;

  constructor(opts: AdmissionControllerOptions = {}) {
    this.dwellMs = Math.max(0, opts.dwellMs ?? 5_000);
    this.relaxCooldownMs = Math.max(0, opts.relaxCooldownMs ?? 15_000);
    this.enforceLanes = new Set(opts.enforceLanes ?? []);
    this.clock = opts.now ?? (() => Date.now());
  }

  /** Applies hysteresis + dwell/cooldown so transient spikes do not flap the active headroom band. */
  updateBand(rawBand: HeadroomBand, now = this.clock()): HeadroomBand {
    if (this.lastTransitionAt === 0) {
      this.currentBand = rawBand;
      this.lastTransitionAt = now;
      this.pendingBand = undefined;
      return this.currentBand;
    }

    if (rawBand === this.currentBand) {
      this.pendingBand = undefined;
      return this.currentBand;
    }

    const escalating = BAND_SEVERITY[rawBand] > BAND_SEVERITY[this.currentBand];
    const requiredWait = escalating ? this.dwellMs : this.relaxCooldownMs;

    if (this.pendingBand !== rawBand) {
      this.pendingBand = rawBand;
      this.pendingSince = now;
    }

    if (now - this.pendingSince >= requiredWait) {
      this.currentBand = rawBand;
      this.lastTransitionAt = now;
      this.pendingBand = undefined;
    }
    return this.currentBand;
  }

  getBandState(): { band: HeadroomBand; lastTransitionAt: number; pendingBand?: HeadroomBand; enforcedLanes: AdmissionLane[] } {
    return {
      band: this.currentBand,
      lastTransitionAt: this.lastTransitionAt,
      ...(this.pendingBand !== undefined && { pendingBand: this.pendingBand }),
      enforcedLanes: [...this.enforceLanes],
    };
  }

  /**
   * Evaluates capacity admission for a request using the current headroom band and downgrade ladder.
   * Never mutates security/trust verdicts.
   */
  decide(
    req: AdmissionRequest,
    resources: ResourceSnapshot,
    readiness?: ReadinessSnapshot
  ): AdmissionDecision {
    const now = req.now ?? this.clock();
    const { band: rawBand, reasons } = evaluateRawHeadroomBand(resources, readiness);
    const band = this.updateBand(rawBand, now);
    const enforced = this.enforceLanes.has(req.lane);

    const warmAlt = findWarmLocalAlternative(readiness, req.targetBackendId);
    const frontierAlt = req.localOnly ? undefined : findReadyFrontier(readiness);
    const targetStatus = req.targetBackendId
      ? readiness?.backends.find((b) => b.id === req.targetBackendId)
      : undefined;
    const targetUnavailable = Boolean(targetStatus && !targetStatus.ready);

    const make = (
      strategy: ExecutionStrategy,
      extra: Partial<Pick<AdmissionDecision, 'recommendedBackendId' | 'contextBudgetChars'>> = {},
      note?: string
    ): AdmissionDecision => ({
      lane: req.lane,
      band,
      rawBand,
      strategy,
      enforced,
      admitted: !enforced || (strategy !== 'deferred' && strategy !== 'queued'),
      ...(note ? { reasons: [...reasons, note] } : { reasons }),
      ...extra,
      decidedAt: now,
    });

    // 1. Target explicitly not ready: prefer warm local alternative, then frontier, then queue/defer.
    if (targetUnavailable) {
      if (warmAlt) return make('reroute_warm_slm', { recommendedBackendId: warmAlt }, `target_not_ready:${req.targetBackendId}`);
      if (frontierAlt && req.lane !== 'idle_work') {
        return make('frontier_fallback', { recommendedBackendId: frontierAlt }, `target_not_ready_spill:${req.targetBackendId}`);
      }
      return make(req.lane === 'idle_work' ? 'deferred' : 'queued', {}, `target_not_ready_no_alt:${req.targetBackendId}`);
    }

    // 2. Band-based deterministic downgrade ladder.
    if (band === 'GREEN') {
      return make('immediate');
    }

    if (band === 'TIGHT') {
      if (req.lane === 'idle_work') {
        return make('deferred', {}, 'idle_work_deferred_on_tight_headroom');
      }
      if (req.lane === 'voice') {
        return make('immediate', {}, 'voice_priority_protected');
      }
      const budget = clampBudget(req.baseContextChars, 0.75, req.lane);
      return make('compact_context', budget !== undefined ? { contextBudgetChars: budget } : {}, 'tight_headroom_compact');
    }

    if (band === 'PRESSURED') {
      if (req.lane === 'idle_work') return make('deferred', {}, 'idle_work_deferred_on_pressure');
      if (req.lane === 'autopilot') return make('queued', {}, 'autopilot_queued_on_pressure');
      if (warmAlt) return make('reroute_warm_slm', { recommendedBackendId: warmAlt }, 'pressured_reroute_warm');
      const budget = clampBudget(req.baseContextChars, 0.55, req.lane);
      return make('compact_context', budget !== undefined ? { contextBudgetChars: budget } : {}, 'pressured_compact');
    }

    // CRITICAL
    if (req.lane === 'idle_work' || req.lane === 'autopilot') {
      return make('deferred', {}, `${req.lane}_deferred_on_critical`);
    }
    if (frontierAlt) {
      return make('frontier_fallback', { recommendedBackendId: frontierAlt }, 'critical_headroom_frontier_fallback');
    }
    if (warmAlt) {
      return make('reroute_warm_slm', { recommendedBackendId: warmAlt }, 'critical_headroom_warm_reroute');
    }
    if (req.lane === 'voice') {
      const budget = clampBudget(req.baseContextChars, 0.45, req.lane);
      return make('compact_context', budget !== undefined ? { contextBudgetChars: budget } : {}, 'critical_voice_clamped_last_resort');
    }
    return make('queued', {}, 'critical_interactive_queued_no_fallback');
  }
}

let sharedController: AdmissionController | null = null;

export function getAdmissionController(): AdmissionController {
  return (sharedController ??= new AdmissionController());
}

export function resetAdmissionControllerForTesting(opts?: AdmissionControllerOptions): AdmissionController {
  sharedController = new AdmissionController(opts);
  return sharedController;
}
