/**
 * Laya Phase 1 — deterministic baseline report from existing telemetry.
 *
 * Reads only what Sentinel already records (`RunTraceCollector` spans and the read-only
 * `ResourceSnapshot`). It never invents samples: when no spans exist the report says
 * `status: 'insufficient_data'` with `sampleCount: 0` and `null` latency quantiles.
 */
import {
  listDecisionSchemas,
  DECISION_SCHEMA_NAMES,
  type DecisionScalar,
  type DecisionSchemaName,
} from './decision_contract.js';
import { summarizeLatencies, type LatencySummary } from './stats.js';
import type { ResourceSnapshot } from '../telemetry/resource_snapshot.js';
import type { RunTrace, TraceSpan, TraceSpanKind } from '../telemetry/trace_store.js';

export const LAYA_BASELINE_SCHEMA_VERSION = '1.0.0' as const;

export type SpanBucket = 'llm' | 'slm' | 'routing' | 'queue' | 'tool' | 'voice' | 'other';

export interface LayaBaselineInput {
  traces: readonly RunTrace[];
  resource?: ResourceSnapshot;
  generatedAt?: string;
  /** Minimum occurrences for a signature to be listed as repetitive (default 2). */
  repetitiveMinOccurrences?: number;
}

export interface LayaBaselineSpanStats {
  spanCount: number;
  tracesWithBucket: number;
  latency: LatencySummary;
}

export interface LayaBaselineDecisionCounts {
  totalClassifiedSpans: number;
  deterministic: number;
  model: number;
  unclassified: number;
  laya: number;
  bySpanName: Record<string, number>;
  classifiers: { total: number; deterministic: number; model: number };
  tiers: { total: number; local: number; frontier: number; other: number };
  escalations: number;
}

export interface LayaBaselineRepetitiveCandidate {
  signature: string;
  kind: TraceSpanKind;
  name: string;
  occurrences: number;
  totalDurationMs: number;
  meanDurationMs: number;
  traceCount: number;
}

export interface LayaBaselineInventoryEntry {
  name: DecisionSchemaName;
  category: string;
  purpose: string;
  allowedValues: readonly DecisionScalar[];
  observedSampleCount: number;
  status: 'observed' | 'insufficient_data';
  currentMechanism: 'existing_decision_mechanism';
  layaMode: 'shadow_only_candidate';
}

export interface LayaBaselineResourceSummary {
  captured: boolean;
  collectedAt: number | null;
  stale: boolean | null;
  backendEpoch: string | null;
  host: {
    cpuModel: string;
    logicalCpus: number;
    totalMemoryMb: number;
    freeMemoryMb: number;
    cpuLoadRatio: number;
    memoryUsedRatio: number;
  } | null;
  gpu: {
    available: boolean;
    probeStatus: string;
    deviceCount: number;
    totalVramMb: number;
    freeVramMb: number;
  } | null;
  runtime: {
    vramPressure: string;
    residentModels: string[];
    slmEnabled: boolean | null;
    activeVoiceSessions: number;
  } | null;
}

export interface LayaBaselineReport {
  schemaVersion: typeof LAYA_BASELINE_SCHEMA_VERSION;
  generatedAt: string;
  status: 'ok' | 'insufficient_data';
  traceCount: number;
  /** Total observed spans across all supplied traces. Zero means insufficient data. */
  sampleCount: number;
  spanBuckets: Record<SpanBucket, LayaBaselineSpanStats>;
  decisions: LayaBaselineDecisionCounts;
  repetitiveCandidates: LayaBaselineRepetitiveCandidate[];
  repetitiveCandidateCount: number;
  decisionInventory: LayaBaselineInventoryEntry[];
  resource: LayaBaselineResourceSummary;
  notes: string[];
}

const BUCKETS: readonly SpanBucket[] = ['llm', 'slm', 'routing', 'queue', 'tool', 'voice', 'other'];

