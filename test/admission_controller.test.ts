import { describe, expect, it } from 'vitest';
import {
  AdmissionController,
  evaluateRawHeadroomBand,
} from '../src/core/telemetry/admission_controller.js';
import type { ReadinessSnapshot } from '../src/core/telemetry/readiness_registry.js';
import type { ResourceSnapshot } from '../src/core/telemetry/resource_snapshot.js';

function makeResources(overrides: Partial<{
  vramPressure: 'normal' | 'elevated' | 'high';
  partialOffload: boolean;
  memoryUsedRatio: number;
  cpuLoadRatio: number;
  gpuUsedRatio: number;
  activeVoiceSessions: number;
}> = {}): ResourceSnapshot {
  const gpuUsedRatio = overrides.gpuUsedRatio;
  return {
    schemaVersion: 1,
    collectedAt: 1_000,
    snapshotAgeMs: 0,
    stale: false,
    degraded: [],
    host: {
      cpuModel: 'Test CPU',
      logicalCpus: 8,
      physicalCores: 4,
      isMobileCpu: false,
      loadAvg1m: 1,
      loadAvg5m: 1,
      loadAvg15m: 1,
      cpuLoadRatio: overrides.cpuLoadRatio ?? 0.25,
      cpuLoadThreshold: 0.85,
      totalMemoryMb: 32_768,
      freeMemoryMb: 20_000,
      usedMemoryMb: 12_768,
      memoryUsedRatio: overrides.memoryUsedRatio ?? 0.4,
      diskPath: '/',
      diskProbeStatus: 'ok',
    },
    gpu: gpuUsedRatio !== undefined
      ? {
          available: true,
          probeStatus: 'ok',
          devices: [{
            index: 0,
            name: 'NVIDIA L4',
            totalVramMb: 23034,
            usedVramMb: Math.round(23034 * gpuUsedRatio),
            freeVramMb: Math.round(23034 * (1 - gpuUsedRatio)),
            memoryUsedRatio: gpuUsedRatio,
          }],
        }
      : { available: false, probeStatus: 'unavailable', devices: [] },
    runtime: {
      ollamaProbeStatus: 'ok',
      vramPressure: overrides.vramPressure ?? 'normal',
      partialOffload: overrides.partialOffload ?? false,
      totalOllamaVramMb: 4000,
      residentModels: [],
      activeVoiceSessions: overrides.activeVoiceSessions ?? 0,
      slmScheduler: {
        enabled: true,
        engines: {
          primary: { slots: 1, inFlight: [], queued: { decision: 0, agent: 0, background: 0 } },
          secondary: { slots: 2, inFlight: [], queued: { decision: 0, agent: 0, background: 0 } },
        },
        lanes: {
          decision: { granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0, cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0, waitP50Ms: 0, waitP95Ms: 0 },
          agent: { granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0, cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0, waitP50Ms: 0, waitP95Ms: 0 },
          background: { granted: 0, spilled: 0, shed: 0, timedOut: 0, preemptedOthers: 0, cutOff: 0, cutOffRunMs: 0, cutOffLongestMs: 0, cutOffReleased: 0, cutOffReleaseMs: 0, cutOffReleaseLongestMs: 0, waitP50Ms: 0, waitP95Ms: 0 },
        },
      },
    },
  };
}

function makeReadiness(opts: { warmSecondary?: boolean; frontierReady?: boolean; primaryReady?: boolean } = {}): ReadinessSnapshot {
  const backends: ReadinessSnapshot['backends'] = [
    {
      id: 'slm:primary',
      kind: 'lmstudio',
      label: 'primary',
      configured: true,
      available: opts.primaryReady ?? true,
      ready: opts.primaryReady ?? true,
      notReadyReasons: opts.primaryReady === false ? ['unavailable'] : [],
      warmup: 'warm',
      circuit: 'closed',
      consecutiveFailures: 0,
      leases: { active: 0, max: 1, heldOverTtl: 0, totalAcquired: 0, totalReleased: 0, totalExpired: 0 },
    },
    {
      id: 'slm:secondary',
      kind: 'ollama',
      label: 'secondary',
      configured: true,
      available: opts.warmSecondary ?? false,
      ready: opts.warmSecondary ?? false,
      notReadyReasons: opts.warmSecondary ? [] : ['unavailable'],
      warmup: opts.warmSecondary ? 'warm' : 'cold',
      circuit: 'closed',
      consecutiveFailures: 0,
      leases: { active: 0, max: 2, heldOverTtl: 0, totalAcquired: 0, totalReleased: 0, totalExpired: 0 },
    },
    {
      id: 'frontier:gemini',
      kind: 'frontier',
      label: 'Gemini API',
      configured: opts.frontierReady ?? false,
      available: opts.frontierReady ?? false,
      ready: opts.frontierReady ?? false,
      notReadyReasons: opts.frontierReady ? [] : ['not_configured'],
      warmup: opts.frontierReady ? 'warm' : 'unknown',
      circuit: 'closed',
      consecutiveFailures: 0,
      leases: { active: 0, max: 8, heldOverTtl: 0, totalAcquired: 0, totalReleased: 0, totalExpired: 0 },
    },
  ];
  return {
    schemaVersion: 1,
    updatedAt: 1_000,
    backends,
    summary: {
      total: backends.length,
      configured: backends.filter((b) => b.configured).length,
      available: backends.filter((b) => b.available).length,
      ready: backends.filter((b) => b.ready).length,
      openCircuits: 0,
      activeLeases: 0,
      expiredLeases: 0,
    },
  };
}

