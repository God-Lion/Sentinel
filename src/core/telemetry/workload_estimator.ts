/**
 * Milestone 8 — Calibrated Workload Estimator.
 *
 * Replaces speculative static hardware guesses (wattage/FLOPs/VRAM reservation) with:
 *   - Archetype + input-token/context priors,
 *   - Empirical calibration blended from M10 `BoundedLearningStore` steady-state quantiles,
 *   - Residency-aware `fallbackChain` built from M7 `ReadinessSnapshot`.
 */
import type { BoundedLearningStore } from './bounded_learning.js';
import type { ReadinessSnapshot } from './readiness_registry.js';

export type WorkloadArchetype =
  | 'voice_turn'
  | 'chat_reply'
  | 'intent_classify'
  | 'tool_call'
  | 'agent_step'
  | 'background_digest';

export type ResidencyRequirement = 'warm_required' | 'warm_preferred' | 'any';

export interface WorkloadEstimateInput {
  archetype: WorkloadArchetype;
  promptChars?: number;
  contextTokens?: number;
  requiresTools?: boolean;
  localOnly?: boolean;
  targetBackendId?: string;
}

export interface WorkloadEstimate {
  archetype: WorkloadArchetype;
  estimatedInputTokens: number;
  p50Ms: number;
  p95Ms: number;
  /** Confidence in [0.2, 0.95], rising as steady-state M10 samples accumulate. */
  confidence: number;
  sampleCount: number;
  source: 'prior' | 'blended' | 'calibrated';
  residencyRequirement: ResidencyRequirement;
  fallbackChain: string[];
  notes: string[];
}

interface ArchetypePrior {
  baseP50Ms: number;
  baseP95Ms: number;
  msPer1kTokens: number;
  residency: ResidencyRequirement;
}

const ARCHETYPE_PRIORS: Record<WorkloadArchetype, ArchetypePrior> = {
  voice_turn: { baseP50Ms: 900, baseP95Ms: 2_400, msPer1kTokens: 450, residency: 'warm_required' },
  intent_classify: { baseP50Ms: 350, baseP95Ms: 900, msPer1kTokens: 200, residency: 'warm_preferred' },
  chat_reply: { baseP50Ms: 1_400, baseP95Ms: 4_200, msPer1kTokens: 600, residency: 'warm_preferred' },
  tool_call: { baseP50Ms: 1_200, baseP95Ms: 3_500, msPer1kTokens: 500, residency: 'warm_preferred' },
  agent_step: { baseP50Ms: 3_000, baseP95Ms: 10_000, msPer1kTokens: 900, residency: 'any' },
  background_digest: { baseP50Ms: 4_500, baseP95Ms: 14_000, msPer1kTokens: 1_100, residency: 'any' },
};

const CALIBRATION_FULL_WEIGHT_SAMPLES = 20;

const isLocalKind = (kind: string): boolean =>
  kind === 'ollama' || kind === 'lmstudio' || kind === 'vllm' || kind === 'litellm';

function buildFallbackChain(
  input: WorkloadEstimateInput,
  readiness: ReadinessSnapshot | undefined
): { chain: string[]; notes: string[] } {
  const notes: string[] = [];
  if (!readiness) {
    return {
      chain: input.targetBackendId ? [input.targetBackendId] : [],
      notes: ['readiness_unavailable'],
    };
  }

  const warmLocal: string[] = [];
  const coldLocal: string[] = [];
  const frontier: string[] = [];

  for (const b of readiness.backends) {
    if (!b.ready) continue;
    if (isLocalKind(b.kind)) {
      if (b.warmup === 'warm') warmLocal.push(b.id);
      else coldLocal.push(b.id);
    } else if (b.kind === 'frontier' && !input.localOnly) {
      frontier.push(b.id);
    }
  }

  const ordered: string[] = [];
  const pushUnique = (id: string) => {
    if (!ordered.includes(id)) ordered.push(id);
  };

  if (input.targetBackendId) {
    const target = readiness.backends.find((b) => b.id === input.targetBackendId);
    if (target?.ready) pushUnique(target.id);
    else if (target) notes.push(`target_not_ready:${target.id}`);
  }

  for (const id of warmLocal) pushUnique(id);
  if (input.archetype === 'voice_turn' && frontier.length > 0 && coldLocal.length > 0) {
    // Voice latency prefers avoiding a cold local model swap when frontier is permitted.
    for (const id of frontier) pushUnique(id);
    for (const id of coldLocal) pushUnique(id);
    notes.push('voice_prefers_frontier_over_cold_swap');
  } else {
    for (const id of coldLocal) pushUnique(id);
    for (const id of frontier) pushUnique(id);
  }

  if (input.localOnly) notes.push('frontier_excluded_local_only');
  return { chain: ordered, notes };
}

/**
 * Produces a calibrated workload estimate from archetype/token priors, M10 steady-state stats,
 * and M7 readiness residency state.
 */
export function estimateWorkload(
  input: WorkloadEstimateInput,
  deps: { learning?: BoundedLearningStore; readiness?: ReadinessSnapshot } = {}
): WorkloadEstimate {
  const prior = ARCHETYPE_PRIORS[input.archetype];
  const estimatedInputTokens =
    input.contextTokens !== undefined && Number.isFinite(input.contextTokens) && input.contextTokens >= 0
      ? Math.round(input.contextTokens)
      : Math.max(0, Math.round((input.promptChars ?? 0) / 4));

  const tokenAdder = Math.round((estimatedInputTokens / 1_000) * prior.msPer1kTokens);
  const toolAdder = input.requiresTools ? 350 : 0;
  const priorP50 = prior.baseP50Ms + tokenAdder + toolAdder;
  const priorP95 = prior.baseP95Ms + Math.round(tokenAdder * 1.4) + Math.round(toolAdder * 1.5);

  const key = input.targetBackendId ? `${input.archetype}:${input.targetBackendId}` : input.archetype;
  const stats = deps.learning?.getStats(key) ?? deps.learning?.getStats(input.archetype);

  let p50Ms = priorP50;
  let p95Ms = priorP95;
  let sampleCount = 0;
  let source: WorkloadEstimate['source'] = 'prior';
  let confidence = 0.35;
  const notes: string[] = [];

  if (stats && stats.steadyCount > 0) {
    sampleCount = stats.steadyCount;
    const weight = Math.min(1, sampleCount / CALIBRATION_FULL_WEIGHT_SAMPLES);
    p50Ms = Math.round(weight * stats.p50Ms + (1 - weight) * priorP50);
    p95Ms = Math.round(Math.max(p50Ms, weight * stats.p95Ms + (1 - weight) * priorP95));
    source = sampleCount >= CALIBRATION_FULL_WEIGHT_SAMPLES ? 'calibrated' : 'blended';
    confidence = Math.round((0.35 + 0.58 * weight) * 100) / 100;
    if (stats.quarantinedCount > 0) {
      notes.push(`quarantined_outliers=${stats.quarantinedCount}`);
    }
  }

  const fallback = buildFallbackChain(input, deps.readiness);
  notes.push(...fallback.notes);

  return {
    archetype: input.archetype,
    estimatedInputTokens,
    p50Ms,
    p95Ms,
    confidence,
    sampleCount,
    source,
    residencyRequirement: prior.residency,
    fallbackChain: fallback.chain,
    notes,
  };
}