const SLM_NAME_RE = /^(lane:(primary|secondary)|intent:(classify|model|rules)|slm[:.]|classify:model|classify:rules)/i;
const LLM_NAME_RE = /^(llm|frontier|model)([:.]|$)|gemini|deepseek|anthropic|openrouter/i;
const ROUTING_NAME_RE = /rout|tier|classif|adaptive|cortex|decideTier|escalat/i;
const DETERMINISTIC_NAME_RE = /^(intent:rules|classify:rules|route:deterministic|rules:)/i;
const MODEL_NAME_RE = /^(intent:model|classify:model|route:model|model:|llm\.call)/i;
const LAYA_NAME_RE = /^laya[:.]/i;
const TIER_NAME_RE = /tier|cortex|decideTier/i;
const ESCALATION_NAME_RE = /escalat/i;
const REPETITIVE_LIMIT = 25;

function spanDurationMs(span: TraceSpan): number | undefined {
  if (typeof span.durationMs === 'number' && Number.isFinite(span.durationMs)) return Math.max(0, span.durationMs);
  if (typeof span.endMs === 'number' && Number.isFinite(span.endMs)) return Math.max(0, span.endMs - span.startMs);
  return undefined;
}

export function classifySpanBucket(span: TraceSpan): SpanBucket {
  const name = span.name;
  if (SLM_NAME_RE.test(name) || span.attributes?.engine === 'primary' || span.attributes?.engine === 'secondary') return 'slm';
  if (LLM_NAME_RE.test(name)) return 'llm';
  if (span.kind === 'queue') return 'queue';
  if (span.kind === 'tool') return 'tool';
  if (span.kind === 'voice') return 'voice';
  if (span.kind === 'routing' || ROUTING_NAME_RE.test(name)) return 'routing';
  if (span.kind === 'agent' || span.kind === 'stage' || span.kind === 'approval') return 'other';
  return 'other';
}

function emptyBucketStats(): Record<SpanBucket, LayaBaselineSpanStats> {
  const out = {} as Record<SpanBucket, LayaBaselineSpanStats>;
  for (const bucket of BUCKETS) {
    out[bucket] = { spanCount: 0, tracesWithBucket: 0, latency: summarizeLatencies([]) };
  }
  return out;
}

function collectSpanBuckets(traces: readonly RunTrace[]): Record<SpanBucket, LayaBaselineSpanStats> {
  const durations: Record<SpanBucket, number[]> = {
    llm: [],
    slm: [],
    routing: [],
    queue: [],
    tool: [],
    voice: [],
    other: [],
  };
  const counts: Record<SpanBucket, number> = { llm: 0, slm: 0, routing: 0, queue: 0, tool: 0, voice: 0, other: 0 };
  const tracesWith: Record<BucketSet, Set<number>> = {
    llm: new Set(),
    slm: new Set(),
    routing: new Set(),
    queue: new Set(),
    tool: new Set(),
    voice: new Set(),
    other: new Set(),
  };
  traces.forEach((trace, traceIndex) => {
    for (const span of trace.spans) {
      const bucket = classifySpanBucket(span);
      counts[bucket] += 1;
      tracesWith[bucket].add(traceIndex);
      const duration = spanDurationMs(span);
      if (duration !== undefined) durations[bucket].push(duration);
    }
  });
  const out = emptyBucketStats();
  for (const bucket of BUCKETS) {
    out[bucket] = {
      spanCount: counts[bucket],
      tracesWithBucket: tracesWith[bucket].size,
      latency: summarizeLatencies(durations[bucket]),
    };
  }
  return out;
}

type BucketSet = SpanBucket;

function isDecisionSpan(span: TraceSpan): boolean {
  if (span.kind === 'routing') return true;
  return /^(intent|route|laya|llm\.call)|rout|tier|classif|decideTier/i.test(span.name);
}