describe('evaluateRawHeadroomBand', () => {
  it('maps host/GPU/VRAM pressure to GREEN, TIGHT, PRESSURED, and CRITICAL', () => {
    expect(evaluateRawHeadroomBand(makeResources()).band).toBe('GREEN');
    expect(evaluateRawHeadroomBand(makeResources({ activeVoiceSessions: 1 })).band).toBe('TIGHT');
    expect(evaluateRawHeadroomBand(makeResources({ vramPressure: 'elevated' })).band).toBe('PRESSURED');
    expect(evaluateRawHeadroomBand(makeResources({ partialOffload: true })).band).toBe('CRITICAL');
    expect(evaluateRawHeadroomBand(makeResources({ gpuUsedRatio: 0.95 })).band).toBe('CRITICAL');
  });
});

describe('AdmissionController', () => {
  it('applies dwell time and relax cooldown to prevent flapping', () => {
    let now = 1_000;
    const ctrl = new AdmissionController({ dwellMs: 5_000, relaxCooldownMs: 15_000, now: () => now });

    expect(ctrl.updateBand('GREEN')).toBe('GREEN');

    // Brief spike should NOT immediately escalate
    now += 1_000;
    expect(ctrl.updateBand('CRITICAL')).toBe('GREEN');

    // Sustained past dwellMs DOES escalate
    now += 5_000;
    expect(ctrl.updateBand('CRITICAL')).toBe('CRITICAL');

    // Recovery waits for relaxCooldownMs (15s after GREEN first seen)
    now += 5_000;
    expect(ctrl.updateBand('GREEN')).toBe('CRITICAL');
    now += 10_000;
    expect(ctrl.updateBand('GREEN')).toBe('CRITICAL');
    now += 5_000;
    expect(ctrl.updateBand('GREEN')).toBe('GREEN');
  });

  it('runs deterministic downgrade ladder respecting lane priority and localOnly', () => {
    const ctrl = new AdmissionController({
      dwellMs: 0,
      relaxCooldownMs: 0,
      enforceLanes: ['idle_work', 'autopilot'],
    });
    const critical = makeResources({ partialOffload: true });
    const readiness = makeReadiness({ warmSecondary: true, frontierReady: true });

    // idle_work & autopilot are deferred and enforced
    const idle = ctrl.decide({ lane: 'idle_work', now: 1_000 }, critical, readiness);
    expect(idle.strategy).toBe('deferred');
    expect(idle.enforced).toBe(true);
    expect(idle.admitted).toBe(false);

    const auto = ctrl.decide({ lane: 'autopilot', now: 2_000 }, critical, readiness);
    expect(auto.strategy).toBe('deferred');
    expect(auto.admitted).toBe(false);

    // interactive spills to frontier in shadow mode (not enforced)
    const interactive = ctrl.decide({ lane: 'interactive', now: 3_000 }, critical, readiness);
    expect(interactive.strategy).toBe('frontier_fallback');
    expect(interactive.recommendedBackendId).toBe('frontier:gemini');
    expect(interactive.enforced).toBe(false);
    expect(interactive.admitted).toBe(true);

    // localOnly blocks frontier spillover and reroutes to warm local SLM
    const sensitive = ctrl.decide(
      { lane: 'voice', targetBackendId: 'slm:primary', localOnly: true, now: 4_000 },
      critical,
      readiness
    );
    expect(sensitive.strategy).toBe('reroute_warm_slm');
    expect(sensitive.recommendedBackendId).toBe('slm:secondary');
  });

  it('reroutes to warm alternative when target backend is not ready', () => {
    const ctrl = new AdmissionController({ dwellMs: 0, relaxCooldownMs: 0 });
    const green = makeResources();
    const readiness = makeReadiness({ primaryReady: false, warmSecondary: true });

    const d = ctrl.decide({ lane: 'interactive', targetBackendId: 'slm:primary', now: 1_000 }, green, readiness);
    expect(d.strategy).toBe('reroute_warm_slm');
    expect(d.recommendedBackendId).toBe('slm:secondary');
  });

  it('clamps context budget on TIGHT headroom while protecting voice', () => {
    const ctrl = new AdmissionController({ dwellMs: 0, relaxCooldownMs: 0 });
    const tight = makeResources({ activeVoiceSessions: 1 });
    const readiness = makeReadiness();

    const voice = ctrl.decide({ lane: 'voice', baseContextChars: 4_000, now: 1_000 }, tight, readiness);
    expect(voice.strategy).toBe('immediate');

    const interactive = ctrl.decide({ lane: 'interactive', baseContextChars: 4_000, now: 2_000 }, tight, readiness);
    expect(interactive.strategy).toBe('compact_context');
    expect(interactive.contextBudgetChars).toBe(3_000);
  });
});
