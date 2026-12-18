/**
 * Neural Coherence & Health Analysis.
 *
 * Computes physiological stability: Quality Gate pass rates,
 * Zero-Trust risk indices, and cognitive trauma avoidance.
 */
import { getImprovementStore } from '../improvement/store.js';
import { getLessonStore } from '../memory/lessons.js';
import type { NeuralCoherence } from './state.js';

/** Where `resetNeuralCoherence` drew the line: runs up to this id no longer count against the entity's health. */
export const COHERENCE_BASELINE_KEY = 'coherence.baselineRunId';

/**
 * Acknowledges the failures so far: the entity judges its health only by runs after this moment. The run history itself is
 * kept (self-improvement reads it). Returns how many failed runs were acknowledged.
 */
export function resetNeuralCoherence(): { acknowledged: number } {
  const store = getImprovementStore();
  const before = computeNeuralCoherence().unresolvedTraumas;
  store.setMeta(COHERENCE_BASELINE_KEY, String(store.latestRunId()));
  return { acknowledged: before };
}

export function computeNeuralCoherence(): NeuralCoherence {
  let passRate = 100;
  let zeroTrustRisk = 0;
  let unresolvedTraumas = 0;
  let healthStatus: NeuralCoherence['healthStatus'] = 'HEALTHY';

  let lessonsCount = 0;
  try {
    lessonsCount = getLessonStore().countAll();
  } catch {
    lessonsCount = 0;
  }

  try {
    const improvementStore = getImprovementStore();
    const baseline = Number(improvementStore.getMeta(COHERENCE_BASELINE_KEY)) || 0;
    // Health is the work people asked for: the system's own reflection runs failing is not the workspace failing
    const runs = improvementStore.recentRunsAll(30, { excludeSelfMaintenance: true }).filter((r) => r.id > baseline);

    if (runs.length > 0) {
      let gateEvaluatedCount = 0;
      let gatePassedCount = 0;
      let failureCount = 0;

      const evaluatedRuns = runs.filter(
        (r) =>
          r.status !== 'BLOCKED_BY_ENVIRONMENT' &&
          r.status !== 'NEEDS_HUMAN_ELEVATION' &&
          r.status !== 'blocked_by_env' &&
          r.status !== 'needs_human_elevation'
      );

      for (const run of evaluatedRuns) {
        if (run.gatePassed !== undefined) {
          gateEvaluatedCount++;
          if (run.gatePassed) gatePassedCount++;
        }
        if (run.status === 'FAILED_EXECUTION' || run.status === 'failed') {
          failureCount++;
        }
      }

      // Pass rate computation
      if (gateEvaluatedCount > 0) {
        passRate = Math.round((gatePassedCount / gateEvaluatedCount) * 100);
      } else if (evaluatedRuns.length > 0) {
        // Fallback to task status success rate
        const successful = evaluatedRuns.filter((r) => r.status === 'EXECUTED_SUCCESSFULLY' || r.status === 'completed').length;
        passRate = Math.round((successful / evaluatedRuns.length) * 100);
      }

      // Zero-Trust Risk Index: combination of recent failures, unhandled errors, and gate rejections
      const failureRatio = evaluatedRuns.length > 0 ? failureCount / evaluatedRuns.length : 0;
      zeroTrustRisk = Math.min(100, Math.round(failureRatio * 80 + (lessonsCount > 10 ? 15 : lessonsCount)));

      // Consecutive failures from most recent backward
      for (const run of evaluatedRuns) {
        if (run.status === 'FAILED_EXECUTION' || run.status === 'failed') {
          unresolvedTraumas++;
        } else {
          break;
        }
      }
    }
  } catch {
    // Tolerant fallback
  }

  if (unresolvedTraumas >= 3 || passRate < 50 || zeroTrustRisk > 70) {
    healthStatus = 'UNHEALTHY';
  } else if (unresolvedTraumas > 0 || passRate < 80 || zeroTrustRisk > 30) {
    healthStatus = 'DEGRADED';
  }

  return {
    qualityGatePassRate: passRate,
    zeroTrustRiskIndex: zeroTrustRisk,
    lessonsCount,
    unresolvedTraumas,
    healthStatus,
  };
}