function decisionKindOf(span: TraceSpan): 'laya' | 'deterministic' | 'model' | 'unclassified' {
  if (LAYA_NAME_RE.test(span.name)) return 'laya';
  if (span.attributes?.deterministic === true || DETERMINISTIC_NAME_RE.test(span.name) || span.attributes?.engine === 'rules') {
    return 'deterministic';
  }
  if (span.attributes?.deterministic === false || MODEL_NAME_RE.test(span.name) || span.attributes?.engine === 'laya') {
    return 'model';
  }
  return 'unclassified';
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function classifyTierOutcome(span: TraceSpan): 'local' | 'frontier' | 'other' {
  const tier = span.attributes?.tier;
  if (tier === 'local' || tier === 'frontier') return tier;
  const fourTier = span.attributes?.fourTier;
  if (fourTier === 'local' || fourTier === 'reflex' || fourTier === 'standard') return 'local';
  return 'other';
}

function collectDecisionCounts(spans: readonly TraceSpan[]): LayaBaselineDecisionCounts {
  const bySpanName: Record<string, number> = {};
  let totalClassifiedSpans = 0;
  let deterministic = 0;
  let model = 0;
  let unclassified = 0;
  let laya = 0;
  const classifiers = { total: 0, deterministic: 0, model: 0 };
  const tiers = { total: 0, local: 0, frontier: 0, other: 0 };
  let escalations = 0;

  for (const span of spans) {
    if (!isDecisionSpan(span)) continue;
    totalClassifiedSpans += 1;
    bump(bySpanName, span.name);
    const kind = decisionKindOf(span);
    if (kind === 'laya') {
      laya += 1;
      model += 1;
    } else if (kind === 'deterministic') {
      deterministic += 1;
    } else if (kind === 'model') {
      model += 1;
    } else {
      unclassified += 1;
    }
    if (/^intent[:.]|classif/i.test(span.name)) {
      classifiers.total += 1;
      if (kind === 'deterministic') classifiers.deterministic += 1;
      else if (kind === 'model' || kind === 'laya') classifiers.model += 1;
    }
    if (TIER_NAME_RE.test(span.name)) {
      tiers.total += 1;
      tiers[classifyTierOutcome(span)] += 1;
    }
    if (ESCALATION_NAME_RE.test(span.name)) escalations += 1;
  }
  return { totalClassifiedSpans, deterministic, model, unclassified, laya, bySpanName, classifiers, tiers, escalations };
}

interface RepetitiveAccumulator {
  signature: string;
  kind: TraceSpanKind;
  name: string;
  occurrences: number;
  totalDurationMs: number;
  traces: Set<number>;
}

function signatureOf(span: TraceSpan): string {
  const attrs = span.attributes ?? {};
  const parts = [
    span.kind,
    span.name,
    String(attrs.agent ?? ''),
    String(attrs.tool ?? ''),
    String(attrs.action ?? ''),
    String(attrs.schemaName ?? ''),
  ];
  return parts.join('|');
}

function isRepetitiveSpan(span: TraceSpan): boolean {
  if (span.kind === 'run' || span.kind === 'stage') return false;
  if (LAYA_NAME_RE.test(span.name)) return false;
  return span.kind === 'routing' || span.kind === 'tool' || span.kind === 'agent' || span.kind === 'queue';
}

export function collectRepetitiveCandidates(
  traces: readonly RunTrace[],
  minOccurrences = 2,
  limit = REPETITIVE_LIMIT
): { candidates: LayaBaselineRepetitiveCandidate[]; totalGroups: number } {
  const threshold = Math.max(2, Math.floor(minOccurrences));
  const groups = new Map<string, RepetitiveAccumulator>();
  traces.forEach((trace, traceIndex) => {
    for (const span of trace.spans) {
      if (!isRepetitiveSpan(span)) continue;
      const signature = signatureOf(span);
      let group = groups.get(signature);
      if (!group) {
        group = { signature, kind: span.kind, name: span.name, occurrences: 0, totalDurationMs: 0, traces: new Set() };
        groups.set(signature, group);
      }
      group.occurrences += 1;
      group.totalDurationMs += spanDurationMs(span) ?? 0;
      group.traces.add(traceIndex);
    }
  });
  const repeated = [...groups.values()]
    .filter((group) => group.occurrences >= threshold)
    .sort((a, b) => b.occurrences - a.occurrences || a.signature.localeCompare(b.signature));
  const candidates = repeated.slice(0, Math.max(0, limit)).map((group) => ({
    signature: group.signature,
    kind: group.kind,
    name: group.name,
    occurrences: group.occurrences,
    totalDurationMs: Math.round(group.totalDurationMs * 100) / 100,
    meanDurationMs: Math.round((group.totalDurationMs / group.occurrences) * 100) / 100,
    traceCount: group.traces.size,
  }));
  return { candidates, totalGroups: repeated.length };
}

function inventorySamplesFor(name: string, decisions: LayaBaselineDecisionCounts): number {
  switch (name) {
    case 'task_classification':
      return decisions.classifiers.total;
    case 'task_urgency':
      return 0;
    case 'execution_complexity':
      return decisions.tiers.total;
    case 'routing_recommendation':
      return decisions.totalClassifiedSpans;
    case 'escalation_requirement':
      return decisions.escalations;
    default:
      return 0;
  }
}

function buildDecisionInventory(decisions: LayaBaselineDecisionCounts): LayaBaselineInventoryEntry[] {
  const coreNames: readonly string[] = DECISION_SCHEMA_NAMES.filter((name) => name !== 'prebus_event_screening');
  const definitions = listDecisionSchemas().filter((schema) => coreNames.includes(schema.name));
  return definitions.map((schema) => {
    const observedSampleCount = inventorySamplesFor(schema.name, decisions);
    return {
      name: schema.name,
      category: schema.category,
      purpose: schema.purpose,
      allowedValues: schema.allowedValues,
      observedSampleCount,
      status: observedSampleCount > 0 ? 'observed' : 'insufficient_data',
      currentMechanism: 'existing_decision_mechanism',
      layaMode: 'shadow_only_candidate',
    };
  });
}

function summarizeResource(snapshot: ResourceSnapshot | undefined): LayaBaselineResourceSummary {
  if (!snapshot) {
    return { captured: false, collectedAt: null, stale: null, backendEpoch: null, host: null, gpu: null, runtime: null };
  }
  const gpu = snapshot.gpu;
  const devices = gpu.devices ?? [];
  const totalVramMb = devices.reduce((sum, device) => sum + (device.totalVramMb ?? 0), 0);
  const freeVramMb = devices.reduce((sum, device) => sum + (device.freeVramMb ?? 0), 0);
  const runtime = snapshot.runtime;
  return {
    captured: true,
    collectedAt: snapshot.collectedAt,
    stale: snapshot.stale,
    backendEpoch: snapshot.backendEpoch ?? null,
    host: {
      cpuModel: snapshot.host.cpuModel,
      logicalCpus: snapshot.host.logicalCpus,
      totalMemoryMb: snapshot.host.totalMemoryMb,
      freeMemoryMb: snapshot.host.freeMemoryMb,
      cpuLoadRatio: snapshot.host.cpuLoadRatio,
      memoryUsedRatio: snapshot.host.memoryUsedRatio,
    },
    gpu: {
      available: gpu.available === true,
      probeStatus: String(gpu.probeStatus),
      deviceCount: devices.length,
      totalVramMb,
      freeVramMb,
    },
    runtime: {
      vramPressure: String(runtime.vramPressure),
      residentModels: (runtime.residentModels ?? []).map((model) => model.name),
      slmEnabled: typeof runtime.slmScheduler?.enabled === 'boolean' ? runtime.slmScheduler.enabled : null,
      activeVoiceSessions: runtime.activeVoiceSessions ?? 0,
    },
  };
}

/** Builds the deterministic Phase 1 baseline report from existing telemetry only. */
export function buildLayaBaselineReport(input: LayaBaselineInput): LayaBaselineReport {
  const traces = input.traces ?? [];
  const spans = traces.flatMap((trace) => trace.spans);
  const sampleCount = spans.length;
  const spanBuckets = collectSpanBuckets(traces);
  const decisions = collectDecisionCounts(spans);
  const repetitive = collectRepetitiveCandidates(traces, input.repetitiveMinOccurrences ?? 2);
  const decisionInventory = buildDecisionInventory(decisions);
  const status: LayaBaselineReport['status'] = sampleCount > 0 ? 'ok' : 'insufficient_data';

  const notes: string[] = [];
  if (status === 'insufficient_data') {
    notes.push('No telemetry spans were supplied; latency and decision metrics are intentionally null/zero.');
  }
  notes.push('Baseline reflects existing telemetry only; no Laya inference was run.');
  notes.push('Decision inventory counts telemetry matching each category; zero means no mapped samples, not zero occurrences.');

  return {
    schemaVersion: LAYA_BASELINE_SCHEMA_VERSION,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    status,
    traceCount: traces.length,
    sampleCount,
    spanBuckets,
    decisions,
    repetitiveCandidates: repetitive.candidates,
    repetitiveCandidateCount: repetitive.totalGroups,
    decisionInventory,
    resource: summarizeResource(input.resource),
    notes,
  };
}

function formatNullable(value: number | null, suffix = ''): string {
  return value === null ? 'n/a' : `${value}${suffix}`;
}

/** Renders a concise Markdown summary of a baseline report for `.pipeline/laya/`. */
export function renderLayaBaselineMarkdown(report: LayaBaselineReport): string {
  const lines: string[] = [];
  lines.push('# Laya Baseline Report');
  lines.push('');
  lines.push(`- Schema version: ${report.schemaVersion}`);
  lines.push(`- Generated at: ${report.generatedAt}`);
  lines.push(`- Status: **${report.status}**`);
  lines.push(`- Traces: ${report.traceCount}`);
  lines.push(`- Samples (spans): ${report.sampleCount}`);
  lines.push('');
  lines.push('## Span latency buckets (ms)');
  lines.push('');
  lines.push('| Bucket | Spans | Traces | p50 | p95 | p99 | max | mean |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const bucket of BUCKETS) {
    const stats = report.spanBuckets[bucket];
    lines.push(
      `| ${bucket} | ${stats.spanCount} | ${stats.tracesWithBucket} | ${formatNullable(stats.latency.p50Ms)} | ${formatNullable(stats.latency.p95Ms)} | ${formatNullable(stats.latency.p99Ms)} | ${formatNullable(stats.latency.maxMs)} | ${formatNullable(stats.latency.meanMs)} |`
    );
  }
  lines.push('');
  lines.push('## Decision inventory');
  lines.push('');
  lines.push('| Category | Schema | Observed samples | Status |');
  lines.push('| --- | --- | ---: | --- |');
  for (const entry of report.decisionInventory) {
    lines.push(`| ${entry.category} | ${entry.name} | ${entry.observedSampleCount} | ${entry.status} |`);
  }
  lines.push('');
  lines.push('## Decision mechanisms observed');
  lines.push('');
  lines.push(`- Classified decision spans: ${report.decisions.totalClassifiedSpans}`);
  lines.push(`- Deterministic: ${report.decisions.deterministic}`);
  lines.push(`- Model-backed (includes Laya spans): ${report.decisions.model}`);
  lines.push(`- Laya spans: ${report.decisions.laya}`);
  lines.push(`- Unclassified: ${report.decisions.unclassified}`);
  lines.push('');
  lines.push('## Repetitive candidates');
  lines.push('');
  if (report.repetitiveCandidates.length === 0) {
    lines.push('No repeated routing/tool/agent/queue signatures were observed.');
  } else {
    lines.push('| Signature | Occurrences | Traces | Mean ms |');
    lines.push('| --- | ---: | ---: | ---: |');
    for (const candidate of report.repetitiveCandidates) {
      lines.push(`| \`${candidate.signature}\` | ${candidate.occurrences} | ${candidate.traceCount} | ${candidate.meanDurationMs} |`);
    }
  }
  lines.push('');
  lines.push('## Resource snapshot');
  lines.push('');
  if (!report.resource.captured) {
    lines.push('No resource snapshot was captured.');
  } else {
    lines.push(`- Captured at: ${report.resource.collectedAt} (stale: ${String(report.resource.stale)})`);
    lines.push(`- GPU available: ${String(report.resource.gpu?.available)} (devices: ${report.resource.gpu?.deviceCount ?? 0})`);
    lines.push(`- VRAM pressure: ${report.resource.runtime?.vramPressure ?? 'unknown'}`);
    lines.push(`- Resident models: ${(report.resource.runtime?.residentModels ?? []).join(', ') || 'none'}`);
  }
  lines.push('');
  lines.push('## Notes');
  lines.push('');
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push('');
  return lines.join('\n');
}

/** Convenience helper used by scripts and tests to print a short baseline summary. */
export function summarizeLayaBaseline(report: LayaBaselineReport): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    status: report.status,
    traces: report.traceCount,
    samples: report.sampleCount,
    slmSpans: report.spanBuckets.slm.spanCount,
    llmSpans: report.spanBuckets.llm.spanCount,
    routingSpans: report.spanBuckets.routing.spanCount,
    slmP50Ms: report.spanBuckets.slm.latency.p50Ms,
    slmP95Ms: report.spanBuckets.slm.latency.p95Ms,
    deterministic: report.decisions.deterministic,
    model: report.decisions.model,
    repetitiveCandidates: report.repetitiveCandidates.length,
    inventoryObserved: report.decisionInventory.filter((entry) => entry.status === 'observed').length,
  };
  return summary;
}
