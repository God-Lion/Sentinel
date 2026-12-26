/**
 * Laya Phase 5 — shadow-mode runner and evaluation metrics.
 *
 * Shadow mode compares Laya's advisory answer with the existing production decision without
 * changing production behaviour. It is OFF unless `PIPELINE_LAYA_SHADOW=1`.
 *
 * Agreement with the existing mechanism is NOT proof of correctness; ECE and FP/FN rates are
 * only computed from explicitly labelled records.
 */
import { performance } from 'node:perf_hooks';
import { currentTraceId, newOtlpTraceId } from '../telemetry/trace_store.js';
import { getResourceSnapshot, type ResourceSnapshot } from '../telemetry/resource_snapshot.js';
import { LayaAdapter, type LayaAdapterResult } from './adapter.js';
import {
  buildDecisionRequest,
  type DecisionSchemaName,
} from './decision_contract.js';
import {
  computeBinaryErrorRates,
  computeExpectedCalibrationError,
  summarizeLatencies,
  type BinaryErrorRates,
  type BinaryLabelSample,
  type CalibrationSample,
  type LatencySummary,
} from './stats.js';

export const MIN_SHADOW_DECISIONS_FOR_CI = 1000;
export const SHADOW_CORRECTNESS_DISCLAIMER =
  'Agreement measures similarity to the existing decision mechanism only; it is not proof of correctness.';

export type LayaShadowOutcome = 'agreement' | 'disagreement' | 'abstention' | 'error';

export interface LayaShadowRecord {
  id: string;
  timestamp: string;
  system: string;
  schemaName: string;
  taskId?: string;
  traceId?: string;
  inputPreview: string;
  production: { value: string | number; confidence?: number };
  laya: {
    status: string;
    value: string | number | null;
    confidence?: number;
    latencyMs: number;
    checkpointId?: string;
    requestId?: string;
    error?: string;
  };
  label?: string | number;
  outcome: LayaShadowOutcome;
  overheadMs: number;
}

export interface LayaShadowObservation {
  system: string;
  schemaName: DecisionSchemaName;
  text: string;
  production: { value: string | number; confidence?: number };
  taskId?: string;
  traceId?: string;
  id?: string;
  label?: string | number;
}

export interface LayaShadowRunnerOptions {
  adapter?: Pick<LayaAdapter, 'decide'>;
  adapterFactory?: () => Pick<LayaAdapter, 'decide'>;
  env?: NodeJS.ProcessEnv;
  clock?: () => number;
  nowMs?: () => number;
  idFactory?: () => string;
  maxLogEntries?: number;
  maxPending?: number;
  positiveValuesBySystem?: Record<string, readonly (string | number)[]>;
  bins?: number;
}

export interface LayaShadowMetricsSnapshot {
  counts: {
    total: number;
    agreement: number;
    disagreement: number;
    abstention: number;
    error: number;
    labeled: number;
    dropped: number;
    skipped: number;
    comparable: number;
    bySystem: Record<string, { total: number; agreement: number; disagreement: number; abstention: number; error: number }>;
  };
  agreementRate: number | null;
  agreementRateOfTotal: number | null;
  abstentionRate: number | null;
  errorRate: number | null;
  latency: LatencySummary;
  overhead: LatencySummary;
  ece: { ece: number | null; bins: number; samples: number; labeledAccepted: number; note: string };
  errorRates: Record<string, BinaryErrorRates>;
  insufficientSamplesForCi: boolean;
  minimumSamplesForCi: number;
  correctnessDisclaimer: string;
  resourceSnapshot?: {
    capturedAt: number;
    stale: boolean;
    gpuAvailable: boolean;
    vramPressure: string;
  } | null;
}

const DEFAULT_POSITIVE_VALUES: Record<string, readonly (string | number)[]> = {
  task_classification: ['human review'],
  task_urgency: [3, 4],
  execution_complexity: ['complex'],
  routing_recommendation: ['human review', 'multi-agent workflow'],
  escalation_requirement: ['escalate to a reasoning model', 'request human review'],
  intent_classifier: ['human review'],
  semantic_router: ['human review', 'multi-agent workflow'],
  cortex_decide_tier: ['escalate to a reasoning model', 'request human review'],
};

