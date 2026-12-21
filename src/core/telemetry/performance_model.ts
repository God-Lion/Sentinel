/**
 * Milestone 2 — Performance Intelligence (evidence-based, zero LLM calls, zero new DBs).
 *
 * Turns persisted `RunTrace` spans + `VramSnapshot` + `SlmModelTelemetry` into:
 *   1. `PerformanceBreakdown` — per-trace latency attribution, primary bottleneck, and honest confidence score.
 *   2. `HardwarePerformanceProfile` — aggregated p50/p95/max stats per component & model, plus overlap impact.
 *
 * Missing telemetry (e.g. unsampled VRAM or missing `ttftMs`) is always reported explicitly and lowers confidence
 * rather than being fabricated.
 */
import type { VramSnapshot } from '../models/vram_policy.js';
import type { SlmModelTelemetry } from '../models/slm_lanes.js';
import {
  computeUnexplainedGapMs,
  diagnoseTraceSignature,
  type RunTrace,
  type TraceDiagnostic,
  type TraceSpan,
} from './trace_store.js';

export type LatencyBucket =
  | 'voice_stt'
  | 'voice_tts'
  | 'queue_wait'
  | 'retrieval'
  | 'llm_inference'
  | 'tool'
  | 'routing'
  | 'approval'
  | 'stage_overhead'
  | 'unexplained';

export interface BucketTiming {
  bucket: LatencyBucket;
  durationMs: number;
  spanCount: number;
  sharePct: number;
}

export interface PerformanceBreakdown {
  traceId: string;
  initiativeId: string;
  profile: string;
  status: string;
  totalDurationMs: number;
  buckets: BucketTiming[];
  diagnostic: TraceDiagnostic;
  maxTtftMs: number;
  unexplainedMs: number;
  primaryBottleneck: string;
  bottleneckDetail: string;
  /** Evidence-based confidence in [0.1, 0.98]; reduced when VRAM/TTFT/span data is missing. */
  confidence: number;
  missingSignals: string[];
  vram?: {
    pressure: VramSnapshot['pressure'];
    totalVramMb: number;
    budgetMb?: number;
    partialOffload: boolean;
    activeVoiceSessions: number;
  };
  activeModels?: Array<{ id: string; model: string; state: string; inflight: number; queueDepth: number; loadedInVram?: boolean }>;
  summary: string;
}

