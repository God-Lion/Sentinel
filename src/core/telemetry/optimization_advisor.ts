/**
 * Milestone 3 — Hardware-Specific Optimization Advisor (read-only, approval-gated).
 *
 * Converts `HardwarePerformanceProfile` evidence into structured, testable optimization
 * recommendations. NEVER applies changes automatically: every recommendation has
 * `autoApply: false` and `requiresApproval: true` enforced at the type level.
 */
import type { HardwarePerformanceProfile } from './performance_model.js';

export type OptimizationCategory = 'concurrency' | 'scheduling' | 'caching' | 'vram' | 'telemetry';

export interface OptimizationRecommendation {
  id: string;
  title: string;
  category: OptimizationCategory;
  evidence: string;
  recommendedExperiment: string;
  expectedEffect: string;
  risk: 'low' | 'medium' | 'high';
  confidence: number;
  baselineAvailable: boolean;
  /** Optimization Advisor never applies changes on its own. */
  autoApply: false;
  /** Owner approval (via existing governance/improvement workflow) is always mandatory. */
  requiresApproval: true;
}

export interface OptimizationAdvice {
  sampleCount: number;
  baselineAvailable: boolean;
  recommendations: OptimizationRecommendation[];
  summary: string;
}

const clampConf = (n: number): number => Math.round(Math.min(0.95, Math.max(0.15, n)) * 100) / 100;

/**
 * Generates deterministic, evidence-backed optimization recommendations from an aggregated
 * `HardwarePerformanceProfile`. Always reports missing telemetry rather than inventing advice.
 */
