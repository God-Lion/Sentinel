import { describe, expect, it } from 'vitest';
import { BoundedLearningStore } from '../src/core/telemetry/bounded_learning.js';
import type { ReadinessSnapshot } from '../src/core/telemetry/readiness_registry.js';
import { estimateWorkload } from '../src/core/telemetry/workload_estimator.js';

function makeReadiness(backends: ReadinessSnapshot['backends']): ReadinessSnapshot {
  return {
    schemaVersion: 1,
    updatedAt: 1_000,
    backends,
    summary: {
      total: backends.length,
      configured: backends.filter((b) => b.configured).length,
      available: backends.filter((b) => b.available).length,
      ready: backends.filter((b) => b.ready).length,
      openCircuits: backends.filter((b) => b.circuit === 'open').length,
      activeLeases: 0,
      expiredLeases: 0,
    },
  };
}

const mkBackend = (
  id: string,
  kind: ReadinessSnapshot['backends'][number]['kind'],
  warmup: ReadinessSnapshot['backends'][number]['warmup'],
  ready = true
): ReadinessSnapshot['backends'][number] => ({
  id,
  kind,
  label: id,
  configured: true,
  available: ready,
  ready,
  notReadyReasons: ready ? [] : ['unavailable'],
  warmup,
  circuit: 'closed',
  consecutiveFailures: 0,
  leases: { active: 0, max: 2, heldOverTtl: 0, totalAcquired: 0, totalReleased: 0, totalExpired: 0 },
});

describe('BoundedLearningStore (M10)', () => {
  it('quarantines oom, aborted, cold_start, and timeout from steady-state stats', () => {
    const store = new BoundedLearningStore({ initialEpoch: 'ollama-v1' });
    for (let i = 0; i < 5; i += 1) {
      expect(store.record({ key: 'voice_turn:slm:secondary', durationMs: 800, outcome: 'ok' })).toEqual({
        acceptedForModel: true,
        quarantined: false,
      });
    }

    // Extreme outliers should be quarantined and NOT move p50/p95/ema
    expect(store.record({ key: 'voice_turn:slm:secondary', durationMs: 60_000, outcome: 'oom' }).quarantined).toBe(true);
    expect(store.record({ key: 'voice_turn:slm:secondary', durationMs: 45_000, outcome: 'timeout' }).quarantined).toBe(true);
    expect(store.record({ key: 'voice_turn:slm:secondary', durationMs: 18_000, outcome: 'cold_start' }).quarantined).toBe(true);
    expect(store.record({ key: 'voice_turn:slm:secondary', durationMs: 12_000, outcome: 'aborted' }).quarantined).toBe(true);

    const stats = store.getStats('voice_turn:slm:secondary')!;
    expect(stats.steadyCount).toBe(5);
    expect(stats.quarantinedCount).toBe(4);
    expect(stats.emaMs).toBe(800);
    expect(stats.p50Ms).toBe(800);
    expect(stats.p95Ms).toBe(800);
    // Only oom + timeout count toward error rate (2 of 9 = 22.2%)
    expect(stats.errorRatePct).toBe(22.2);
  });

  it('resets steady-state buckets when backendEpoch changes', () => {
    const store = new BoundedLearningStore({ initialEpoch: 'l4-driver-550' });
    store.record({ key: 'chat_reply', durationMs: 1_500, outcome: 'ok' });
    expect(store.getStats('chat_reply')?.steadyCount).toBe(1);

    expect(store.setEpoch('a100-driver-560')).toBe(true);
    expect(store.getEpoch()).toBe('a100-driver-560');
    expect(store.getStats('chat_reply')).toBeUndefined();
  });

  it('flags drift regression and recommends approval-gated rollback', () => {
    const store = new BoundedLearningStore({
      initialEpoch: 'ep-1',
      minDriftSamples: 5,
      p95RegressionThresholdPct: 25,
      errorRateRegressionThresholdPct: 10,
    });
    store.registerBaseline('agent_step', { p95Ms: 2_000, errorRatePct: 2 });

    for (let i = 0; i < 5; i += 1) {
      store.record({ key: 'agent_step', durationMs: 3_000, outcome: 'ok' });
    }
    store.record({ key: 'agent_step', durationMs: 10_000, outcome: 'oom' });

    const drift = store.evaluateDrift('agent_step');
    expect(drift.status).toBe('regression');
    expect(drift.rollbackRecommended).toBe(true);
    expect(drift.autoApply).toBe(false);
    expect(drift.requiresApproval).toBe(true);
    expect(drift.reasons.some((r) => r.startsWith('p95_regressed_'))).toBe(true);
    expect(drift.reasons.some((r) => r.startsWith('error_rate_regressed_'))).toBe(true);
  });
});

describe('estimateWorkload (M8)', () => {
  it('uses archetype + token priors when uncalibrated, then blends/calibrates with M10 samples', () => {
    const store = new BoundedLearningStore();
    const uncalibrated = estimateWorkload({ archetype: 'voice_turn', promptChars: 4_000 }, { learning: store });
    expect(uncalibrated.source).toBe('prior');
    expect(uncalibrated.estimatedInputTokens).toBe(1_000);
    expect(uncalibrated.confidence).toBe(0.35);

    for (let i = 0; i < 5; i += 1) {
      store.record({ key: 'voice_turn', durationMs: 600, outcome: 'ok' });
    }
    const blended = estimateWorkload({ archetype: 'voice_turn', promptChars: 4_000 }, { learning: store });
    expect(blended.source).toBe('blended');
    expect(blended.p50Ms).toBeLessThan(uncalibrated.p50Ms);
    expect(blended.confidence).toBeGreaterThan(uncalibrated.confidence);

    for (let i = 0; i < 20; i += 1) {
      store.record({ key: 'voice_turn', durationMs: 600, outcome: 'ok' });
    }
    const calibrated = estimateWorkload({ archetype: 'voice_turn', promptChars: 4_000 }, { learning: store });
    expect(calibrated.source).toBe('calibrated');
    expect(calibrated.p50Ms).toBe(600);
    expect(calibrated.confidence).toBe(0.93);
  });

  it('orders fallbackChain to prefer warm local, avoid cold swaps for voice, and respect localOnly', () => {
    const readiness = makeReadiness([
      mkBackend('slm:primary', 'lmstudio', 'cold', true),
      mkBackend('slm:secondary', 'ollama', 'warm', true),
      mkBackend('frontier:gemini', 'frontier', 'warm', true),
    ]);

    const voice = estimateWorkload(
      { archetype: 'voice_turn', targetBackendId: 'slm:secondary' },
      { readiness }
    );
    expect(voice.fallbackChain).toEqual(['slm:secondary', 'frontier:gemini', 'slm:primary']);
    expect(voice.notes).toContain('voice_prefers_frontier_over_cold_swap');

    const localVoice = estimateWorkload(
      { archetype: 'voice_turn', targetBackendId: 'slm:secondary', localOnly: true },
      { readiness }
    );
    expect(localVoice.fallbackChain).toEqual(['slm:secondary', 'slm:primary']);
    expect(localVoice.notes).toContain('frontier_excluded_local_only');
  });
});