export interface PercentileStats {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface OverlapComparison {
  overlappedTraces: number;
  nonOverlappedTraces: number;
  overlappedP50Ms: number;
  overlappedP95Ms: number;
  nonOverlappedP50Ms: number;
  nonOverlappedP95Ms: number;
  p95DeltaPct?: number;
}

export interface HardwarePerformanceProfile {
  sampleCount: number;
  windowStartedAt?: number;
  windowEndedAt?: number;
  totalDuration: PercentileStats;
  ttft: PercentileStats;
  byBucket: Partial<Record<LatencyBucket, PercentileStats>>;
  byComponent: Record<string, PercentileStats>;
  contentionCount: number;
  contentionRatePct: number;
  diagnosticCounts: Record<string, number>;
  overlap: OverlapComparison;
  missingSignals: string[];
  vramNow?: {
    pressure: VramSnapshot['pressure'];
    totalVramMb: number;
    budgetMb?: number;
    partialOffload: boolean;
    loadedModels: string[];
  };
}

const spanDurationOf = (s: TraceSpan): number => {
  if (typeof s.durationMs === 'number' && Number.isFinite(s.durationMs)) return Math.max(0, s.durationMs);
  if (typeof s.endMs === 'number' && Number.isFinite(s.endMs)) return Math.max(0, s.endMs - s.startMs);
  return 0;
};

export function classifySpanBucket(span: TraceSpan): Exclude<LatencyBucket, 'unexplained'> | undefined {
  if (span.kind === 'run' || span.attributes?.shadow === true) return undefined;
  const name = span.name.toLowerCase();
  if (span.kind === 'queue') return 'queue_wait';
  if (span.kind === 'voice') {
    if (/tts|synth|audio|piper/.test(name)) return 'voice_tts';
    return 'voice_stt';
  }
  if (span.kind === 'tool') return 'tool';
  if (span.kind === 'routing') return 'routing';
  if (span.kind === 'approval') return 'approval';
  if (/retriev|memory|hippocampus|recall|vector|snapshot/.test(name)) return 'retrieval';
  if (span.kind === 'agent' || name === 'llm.call' || name.includes(':ttft')) return 'llm_inference';
  return 'stage_overhead';
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

function statsOf(values: number[]): PercentileStats {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (clean.length === 0) return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  return {
    count: clean.length,
    p50Ms: percentile(clean, 50),
    p95Ms: percentile(clean, 95),
    maxMs: Math.round(clean[clean.length - 1]!),
  };
}

function hasVoiceAgentOverlap(trace: RunTrace): boolean {
  const voiceSpans = trace.spans.filter((s) => s.kind === 'voice');
  const llmSpans = trace.spans.filter((s) => s.kind === 'agent');
  for (const v of voiceSpans) {
    const vEnd = v.startMs + spanDurationOf(v);
    for (const a of llmSpans) {
      const aEnd = a.startMs + spanDurationOf(a);
      if (v.startMs < aEnd && a.startMs < vEnd) return true;
    }
  }
  return false;
}

const fmtSec = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;

/**
 * Produces an evidence-backed latency breakdown and bottleneck attribution for a single `RunTrace`.
 */
export function buildPerformanceBreakdown(
  trace: RunTrace,
  opts: { vram?: VramSnapshot; slmLanes?: SlmModelTelemetry[] } = {}
): PerformanceBreakdown {
  const totalDurationMs = Math.max(
    0,
    trace.durationMs ?? (trace.finishedAt !== undefined ? trace.finishedAt - trace.startedAt : 0)
  );
  const diagnostic = diagnoseTraceSignature(trace);
  const unexplainedMs = computeUnexplainedGapMs(trace);

  const totals = new Map<LatencyBucket, { ms: number; count: number }>();
  const add = (bucket: LatencyBucket, ms: number) => {
    const cur = totals.get(bucket) ?? { ms: 0, count: 0 };
    cur.ms += Math.max(0, ms);
    cur.count += 1;
    totals.set(bucket, cur);
  };

  let hasTtftSignal = false;
  let maxTtftMs = diagnostic.maxTtftMs;
  let nonRunSpans = 0;

  for (const span of trace.spans) {
    const bucket = classifySpanBucket(span);
    if (!bucket) continue;
    nonRunSpans += 1;
    const dur = spanDurationOf(span);
    if (bucket !== 'queue_wait' && typeof span.queueWaitMs === 'number' && span.queueWaitMs > 0) {
      add('queue_wait', span.queueWaitMs);
      add(bucket, Math.max(0, dur - span.queueWaitMs));
    } else {
      add(bucket, dur);
    }
    if (typeof span.attributes?.ttftMs === 'number') {
      hasTtftSignal = true;
      maxTtftMs = Math.max(maxTtftMs, span.attributes.ttftMs);
    }
  }

  if (unexplainedMs > 0) add('unexplained', unexplainedMs);

  const denom = totalDurationMs > 0 ? totalDurationMs : [...totals.values()].reduce((s, v) => s + v.ms, 0) || 1;
  const buckets: BucketTiming[] = [...totals.entries()]
    .map(([bucket, v]) => ({
      bucket,
      durationMs: Math.round(v.ms),
      spanCount: v.count,
      sharePct: Math.min(100, Math.round((v.ms / denom) * 1000) / 10),
    }))
    .sort((a, b) => b.durationMs - a.durationMs);

  const missingSignals: string[] = [];
  if (!opts.vram || opts.vram.sampledAt === 0) missingSignals.push('vram_not_sampled');
  if (!hasTtftSignal) missingSignals.push('ttft_not_recorded');
  if (nonRunSpans === 0) missingSignals.push('no_child_spans');

  const topBucket = buckets[0];
  let primaryBottleneck: string = topBucket?.bucket ?? 'none';
  let bottleneckDetail = topBucket
    ? `${topBucket.bucket} accounted for ${fmtSec(topBucket.durationMs)} (${topBucket.sharePct}%)`
    : 'No child spans recorded.';

  if (diagnostic.signature === 'scheduler_stall') {
    primaryBottleneck = 'scheduler_stall';
    bottleneckDetail = diagnostic.reason;
  } else if (diagnostic.signature === 'prefix_cache_miss') {
    primaryBottleneck = 'prefix_cache_miss';
    bottleneckDetail = diagnostic.reason;
  } else if (diagnostic.signature === 'model_reload_or_vram_thrash') {
    primaryBottleneck = 'model_reload_or_vram_thrash';
    bottleneckDetail = diagnostic.reason;
  } else if (diagnostic.signature === 'incomplete_trace') {
    primaryBottleneck = 'incomplete_trace';
    bottleneckDetail = diagnostic.reason;
  } else if (diagnostic.signature === 'unexplained_latency_gap') {
    primaryBottleneck = 'unexplained_latency_gap';
    bottleneckDetail = diagnostic.reason;
  } else if (opts.vram && (opts.vram.pressure === 'high' || opts.vram.partialOffload)) {
    primaryBottleneck = 'gpu_vram_pressure';
    bottleneckDetail = `VRAM pressure=${opts.vram.pressure} (${Math.round(opts.vram.totalVramMb)}MB${opts.vram.budgetMb ? `/${Math.round(opts.vram.budgetMb)}MB` : ''}${opts.vram.partialOffload ? ', partial CPU offload' : ''}).`;
  }

  let confidence = 0.85;
  if (nonRunSpans === 0) confidence -= 0.5;
  if (missingSignals.includes('vram_not_sampled')) confidence -= 0.15;
  if (missingSignals.includes('ttft_not_recorded')) confidence -= 0.1;
  if (totalDurationMs > 0 && unexplainedMs / totalDurationMs > 0.35) confidence -= 0.2;
  if (diagnostic.signature !== 'ok') confidence += 0.08;
  confidence = Math.round(Math.min(0.98, Math.max(0.1, confidence)) * 100) / 100;

  const summary = `Trace ${trace.traceId.slice(0, 8)} (${fmtSec(totalDurationMs)}): primary=${primaryBottleneck} (conf=${confidence}) — ${bottleneckDetail}${missingSignals.length > 0 ? ` [missing: ${missingSignals.join(', ')}]` : ''}`;

  return {
    traceId: trace.traceId,
    initiativeId: trace.initiativeId,
    profile: trace.profile,
    status: trace.status,
    totalDurationMs: Math.round(totalDurationMs),
    buckets,
    diagnostic,
    maxTtftMs: Math.round(maxTtftMs),
    unexplainedMs,
    primaryBottleneck,
    bottleneckDetail,
    confidence,
    missingSignals,
    ...(opts.vram && {
      vram: {
        pressure: opts.vram.pressure,
        totalVramMb: Math.round(opts.vram.totalVramMb),
        ...(opts.vram.budgetMb !== undefined && { budgetMb: Math.round(opts.vram.budgetMb) }),
        partialOffload: opts.vram.partialOffload,
        activeVoiceSessions: opts.vram.activeVoiceSessions,
      },
    }),
    ...(opts.slmLanes && {
      activeModels: opts.slmLanes.map((l) => ({
        id: l.id,
        model: l.model,
        state: l.state,
        inflight: l.inflight,
        queueDepth: l.queueDepth,
        ...(l.loadedInVram !== undefined && { loadedInVram: l.loadedInVram }),
      })),
    }),
    summary,
  };
}

/**
 * Aggregates persisted execution traces into a hardware performance profile (p50/p95/max by bucket & component,
 * contention rate, and voice↔LLM overlap latency impact).
 */
export function buildHardwarePerformanceProfile(
  traces: RunTrace[],
  opts: { vram?: VramSnapshot } = {}
): HardwarePerformanceProfile {
  const durations: number[] = [];
  const ttfts: number[] = [];
  const byBucketRaw = new Map<LatencyBucket, number[]>();
  const byComponentRaw = new Map<string, number[]>();
  const diagnosticCounts: Record<string, number> = {};
  let contentionCount = 0;

  const overlappedDurs: number[] = [];
  const nonOverlappedDurs: number[] = [];

  let windowStartedAt: number | undefined;
  let windowEndedAt: number | undefined;

  for (const trace of traces) {
    windowStartedAt = windowStartedAt === undefined ? trace.startedAt : Math.min(windowStartedAt, trace.startedAt);
    const end = trace.finishedAt ?? trace.startedAt + (trace.durationMs ?? 0);
    windowEndedAt = windowEndedAt === undefined ? end : Math.max(windowEndedAt, end);

    const dur = Math.max(0, trace.durationMs ?? (trace.finishedAt !== undefined ? trace.finishedAt - trace.startedAt : 0));
    durations.push(dur);

    if (hasVoiceAgentOverlap(trace)) overlappedDurs.push(dur);
    else nonOverlappedDurs.push(dur);

    const diag = diagnoseTraceSignature(trace);
    diagnosticCounts[diag.signature] = (diagnosticCounts[diag.signature] ?? 0) + 1;
    if (diag.signature !== 'ok') contentionCount += 1;

    for (const span of trace.spans) {
      const bucket = classifySpanBucket(span);
      if (!bucket) continue;
      const sDur = spanDurationOf(span);
      const bArr = byBucketRaw.get(bucket) ?? [];
      bArr.push(sDur);
      byBucketRaw.set(bucket, bArr);

      const compKey = typeof span.attributes?.model === 'string' && span.attributes.model.trim()
        ? span.attributes.model.trim()
        : span.name;
      const cArr = byComponentRaw.get(compKey) ?? [];
      cArr.push(sDur);
      byComponentRaw.set(compKey, cArr);

      if (typeof span.attributes?.ttftMs === 'number') ttfts.push(span.attributes.ttftMs);
    }
  }

  const byBucket: Partial<Record<LatencyBucket, PercentileStats>> = {};
  for (const [k, vals] of byBucketRaw.entries()) byBucket[k] = statsOf(vals);

  const byComponent: Record<string, PercentileStats> = {};
  for (const [k, vals] of byComponentRaw.entries()) byComponent[k] = statsOf(vals);

  const ovStats = statsOf(overlappedDurs);
  const nonOvStats = statsOf(nonOverlappedDurs);
  const p95DeltaPct =
    ovStats.count > 0 && nonOvStats.count > 0 && nonOvStats.p95Ms > 0
      ? Math.round(((ovStats.p95Ms - nonOvStats.p95Ms) / nonOvStats.p95Ms) * 1000) / 10
      : undefined;

  const missingSignals: string[] = [];
  if (!opts.vram || opts.vram.sampledAt === 0) missingSignals.push('vram_not_sampled');
  if (ttfts.length === 0) missingSignals.push('ttft_not_recorded');
  if (traces.length < 5) missingSignals.push('small_sample_size');

  return {
    sampleCount: traces.length,
    ...(windowStartedAt !== undefined && { windowStartedAt }),
    ...(windowEndedAt !== undefined && { windowEndedAt }),
    totalDuration: statsOf(durations),
    ttft: statsOf(ttfts),
    byBucket,
    byComponent,
    contentionCount,
    contentionRatePct: traces.length > 0 ? Math.round((contentionCount / traces.length) * 1000) / 10 : 0,
    diagnosticCounts,
    overlap: {
      overlappedTraces: overlappedDurs.length,
      nonOverlappedTraces: nonOverlappedDurs.length,
      overlappedP50Ms: ovStats.p50Ms,
      overlappedP95Ms: ovStats.p95Ms,
      nonOverlappedP50Ms: nonOvStats.p50Ms,
      nonOverlappedP95Ms: nonOvStats.p95Ms,
      ...(p95DeltaPct !== undefined && { p95DeltaPct }),
    },
    missingSignals,
    ...(opts.vram && opts.vram.sampledAt > 0 && {
      vramNow: {
        pressure: opts.vram.pressure,
        totalVramMb: Math.round(opts.vram.totalVramMb),
        ...(opts.vram.budgetMb !== undefined && { budgetMb: Math.round(opts.vram.budgetMb) }),
        partialOffload: opts.vram.partialOffload,
        loadedModels: opts.vram.models.map((m) => m.name),
      },
    }),
  };
}
