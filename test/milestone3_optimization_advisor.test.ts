import { describe, expect, it } from 'vitest';
import { generateOptimizationRecommendations } from '../src/core/telemetry/optimization_advisor.js';
import type { HardwarePerformanceProfile } from '../src/core/telemetry/performance_model.js';
import { runTraceCollector } from '../src/core/telemetry/trace_store.js';
import { buildSystemSnapshot } from '../src/core/channels/system_snapshot.js';

function baseProfile(overrides: Partial<HardwarePerformanceProfile> = {}): HardwarePerformanceProfile {
  return {
    sampleCount: 10,
    totalDuration: { count: 10, p50Ms: 2_000, p95Ms: 4_500, maxMs: 6_000 },
    ttft: { count: 10, p50Ms: 600, p95Ms: 1_500, maxMs: 2_100 },
    byBucket: {},
    byComponent: {},
    contentionCount: 0,
    contentionRatePct: 0,
    diagnosticCounts: { ok: 10 },
    overlap: {
      overlappedTraces: 0,
      nonOverlappedTraces: 10,
      overlappedP50Ms: 0,
      overlappedP95Ms: 0,
      nonOverlappedP50Ms: 2_000,
      nonOverlappedP95Ms: 4_500,
    },
    missingSignals: [],
    ...overrides,
  };
}

describe('Milestone 3: hardware-specific optimization advisor', () => {
  it('recommends voice-LLM serialization when overlap spikes p95 and enforces approval gating', () => {
    const advice = generateOptimizationRecommendations(
      baseProfile({
        overlap: {
          overlappedTraces: 4,
          nonOverlappedTraces: 6,
          overlappedP50Ms: 3_600,
          overlappedP95Ms: 6_200,
          nonOverlappedP50Ms: 1_900,
          nonOverlappedP95Ms: 4_000,
          p95DeltaPct: 55,
        },
        contentionCount: 3,
        contentionRatePct: 30,
        diagnosticCounts: { scheduler_stall: 3, ok: 7 },
      })
    );

    expect(advice.baselineAvailable).toBe(true);
    const rec = advice.recommendations.find((r) => r.id === 'voice_llm_overlap_serialization');
    expect(rec).toBeDefined();
    expect(rec!.autoApply).toBe(false);
    expect(rec!.requiresApproval).toBe(true);
    expect(rec!.evidence).toContain('+55%');
    expect(advice.recommendations.some((r) => r.id === 'scheduler_lane_contention')).toBe(true);
    expect(advice.recommendations.every((r) => r.autoApply === false && r.requiresApproval === true)).toBe(true);
  });

  it('flags prefix cache misses and VRAM pressure / partial offload', () => {
    const advice = generateOptimizationRecommendations(
      baseProfile({
        diagnosticCounts: { prefix_cache_miss: 2, model_reload_or_vram_thrash: 2, ok: 6 },
        vramNow: {
          pressure: 'high',
          totalVramMb: 23_200,
          budgetMb: 24_000,
          partialOffload: true,
          loadedModels: ['gemma4:12b', 'qwen3:8b'],
        },
      })
    );

    expect(advice.recommendations.some((r) => r.id === 'prefix_cache_stabilization')).toBe(true);
    expect(advice.recommendations.some((r) => r.id === 'vram_headroom_offload')).toBe(true);
    expect(advice.recommendations.every((r) => r.autoApply === false && r.requiresApproval === true)).toBe(true);
  });

  it('emits insufficient_telemetry advisory instead of guessing when signals are missing', () => {
    const advice = generateOptimizationRecommendations(
      baseProfile({
        sampleCount: 2,
        missingSignals: ['vram_not_sampled', 'ttft_not_recorded', 'small_sample_size'],
      })
    );

    expect(advice.baselineAvailable).toBe(false);
    expect(advice.recommendations).toHaveLength(1);
    expect(advice.recommendations[0]!.id).toBe('insufficient_telemetry');
    expect(advice.recommendations[0]!.autoApply).toBe(false);
    expect(advice.recommendations[0]!.requiresApproval).toBe(true);
  });

  it('surfaces approval-gated advisor recommendation in buildSystemSnapshot', () => {
    for (let i = 0; i < 2; i++) {
      const initId = `init-m3-snap-${i}`;
      const traceId = runTraceCollector.startTrace(initId, 'assistant');
      runTraceCollector.recordSpan(traceId, {
        name: 'lane.wait',
        kind: 'queue',
        startMs: Date.now() - 2_000,
        endMs: Date.now() - 800,
        durationMs: 1_200,
        queueWaitMs: 1_200,
        status: 'completed',
      });
      runTraceCollector.finishTrace(initId, 'COMPLETED');
    }

    const snapshot = buildSystemSnapshot({
      text: 'Why was my last response slow and how can we optimize latency?',
      budgetChars: 12_000,
      toon: false,
    });

    expect(snapshot.text).toContain('Advisor (approval required, autoApply=false):');
  });
});
