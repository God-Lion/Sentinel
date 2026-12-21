import { describe, expect, it } from 'vitest';
import {
  buildImprovementDrafts,
  compareAgainstBaseline,
  detectRecurringFailures,
  isProtectedTarget,
} from '../src/core/telemetry/controlled_improvement.js';
import type { OptimizationRecommendation } from '../src/core/telemetry/optimization_advisor.js';
import type { RunTrace } from '../src/core/telemetry/trace_store.js';

function traceWithFailedSpan(id: string, spanName: string): RunTrace {
  return {
    traceId: id,
    initiativeId: `init-${id}`,
    profile: 'software-engineering',
    status: 'FAILED_EXECUTION',
    startedAt: 1000,
    finishedAt: 5000,
    durationMs: 4000,
    spans: [
      { spanId: 'root', name: `run:init-${id}`, kind: 'run', startMs: 1000, endMs: 5000, durationMs: 4000, status: 'failed' },
      { spanId: 's1', parentSpanId: 'root', name: spanName, kind: 'tool', startMs: 1500, endMs: 2500, durationMs: 1000, status: 'failed' },
    ],
  };
}

describe('Milestone 5: controlled self-improvement', () => {
  it('blocks protected governance, security, trust, env, and registry targets', () => {
    expect(isProtectedTarget('src/core/trust/delegations.ts')).toBe(true);
    expect(isProtectedTarget('src/core/a2a/authz.ts')).toBe(true);
    expect(isProtectedTarget('profiles/registry.yaml')).toBe(true);
    expect(isProtectedTarget('.env.production')).toBe(true);
    expect(isProtectedTarget('src/core/models/vram_policy.ts')).toBe(true);
    expect(isProtectedTarget('src/core/channels/system_snapshot.ts')).toBe(false);
  });

  it('detects recurring failures and drafts approval-gated proposals with blocked flag for protected files', () => {
    const traces = [
      traceWithFailedSpan('t1', 'tool:typecheck'),
      traceWithFailedSpan('t2', 'tool:typecheck'),
      traceWithFailedSpan('t3', 'tool:lint'),
      traceWithFailedSpan('t4', 'tool:guard_check'),
      traceWithFailedSpan('t5', 'tool:guard_check'),
    ];

    const recurring = detectRecurringFailures(traces, 2);
    expect(recurring).toHaveLength(2);
    expect(recurring[0]!.spanName).toBe('tool:typecheck');

    const advisorRec: OptimizationRecommendation = {
      id: 'voice_llm_overlap_serialization',
      title: 'Serialize STT completion before LLM dispatch',
      category: 'concurrency',
      evidence: 'Overlapped p95 +40%.',
      recommendedExperiment: 'Prioritize STT before LLM.',
      expectedEffect: 'Lower p95 voice latency.',
      risk: 'low',
      confidence: 0.85,
      baselineAvailable: true,
      autoApply: false,
      requiresApproval: true,
    };

    const result = buildImprovementDrafts({
      traces,
      recommendations: [advisorRec],
      targetHints: { 'tool:guard_check': 'src/core/a2a/guard.ts' },
    });

    expect(result.blockedCount).toBe(1);
    expect(result.drafts.every((d) => d.autoApply === false && d.requiresApproval === true)).toBe(true);
    const blocked = result.drafts.find((d) => d.id === 'fix:tool:guard_check')!;
    expect(blocked.protectedBlocked).toBe(true);
    expect(blocked.proposedAction).toMatch(/Blocked from automated proposal/);
  });

  it('compares candidate benchmarks against baseline and rejects regressions', () => {
    const baseline = { sampleCount: 10, p50Ms: 2_000, p95Ms: 4_000, failureRatePct: 2 };

    const promoted = compareAgainstBaseline(baseline, {
      sampleCount: 10,
      p50Ms: 1_600,
      p95Ms: 3_100,
      failureRatePct: 1,
    });
    expect(promoted.verdict).toBe('promote_for_approval');
    expect(promoted.autoApply).toBe(false);
    expect(promoted.requiresApproval).toBe(true);

    const regressed = compareAgainstBaseline(baseline, {
      sampleCount: 10,
      p50Ms: 1_900,
      p95Ms: 5_000,
      failureRatePct: 2,
    });
    expect(regressed.verdict).toBe('reject_regression');

    const smallSample = compareAgainstBaseline(
      { sampleCount: 2, p50Ms: 2_000, p95Ms: 4_000, failureRatePct: 0 },
      { sampleCount: 2, p50Ms: 1_000, p95Ms: 2_000, failureRatePct: 0 }
    );
    expect(smallSample.verdict).toBe('inconclusive');
  });
});