export function generateOptimizationRecommendations(
  profile: HardwarePerformanceProfile
): OptimizationAdvice {
  const recommendations: OptimizationRecommendation[] = [];
  const baselineAvailable = profile.sampleCount >= 5;
  const sampleBoost = profile.sampleCount >= 20 ? 0.1 : profile.sampleCount >= 10 ? 0.05 : 0;

  // 1. Voice ↔ LLM overlap contention
  const { overlap } = profile;
  if (
    overlap.overlappedTraces >= 2 &&
    overlap.nonOverlappedTraces >= 2 &&
    overlap.p95DeltaPct !== undefined &&
    overlap.p95DeltaPct >= 15
  ) {
    recommendations.push({
      id: 'voice_llm_overlap_serialization',
      title: 'Serialize STT completion before LLM dispatch',
      category: 'concurrency',
      evidence: `Overlapped voice+LLM traces (n=${overlap.overlappedTraces}) show p95=${Math.round(overlap.overlappedP95Ms)}ms vs non-overlapped (n=${overlap.nonOverlappedTraces}) p95=${Math.round(overlap.nonOverlappedP95Ms)}ms (+${overlap.p95DeltaPct}%).`,
      recommendedExperiment:
        'Temporarily prioritize STT (Nemotron) until transcription completes, then release GPU slot to the primary LLM (Gemma) and compare p95 voice-to-response latency against baseline.',
      expectedEffect: 'Lower p95 voice-to-response latency and reduced GPU contention.',
      risk: 'low',
      confidence: clampConf(0.75 + sampleBoost + (overlap.p95DeltaPct >= 30 ? 0.08 : 0)),
      baselineAvailable,
      autoApply: false,
      requiresApproval: true,
    });
  }

  // 2. Scheduler / lane serialization stall
  const stallCount = profile.diagnosticCounts.scheduler_stall ?? 0;
  if (stallCount >= 2 || (stallCount >= 1 && profile.contentionRatePct >= 25)) {
    recommendations.push({
      id: 'scheduler_lane_contention',
      title: 'Reduce SLM lane queue serialization stalls',
      category: 'scheduling',
      evidence: `${stallCount} of ${profile.sampleCount} traces (${profile.contentionRatePct}% contention rate) diagnosed as scheduler_stall.`,
      recommendedExperiment:
        'Benchmark splitting background/decision traffic onto the secondary lane or tuning SLM lane concurrency/priority thresholds against the current baseline.',
      expectedEffect: 'Lower lane.wait queue latency before inference begins.',
      risk: 'low',
      confidence: clampConf(0.72 + sampleBoost),
      baselineAvailable,
      autoApply: false,
      requiresApproval: true,
    });
  }

  // 3. Prefix/KV cache miss spikes
  const cacheMissCount = profile.diagnosticCounts.prefix_cache_miss ?? 0;
  if (cacheMissCount >= 2) {
    recommendations.push({
      id: 'prefix_cache_stabilization',
      title: 'Stabilize prompt prefix layout to improve KV cache hit rate',
      category: 'caching',
      evidence: `${cacheMissCount} of ${profile.sampleCount} traces diagnosed as prefix_cache_miss (TTFT spikes with changed prompt fingerprints).`,
      recommendedExperiment:
        'Move volatile timestamps/recent activity after the stable system snapshot header and measure TTFT p95 delta via shadow replay.',
      expectedEffect: 'Lower TTFT spikes and fewer redundant prompt re-evaluations.',
      risk: 'low',
      confidence: clampConf(0.78 + sampleBoost),
      baselineAvailable,
      autoApply: false,
      requiresApproval: true,
    });
  }

  // 4. VRAM pressure / partial CPU offload / model reload thrash
  const thrashCount = profile.diagnosticCounts.model_reload_or_vram_thrash ?? 0;
  const vramHot = Boolean(profile.vramNow?.partialOffload || profile.vramNow?.pressure === 'high');
  if (vramHot || thrashCount >= 2) {
    const reasons: string[] = [];
    if (profile.vramNow?.partialOffload) reasons.push('partial CPU offload active');
    if (profile.vramNow?.pressure === 'high') {
      reasons.push(`VRAM pressure=high (${profile.vramNow.totalVramMb}MB${profile.vramNow.budgetMb ? `/${profile.vramNow.budgetMb}MB` : ''})`);
    }
    if (thrashCount >= 2) reasons.push(`${thrashCount} model_reload_or_vram_thrash trace(s)`);
    recommendations.push({
      id: 'vram_headroom_offload',
      title: 'Reclaim VRAM headroom to avoid model reload or CPU offload',
      category: 'vram',
      evidence: reasons.join('; '),
      recommendedExperiment:
        'Test a tighter keep-alive/resident model policy (keeping only the active primary or voice model resident) or reduced context/KV cache footprint, benchmarked against current TTFT and VRAM peak.',
      expectedEffect: 'Eliminate model reload stalls and CPU offload latency spikes.',
      risk: 'medium',
      confidence: clampConf(0.76 + sampleBoost),
      baselineAvailable,
      autoApply: false,
      requiresApproval: true,
    });
  }

  // 5. Missing telemetry / small sample advisory
  if (profile.missingSignals.length > 0 && recommendations.length === 0) {
    recommendations.push({
      id: 'insufficient_telemetry',
      title: 'Collect missing telemetry before tuning hardware policies',
      category: 'telemetry',
      evidence: `Sample size n=${profile.sampleCount}; missing signals: ${profile.missingSignals.join(', ')}.`,
      recommendedExperiment:
        'Enable/verify VRAM sampling, record ttftMs on LLM spans, and collect at least 5–10 representative traces before running optimization experiments.',
      expectedEffect: 'Higher diagnostic confidence and reliable before/after baselines.',
      risk: 'low',
      confidence: 0.9,
      baselineAvailable: false,
      autoApply: false,
      requiresApproval: true,
    });
  }

  recommendations.sort((a, b) => b.confidence - a.confidence);

  const summary =
    recommendations.length === 0
      ? `No actionable bottlenecks detected across ${profile.sampleCount} trace(s) (contention=${profile.contentionRatePct}%).`
      : `${recommendations.length} recommendation(s) from ${profile.sampleCount} trace(s) — top: "${recommendations[0]!.title}" (conf=${recommendations[0]!.confidence}, autoApply=false, requiresApproval=true).`;

  return {
    sampleCount: profile.sampleCount,
    baselineAvailable,
    recommendations,
    summary,
  };
}
