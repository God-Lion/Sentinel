/**
 * Milestone 4 — Adaptive Orchestration (evidence-driven, auditable, governance-safe).
 *
 * Selects an execution engine (`primary` | `secondary` | `frontier`), SLM lane
 * (`decision` | `agent` | `background`), and concurrency policy (`serializeVoiceBeforeLlm`,
 * `multiAgentRecommended`) based on task complexity, measured VRAM pressure, SLM lane load,
 * and historical `HardwarePerformanceProfile` stats.
 *
 * Every decision includes explicit `reasons[]` and can be persisted to both `RunTraceCollector`
 * and `A2AAuditLog`. Existing governance restrictions (`sensitive`, `requiresHumanGate`) are
 * strictly preserved and never weakened.
 */
import type { AuditSink } from '../a2a/audit.js';
import type { SlmEngine, SlmLane, SlmModelTelemetry } from '../models/slm_lanes.js';
import type { VramSnapshot } from '../models/vram_policy.js';
import type { HardwarePerformanceProfile } from './performance_model.js';
import { runTraceCollector, type RunTraceCollector } from './trace_store.js';

export type TaskComplexity = 'simple' | 'moderate' | 'complex';
export type AdaptiveEngine = SlmEngine | 'frontier';

export interface AdaptiveRouteInput {
  taskComplexity: TaskComplexity;
  requiresVoice?: boolean;
  sensitive?: boolean;
  requiresHumanGate?: boolean;
  frontierAvailable?: boolean;
  vram?: VramSnapshot;
  slmLanes?: SlmModelTelemetry[];
  profile?: HardwarePerformanceProfile;
  now?: number;
}

export interface AdaptiveRouteDecision {
  selectedEngine: AdaptiveEngine;
  selectedLane: SlmLane;
  serializeVoiceBeforeLlm: boolean;
  multiAgentRecommended: boolean;
  degraded: boolean;
  reasons: string[];
  /** Adaptive orchestration never bypasses or relaxes governance gates. */
  governanceRespected: true;
  decidedAt: number;
}

const isEngineBusyOrUnhealthy = (lane: SlmModelTelemetry | undefined): boolean => {
  if (!lane) return false;
  if (lane.state === 'stopped' || lane.state === 'degraded') return true;
  if (lane.reachable === false) return true;
  return lane.queueDepth >= 2 || (lane.slots > 0 && lane.inflight >= lane.slots);
};

/**
 * Computes an adaptive, evidence-backed routing decision with explicit reasons for every choice.
 */
export function chooseExecutionRoute(input: AdaptiveRouteInput): AdaptiveRouteDecision {
  const reasons: string[] = [];
  const laneById = new Map<SlmEngine, SlmModelTelemetry>();
  for (const lane of input.slmLanes ?? []) laneById.set(lane.id, lane);

  const primary = laneById.get('primary');
  const secondary = laneById.get('secondary');
  const vramHot = Boolean(input.vram && (input.vram.pressure === 'high' || input.vram.partialOffload));
  const vramElevated = input.vram?.pressure === 'elevated';
  const overlapPenaltyHigh =
    input.profile?.overlap.overlappedTraces !== undefined &&
    input.profile.overlap.overlappedTraces >= 2 &&
    (input.profile.overlap.p95DeltaPct ?? 0) >= 15;

  let selectedEngine: AdaptiveEngine = 'primary';
  let selectedLane: SlmLane = 'agent';
  let multiAgentRecommended = false;
  let degraded = false;

  // 1. Task complexity baseline
  if (input.taskComplexity === 'simple') {
    selectedLane = 'decision';
    multiAgentRecommended = false;
    reasons.push('Simple task: use fast decision lane and single-agent path to avoid unnecessary multi-agent/VRAM cost.');
    if (secondary && !isEngineBusyOrUnhealthy(secondary)) {
      selectedEngine = 'secondary';
      reasons.push(`Secondary engine (${secondary.model}) is healthy/available; routed simple task off primary.`);
    }
  } else if (input.taskComplexity === 'moderate') {
    selectedLane = 'agent';
    multiAgentRecommended = false;
    reasons.push('Moderate task: use agent lane on primary engine without full multi-agent fan-out.');
  } else {
    selectedLane = 'agent';
    multiAgentRecommended = true;
    reasons.push('Complex task: multi-agent workflow justified for accuracy and verification.');
    if (input.frontierAvailable && (vramHot || isEngineBusyOrUnhealthy(primary))) {
      selectedEngine = 'frontier';
      reasons.push('Complex task + local GPU pressure/contention: escalate to available frontier engine.');
    }
  }

  // 2. Live VRAM & lane load adaptation
  if (selectedEngine === 'primary' && (vramHot || isEngineBusyOrUnhealthy(primary))) {
    const trigger = vramHot
      ? `VRAM pressure=${input.vram?.pressure}${input.vram?.partialOffload ? ' (partial CPU offload)' : ''}`
      : `primary lane busy/unhealthy (state=${primary?.state}, inflight=${primary?.inflight}/${primary?.slots}, queue=${primary?.queueDepth})`;

    if (secondary && !isEngineBusyOrUnhealthy(secondary)) {
      selectedEngine = 'secondary';
      degraded = input.taskComplexity === 'complex';
      reasons.push(`${trigger}: shifted work to secondary engine (${secondary.model}).`);
    } else if (input.frontierAvailable) {
      selectedEngine = 'frontier';
      reasons.push(`${trigger} and secondary unavailable: spilled over to frontier engine.`);
    } else {
      reasons.push(`${trigger}; no healthier fallback engine available, keeping primary with risk of queueing.`);
    }
  } else if (vramElevated && input.taskComplexity === 'simple' && selectedEngine === 'primary') {
    selectedLane = 'background';
    reasons.push('VRAM pressure elevated: demoted simple task to background lane to protect interactive latency.');
  }

  // 3. Historical performance feedback (voice ↔ LLM overlap)
  const serializeVoiceBeforeLlm = Boolean(input.requiresVoice && (vramHot || overlapPenaltyHigh));
  if (serializeVoiceBeforeLlm) {
    reasons.push(
      overlapPenaltyHigh
        ? `Voice task serialized before LLM: historical overlapped p95 delta is +${input.profile?.overlap.p95DeltaPct}%.`
        : 'Voice task serialized before LLM due to live VRAM pressure/offload.'
    );
  }

  // 4. Governance preservation (never bypassed)
  if (input.sensitive || input.requiresHumanGate) {
    multiAgentRecommended = input.taskComplexity === 'complex' || Boolean(input.sensitive);
    reasons.push('Governance restriction active (sensitive/human gate): existing approval checks remain mandatory.');
  }

  return {
    selectedEngine,
    selectedLane,
    serializeVoiceBeforeLlm,
    multiAgentRecommended,
    degraded,
    reasons,
    governanceRespected: true,
    decidedAt: input.now ?? Date.now(),
  };
}

