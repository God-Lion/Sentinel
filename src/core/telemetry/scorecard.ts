/**
 * 3-Metric Run Scorecard + Per-Archetype Latency & Retry Telemetry:
 *   1. First-pass / rolling QualityGate pass rate (excluding env/policy blocks)
 *   2. Wasted tool-call ratio (failed tool calls + repeated identical calls)
 *   3. Agent prompt/eval efficiency (median & p95 agent latency + cache hit rate)
 *   4. Per-archetype latency (p50/p95 durationMs), retry rate, avg attempts, and pass rate
 */
import type { RunTrace } from './trace_store.js';

export interface ScorecardRunInput {
  status: string;
  archetype?: string;
  gatePassed?: boolean;
  attempts?: number;
  durationMs?: number;
}

export interface ArchetypeTelemetry {
  archetype: string;
  runs: number;
  passed: number;
  firstPassPassed: number;
  passRatePct: number;
  firstPassRatePct: number;
  retriedRuns: number;
  retryRatePct: number;
  avgAttempts: number;
  medianDurationMs: number | null;
  p95DurationMs: number | null;
}

export interface RunScorecard {
  window: number;
  qualityGate: {
    passRatePct: number | null;
    firstPassRatePct: number | null;
    passed: number;
    firstPassPassed: number;
    evaluated: number;
  };
  toolEfficiency: {
    totalCalls: number;
    failedCalls: number;
    repeatedCalls: number;
    wastedRatioPct: number | null;
  };
  promptEfficiency: {
    medianAgentMs: number | null;
    p95AgentMs: number | null;
    cachedNodes: number;
    totalNodes: number;
    cacheHitPct: number | null;
  };
  byArchetype: ArchetypeTelemetry[];
}

const EXCLUDED_STATUSES = new Set([
  'BLOCKED_BY_ENVIRONMENT',
  'NEEDS_HUMAN_ELEVATION',
  'blocked_by_env',
  'needs_human_elevation',
]);

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

interface ArchetypeBucket {
  runs: number;
  passed: number;
  firstPassPassed: number;
  retriedRuns: number;
  totalAttempts: number;
  durations: number[];
}

function aggregateRunMetrics(runs: readonly ScorecardRunInput[], window: number): {
  passed: number;
  firstPassPassed: number;
  evaluated: number;
  byArchetype: ArchetypeTelemetry[];
} {
  const evaluatedRuns = runs.filter((r) => !EXCLUDED_STATUSES.has(r.status)).slice(0, window);
  let passed = 0;
  let firstPassPassed = 0;
  const archetypeBuckets = new Map<string, ArchetypeBucket>();

  for (const r of evaluatedRuns) {
    const ok = r.gatePassed === true || (r.gatePassed === undefined && (r.status === 'EXECUTED_SUCCESSFULLY' || r.status === 'completed'));
    const attempts = typeof r.attempts === 'number' && Number.isFinite(r.attempts) && r.attempts >= 1 ? r.attempts : 1;
    if (ok) {
      passed++;
      if (attempts <= 1) firstPassPassed++;
    }

    const key = (r.archetype || 'unknown').trim() || 'unknown';
    let bucket = archetypeBuckets.get(key);
    if (!bucket) {
      bucket = { runs: 0, passed: 0, firstPassPassed: 0, retriedRuns: 0, totalAttempts: 0, durations: [] };
      archetypeBuckets.set(key, bucket);
    }
    bucket.runs++;
    if (ok) {
      bucket.passed++;
      if (attempts <= 1) bucket.firstPassPassed++;
    }
    if (attempts > 1) bucket.retriedRuns++;
    bucket.totalAttempts += attempts;
    if (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs >= 0) {
      bucket.durations.push(r.durationMs);
    }
  }

  const byArchetype: ArchetypeTelemetry[] = [...archetypeBuckets.entries()]
    .map(([archetype, b]) => {
      b.durations.sort((a, c) => a - c);
      return {
        archetype,
        runs: b.runs,
        passed: b.passed,
        firstPassPassed: b.firstPassPassed,
        passRatePct: Math.round((b.passed / b.runs) * 100),
        firstPassRatePct: Math.round((b.firstPassPassed / b.runs) * 100),
        retriedRuns: b.retriedRuns,
        retryRatePct: Math.round((b.retriedRuns / b.runs) * 100),
        avgAttempts: Math.round((b.totalAttempts / b.runs) * 100) / 100,
        medianDurationMs: percentile(b.durations, 50),
        p95DurationMs: percentile(b.durations, 95),
      };
    })
    .sort((a, b) => b.runs - a.runs || a.archetype.localeCompare(b.archetype));

  return { passed, firstPassPassed, evaluated: evaluatedRuns.length, byArchetype };
}