const DEFAULT_MAX_LOG_ENTRIES = 500;
const DEFAULT_MAX_PENDING = 32;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? round4(numerator / denominator) : null;
}

function previewOf(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= 160 ? clean : `${clean.slice(0, 157)}...`;
}

/** Classifies one comparison. Abstention and error are never folded into agreement. */
export function classifyShadowOutcome(
  productionValue: string | number,
  layaStatus: string,
  layaValue: string | number | null
): LayaShadowOutcome {
  if (layaStatus === 'abstention') return 'abstention';
  if (layaStatus !== 'accepted' || layaValue === null || layaValue === undefined) return 'error';
  return String(layaValue) === String(productionValue) ? 'agreement' : 'disagreement';
}

export function isLayaShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PIPELINE_LAYA_SHADOW?.trim() === '1';
}

function positiveValuesFor(
  record: Pick<LayaShadowRecord, 'system' | 'schemaName'>,
  overrides: { bySystem?: Record<string, readonly (string | number)[]>; bySchema?: Record<string, readonly (string | number)[]> } = {}
): readonly (string | number)[] {
  const fromSystem = overrides.bySystem?.[record.system] ?? DEFAULT_POSITIVE_VALUES[record.system];
  if (fromSystem) return fromSystem;
  const fromSchema = overrides.bySchema?.[record.schemaName] ?? DEFAULT_POSITIVE_VALUES[record.schemaName];
  return fromSchema ?? [];
}

function labeledAcceptedRecords(records: readonly LayaShadowRecord[]): LayaShadowRecord[] {
  return records.filter(
    (record) => record.label !== undefined && (record.outcome === 'agreement' || record.outcome === 'disagreement')
  );
}

function computeEce(records: readonly LayaShadowRecord[], bins: number): LayaShadowMetricsSnapshot['ece'] {
  const labeledAccepted = labeledAcceptedRecords(records);
  const samples: CalibrationSample[] = [];
  for (const record of labeledAccepted) {
    const confidence = record.laya.confidence;
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || record.laya.value === null) continue;
    samples.push({ confidence, correct: String(record.laya.value) === String(record.label) });
  }
  const result = computeExpectedCalibrationError(samples, bins);
  return {
    ece: result.ece,
    bins: result.bins,
    samples: result.samples,
    labeledAccepted: labeledAccepted.length,
    note: 'ECE uses only labelled records where Laya returned an accepted decision with a confidence value.',
  };
}

function computeErrorRatesBySystem(
  records: readonly LayaShadowRecord[],
  overrides: { bySystem?: Record<string, readonly (string | number)[]>; bySchema?: Record<string, readonly (string | number)[]> }
): Record<string, BinaryErrorRates> {
  const grouped = new Map<string, { samples: BinaryLabelSample[]; positives: readonly (string | number)[] }>();
  for (const record of labeledAcceptedRecords(records)) {
    if (record.laya.value === null) continue;
    let group = grouped.get(record.system);
    if (!group) {
      group = { samples: [], positives: positiveValuesFor(record, overrides) };
      grouped.set(record.system, group);
    }
    group.samples.push({ predicted: record.laya.value, label: record.label as string | number });
  }
  const out: Record<string, BinaryErrorRates> = {};
  for (const [system, group] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out[system] = computeBinaryErrorRates(group.samples, group.positives);
  }
  return out;
}

export interface EvaluateShadowMetricsOptions {
  positiveValuesBySystem?: Record<string, readonly (string | number)[]>;
  positiveValuesBySchema?: Record<string, readonly (string | number)[]>;
  bins?: number;
  dropped?: number;
  skipped?: number;
  includeResource?: boolean;
  resource?: ResourceSnapshot;
}