/**
 * Records an `AdaptiveRouteDecision` into the active `RunTraceCollector` (as a `routing` span)
 * and optionally into the append-only `A2AAuditLog` (as a `routing_decision` event).
 */
export function recordAdaptiveRouteDecision(
  traceId: string | undefined,
  decision: AdaptiveRouteDecision,
  opts: {
    actor?: string;
    target?: string;
    shadow?: boolean;
    taskComplexity?: TaskComplexity;
    requiresVoice?: boolean;
    actualEngine?: AdaptiveEngine;
    actualLane?: SlmLane;
    collector?: Pick<RunTraceCollector, 'recordSpan'>;
    audit?: AuditSink;
  } = {}
): void {
  const collector = opts.collector ?? runTraceCollector;
  const reasonSummary = decision.reasons.join(' | ').slice(0, 480);
  const disagreed = Boolean(
    (opts.actualEngine !== undefined && opts.actualEngine !== decision.selectedEngine) ||
      (opts.actualLane !== undefined && opts.actualLane !== decision.selectedLane)
  );

  if (traceId) {
    collector.recordSpan(traceId, {
      name: opts.shadow ? 'AdaptiveOrchestrator:shadow' : 'AdaptiveOrchestrator',
      kind: 'routing',
      startMs: decision.decidedAt,
      endMs: decision.decidedAt,
      durationMs: 0,
      status: 'completed',
      attributes: {
        selectedEngine: decision.selectedEngine,
        selectedLane: decision.selectedLane,
        shadowEngine: decision.selectedEngine,
        shadowLane: decision.selectedLane,
        ...(opts.shadow ? { shadow: true } : {}),
        ...(opts.taskComplexity ? { taskComplexity: opts.taskComplexity } : {}),
        ...(opts.requiresVoice !== undefined ? { requiresVoice: opts.requiresVoice } : {}),
        ...(opts.actualEngine ? { actualEngine: opts.actualEngine } : {}),
        ...(opts.actualLane ? { actualLane: opts.actualLane } : {}),
        ...(opts.actualEngine || opts.actualLane ? { disagreed } : {}),
        serializeVoiceBeforeLlm: decision.serializeVoiceBeforeLlm,
        multiAgentRecommended: decision.multiAgentRecommended,
        degraded: decision.degraded,
        governanceRespected: decision.governanceRespected,
        reason: reasonSummary.slice(0, 240),
      },
    });
  }

  if (opts.audit && traceId) {
    opts.audit.record({
      trace_id: traceId,
      kind: 'routing_decision',
      actor: opts.actor ?? 'assistant',
      target: opts.target ?? decision.selectedEngine,
      reason: reasonSummary,
      detail: {
        selectedEngine: decision.selectedEngine,
        selectedLane: decision.selectedLane,
        ...(opts.shadow ? { shadow: true } : {}),
        ...(opts.taskComplexity ? { taskComplexity: opts.taskComplexity } : {}),
        ...(opts.requiresVoice !== undefined ? { requiresVoice: opts.requiresVoice } : {}),
        ...(opts.actualEngine ? { actualEngine: opts.actualEngine } : {}),
        ...(opts.actualLane ? { actualLane: opts.actualLane } : {}),
        ...(opts.actualEngine || opts.actualLane ? { disagreed } : {}),
        serializeVoiceBeforeLlm: decision.serializeVoiceBeforeLlm,
        multiAgentRecommended: decision.multiAgentRecommended,
        degraded: decision.degraded,
        governanceRespected: decision.governanceRespected,
      },
    });
  }
}