function aggregateSpanMetrics(traces: readonly RunTrace[], window: number): {
  totalCalls: number;
  failedCalls: number;
  repeatedCalls: number;
  agentDurations: number[];
  cachedNodes: number;
  totalNodes: number;
} {
  let totalCalls = 0;
  let failedCalls = 0;
  let repeatedCalls = 0;
  const agentDurations: number[] = [];
  let cachedNodes = 0;
  let totalNodes = 0;

  for (const trace of traces.slice(0, window)) {
    const seenToolKeys = new Set<string>();
    for (const span of trace.spans) {
      if (span.kind === 'tool') {
        totalCalls++;
        if (span.status === 'failed' || span.attributes?.ok === false) failedCalls++;
        const argsHash = typeof span.attributes?.argsHash === 'string' ? span.attributes.argsHash : '';
        if (argsHash) {
          const key = `${span.attributes?.agent ?? ''}::${span.attributes?.tool ?? span.name}::${argsHash}`;
          if (seenToolKeys.has(key)) repeatedCalls++;
          else seenToolKeys.add(key);
        }
      } else if (span.kind === 'agent' && span.status !== 'running') {
        totalNodes++;
        if (
          span.attributes?.cached === true ||
          span.attributes?.promptCacheHit === true ||
          Number(span.attributes?.cacheReadTokens ?? 0) > 0
        ) {
          cachedNodes++;
        }
        if (typeof span.durationMs === 'number' && Number.isFinite(span.durationMs)) {
          agentDurations.push(span.durationMs);
        }
      }
    }
  }
  agentDurations.sort((a, b) => a - b);
  return { totalCalls, failedCalls, repeatedCalls, agentDurations, cachedNodes, totalNodes };
}

/** Computes the 3-metric scorecard and per-archetype latency/retry telemetry over a rolling window. */
export function computeRunScorecard(
  traces: readonly RunTrace[],
  runs: readonly ScorecardRunInput[],
  window = 20
): RunScorecard {
  const { passed, firstPassPassed, evaluated, byArchetype } = aggregateRunMetrics(runs, window);
  const { totalCalls, failedCalls, repeatedCalls, agentDurations, cachedNodes, totalNodes } = aggregateSpanMetrics(traces, window);
  const wasted = Math.min(totalCalls, failedCalls + repeatedCalls);

  return {
    window,
    qualityGate: {
      passRatePct: evaluated > 0 ? Math.round((passed / evaluated) * 100) : null,
      firstPassRatePct: evaluated > 0 ? Math.round((firstPassPassed / evaluated) * 100) : null,
      passed,
      firstPassPassed,
      evaluated,
    },
    toolEfficiency: {
      totalCalls,
      failedCalls,
      repeatedCalls,
      wastedRatioPct: totalCalls > 0 ? Math.round((wasted / totalCalls) * 100) : null,
    },
    promptEfficiency: {
      medianAgentMs: percentile(agentDurations, 50),
      p95AgentMs: percentile(agentDurations, 95),
      cachedNodes,
      totalNodes,
      cacheHitPct: totalNodes > 0 ? Math.round((cachedNodes / totalNodes) * 100) : null,
    },
    byArchetype,
  };
}

export interface RunScorecardLogMeta {
  gatePassed?: boolean;
  archetype?: string;
  attempts?: number;
  durationMs?: number;
}

/** Formats one compact `[Scorecard]` summary line for a finished run. */
export function formatRunScorecardLog(
  trace: RunTrace | undefined,
  meta?: boolean | RunScorecardLogMeta
): string {
  const opts: RunScorecardLogMeta = typeof meta === 'boolean' ? { gatePassed: meta } : (meta ?? {});
  const sc = computeRunScorecard(
    trace ? [trace] : [],
    [{ status: trace?.status ?? 'unknown', gatePassed: opts.gatePassed, archetype: opts.archetype, attempts: opts.attempts, durationMs: opts.durationMs }],
    1
  );
  const gateLabel = opts.gatePassed === true ? 'PASS' : opts.gatePassed === false ? 'FAIL' : (trace?.status ?? 'UNKNOWN');
  const wasteStr =
    sc.toolEfficiency.totalCalls > 0
      ? `${sc.toolEfficiency.failedCalls}/${sc.toolEfficiency.totalCalls} fail, ${sc.toolEfficiency.repeatedCalls} repeats (${sc.toolEfficiency.wastedRatioPct}%)`
      : '0 tools';
  const p50Str = sc.promptEfficiency.medianAgentMs !== null ? `${sc.promptEfficiency.medianAgentMs}ms` : 'n/a';
  const cacheStr = `${sc.promptEfficiency.cachedNodes}/${sc.promptEfficiency.totalNodes}`;
  const archPart = opts.archetype ? ` archetype=${opts.archetype}` : '';
  const attemptsPart = typeof opts.attempts === 'number' ? ` attempts=${opts.attempts}` : '';
  const durPart = typeof opts.durationMs === 'number' ? ` dur=${Math.round(opts.durationMs)}ms` : '';
  return `[Scorecard] gate=${gateLabel}${archPart}${attemptsPart}${durPart} tools=${wasteStr} agent_p50=${p50Str} cache_hits=${cacheStr}`;
}