/** Aggregates shadow records into honest rates and quantiles (no fabricated values on empty input). */
export function evaluateShadowMetrics(
  records: readonly LayaShadowRecord[],
  options: EvaluateShadowMetricsOptions = {}
): LayaShadowMetricsSnapshot {
  const counts = {
    total: records.length,
    agreement: 0,
    disagreement: 0,
    abstention: 0,
    error: 0,
    labeled: 0,
    dropped: options.dropped ?? 0,
    skipped: options.skipped ?? 0,
    comparable: 0,
    bySystem: {} as Record<string, { total: number; agreement: number; disagreement: number; abstention: number; error: number }>,
  };
  for (const record of records) {
    counts[record.outcome] += 1;
    if (record.label !== undefined) counts.labeled += 1;
    if (record.outcome === 'agreement' || record.outcome === 'disagreement') counts.comparable += 1;
    const system = counts.bySystem[record.system] ?? { total: 0, agreement: 0, disagreement: 0, abstention: 0, error: 0 };
    system.total += 1;
    system[record.outcome] += 1;
    counts.bySystem[record.system] = system;
  }
  const latencies = records.map((record) => record.laya.latencyMs);
  const overheads = records.map((record) => record.overheadMs);
  const metrics: LayaShadowMetricsSnapshot = {
    counts,
    agreementRate: rate(counts.agreement, counts.comparable),
    agreementRateOfTotal: rate(counts.agreement, counts.total),
    abstentionRate: rate(counts.abstention, counts.total),
    errorRate: rate(counts.error, counts.total),
    latency: summarizeLatencies(latencies),
    overhead: summarizeLatencies(overheads),
    ece: computeEce(records, options.bins ?? 10),
    errorRates: computeErrorRatesBySystem(records, {
      bySystem: options.positiveValuesBySystem,
      bySchema: options.positiveValuesBySchema,
    }),
    insufficientSamplesForCi: records.length < MIN_SHADOW_DECISIONS_FOR_CI,
    minimumSamplesForCi: MIN_SHADOW_DECISIONS_FOR_CI,
    correctnessDisclaimer: SHADOW_CORRECTNESS_DISCLAIMER,
  };
  if (options.includeResource) {
    const snapshot = options.resource ?? getResourceSnapshot();
    metrics.resourceSnapshot = snapshot
      ? {
          capturedAt: snapshot.collectedAt,
          stale: snapshot.stale,
          gpuAvailable: snapshot.gpu.available === true,
          vramPressure: String(snapshot.runtime.vramPressure),
        }
      : null;
  }
  return metrics;
}

function extractLayaFields(result: LayaAdapterResult): Pick<LayaShadowRecord['laya'], 'status' | 'value' | 'confidence' | 'latencyMs' | 'checkpointId' | 'requestId' | 'error'> {
  const decision = result.decision;
  const value = result.status === 'abstention' ? null : (decision?.selectedDecision ?? null);
  return {
    status: result.status,
    value: value as string | number | null,
    latencyMs: result.latencyMs,
    ...(result.confidence !== undefined ? { confidence: result.confidence } : {}),
    ...(decision?.checkpoint ? { checkpointId: `${decision.checkpoint.modelId}@${decision.checkpoint.revision}` } : {}),
    ...(result.requestId ? { requestId: result.requestId } : {}),
    ...(result.ok ? {} : { error: result.error.slice(0, 300) }),
  };
}

function toShadowRecord(
  observation: LayaShadowObservation,
  result: LayaAdapterResult,
  meta: { id: string; timestamp: string; traceId: string; overheadMs: number }
): LayaShadowRecord {
  const laya = extractLayaFields(result);
  const outcome = classifyShadowOutcome(observation.production.value, laya.status, laya.value);
  return {
    id: meta.id,
    timestamp: meta.timestamp,
    system: observation.system,
    schemaName: observation.schemaName,
    ...(observation.taskId ? { taskId: observation.taskId } : {}),
    traceId: meta.traceId,
    inputPreview: previewOf(observation.text),
    production: { ...observation.production },
    laya,
    ...(observation.label !== undefined ? { label: observation.label } : {}),
    outcome,
    overheadMs: meta.overheadMs,
  };
}

export class LayaShadowRunner {
  private readonly env: NodeJS.ProcessEnv;
  private readonly clock: () => number;
  private readonly nowMs: () => number;
  private readonly idFactory: () => string;
  private readonly maxLogEntries: number;
  private readonly maxPending: number;
  private readonly positiveValuesBySystem?: Record<string, readonly (string | number)[]>;
  private readonly bins?: number;
  private adapter?: Pick<LayaAdapter, 'decide'>;
  private readonly adapterFactory?: () => Pick<LayaAdapter, 'decide'>;
  private readonly log: LayaShadowRecord[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private dropped = 0;
  private skipped = 0;
  private pending = 0;

  constructor(options: LayaShadowRunnerOptions = {}) {
    this.env = options.env ?? process.env;
    this.clock = options.clock ?? Date.now;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.idFactory = options.idFactory ?? (() => newOtlpTraceId());
    this.maxLogEntries = Math.max(1, options.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES);
    this.maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
    this.positiveValuesBySystem = options.positiveValuesBySystem;
    this.bins = options.bins;
    this.adapter = options.adapter;
    this.adapterFactory = options.adapterFactory;
  }

  /** Applies an injected adapter (also used by tests and hook wiring). */
  setAdapter(adapter: Pick<LayaAdapter, 'decide'> | undefined): void {
    this.adapter = adapter;
  }

  isEnabled(): boolean {
    return isLayaShadowEnabled(this.env);
  }

  private resolveAdapter(): Pick<LayaAdapter, 'decide'> {
    if (this.adapter) return this.adapter;
    if (this.adapterFactory) {
      this.adapter = this.adapterFactory();
      return this.adapter;
    }
    this.adapter = new LayaAdapter({ env: this.env });
    return this.adapter;
  }

  private appendRecord(record: LayaShadowRecord): void {
    this.log.push(record);
    while (this.log.length > this.maxLogEntries) this.log.shift();
  }

  private buildRequest(observation: LayaShadowObservation): ReturnType<typeof buildDecisionRequest> {
    const traceId = observation.traceId ?? currentTraceId() ?? newOtlpTraceId();
    return buildDecisionRequest({
      schemaName: observation.schemaName,
      taskId: observation.taskId ?? `${observation.system}:${observation.id ?? this.idFactory()}`,
      text: observation.text,
      traceId,
      payload: { productionValue: observation.production.value, productionSystem: observation.system },
    });
  }

  /** Awaits one shadow decision. Never throws; returns `undefined` when disabled, skipped or errored. */
  async observe(observation: LayaShadowObservation): Promise<LayaShadowRecord | undefined> {
    if (!this.isEnabled()) return undefined;
    if (!observation.text.trim()) {
      this.skipped += 1;
      return undefined;
    }
    const started = this.nowMs();
    let request: ReturnType<typeof buildDecisionRequest>;
    try {
      request = this.buildRequest(observation);
    } catch {
      this.skipped += 1;
      return undefined;
    }
    let result: LayaAdapterResult;
    try {
      result = await this.resolveAdapter().decide(request);
    } catch {
      this.skipped += 1;
      return undefined;
    }
    const record = toShadowRecord(observation, result, {
      id: observation.id ?? this.idFactory(),
      timestamp: new Date(this.clock()).toISOString(),
      traceId: request.traceId ?? currentTraceId() ?? newOtlpTraceId(),
      overheadMs: Math.max(0, this.nowMs() - started),
    });
    this.appendRecord(record);
    return record;
  }

  /**
   * Fire-and-forget shadow submission used by production hooks.
   * Returns immediately; never throws; bounded by `maxPending` (excess observations are dropped).
   */
  schedule(observation: LayaShadowObservation): boolean {
    try {
      if (!this.isEnabled()) return false;
      if (!observation.text.trim()) {
        this.skipped += 1;
        return false;
      }
      if (this.pending >= this.maxPending) {
        this.dropped += 1;
        return false;
      }
      const started = this.nowMs();
      const request = this.buildRequest(observation);
      const id = observation.id ?? this.idFactory();
      const traceId = request.traceId ?? newOtlpTraceId();
      const overheadMs = Math.max(0, this.nowMs() - started);
      this.pending += 1;
      const task = Promise.resolve()
        .then(async () => {
          let result: LayaAdapterResult | undefined;
          try {
            result = await this.resolveAdapter().decide(request);
          } catch {
            result = undefined;
          }
          if (!result) return;
          this.appendRecord(
            toShadowRecord(observation, result, {
              id,
              timestamp: new Date(this.clock()).toISOString(),
              traceId,
              overheadMs,
            })
          );
        })
        .catch(() => {
          // Fire-and-forget: shadow failures are swallowed by design.
        })
        .finally(() => {
          this.pending -= 1;
          this.inFlight.delete(task);
        });
      this.inFlight.add(task);
      return true;
    } catch {
      return false;
    }
  }

  /** Waits for all scheduled shadow work currently in flight (used by tests and graceful shutdown). */
  async flush(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  recordsSnapshot(): LayaShadowRecord[] {
    return [...this.log];
  }

  getMetrics(options: EvaluateShadowMetricsOptions = {}): LayaShadowMetricsSnapshot {
    return evaluateShadowMetrics(this.log, {
      ...options,
      positiveValuesBySystem: options.positiveValuesBySystem ?? this.positiveValuesBySystem,
      bins: options.bins ?? this.bins,
      dropped: options.dropped ?? this.dropped,
      skipped: options.skipped ?? this.skipped,
    });
  }

  stats(): { pending: number; dropped: number; skipped: number; logSize: number } {
    return { pending: this.pending, dropped: this.dropped, skipped: this.skipped, logSize: this.log.length };
  }

  reset(): void {
    this.log.length = 0;
    this.dropped = 0;
    this.skipped = 0;
  }
}

const globalRunner = new LayaShadowRunner();

/** Returns the process-wide shadow runner reading `PIPELINE_LAYA_SHADOW` at call time. */
export function getLayaShadowRunner(): LayaShadowRunner {
  return globalRunner;
}

/** Injects the adapter used by the global shadow runner (tests, or explicit wiring). */
export function setLayaShadowAdapter(adapter: Pick<LayaAdapter, 'decide'> | undefined): void {
  globalRunner.setAdapter(adapter);
}

/**
 * Production hook entry point: cheap synchronous guard first, then fire-and-forget scheduling.
 * Returns `false` when shadow mode is disabled or the observation was dropped.
 */
export function scheduleLayaShadow(observation: LayaShadowObservation): boolean {
  try {
    if (!isLayaShadowEnabled(process.env)) return false;
    return globalRunner.schedule(observation);
  } catch {
    return false;
  }
}

export async function flushLayaShadow(): Promise<void> {
  await globalRunner.flush();
}

export function getLayaShadowMetrics(options: EvaluateShadowMetricsOptions = {}): LayaShadowMetricsSnapshot {
  return globalRunner.getMetrics(options);
}

/** Clears the shared runner log/counters and removes any injected adapter. */
export function resetLayaShadowForTesting(): void {
  globalRunner.setAdapter(undefined);
  globalRunner.reset();
}

export interface ShadowFixtureRecord {
  id?: string;
  timestamp?: string;
  system: string;
  schemaName: string;
  text?: string;
  production: { value: string | number; confidence?: number };
  laya: {
    status: string;
    value?: string | number | null;
    confidence?: number;
    latencyMs?: number;
    checkpointId?: string;
    error?: string;
  };
  label?: string | number;
  overheadMs?: number;
}

/** Parses one fixture JSONL record into a shadow record with a derived outcome. */
export function shadowRecordFromFixture(raw: ShadowFixtureRecord, index = 0): LayaShadowRecord {
  const value = raw.laya.value ?? null;
  const outcome = classifyShadowOutcome(raw.production.value, raw.laya.status, value);
  return {
    id: raw.id ?? `fixture-${index}`,
    timestamp: raw.timestamp ?? new Date(0).toISOString(),
    system: raw.system,
    schemaName: raw.schemaName,
    inputPreview: previewOf(raw.text ?? ''),
    production: { ...raw.production },
    laya: {
      status: raw.laya.status,
      value,
      ...(raw.laya.confidence !== undefined ? { confidence: raw.laya.confidence } : {}),
      latencyMs: raw.laya.latencyMs ?? 0,
      ...(raw.laya.checkpointId ? { checkpointId: raw.laya.checkpointId } : {}),
      ...(raw.laya.error ? { error: raw.laya.error } : {}),
    },
    ...(raw.label !== undefined ? { label: raw.label } : {}),
    outcome,
    overheadMs: raw.overheadMs ?? 0,
  };
}
