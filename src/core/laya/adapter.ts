/**
 * Laya decision adapter (Phase 4).
 *
 * The adapter is the only production component that talks to the Laya service for general
 * decisions. It validates the request, enforces a loopback endpoint by default, calls the
 * service with a bounded timeout, strictly validates the response contract, attaches trace
 * identifiers, and records telemetry.
 *
 * Failure policy: every non-accepted outcome returns `fallback: 'existing_decision_mechanism'`.
 * A failed, abstained, ambiguous or malformed Laya result is NEVER converted into permission.
 */
import { currentTraceId, newOtlpTraceId, runTraceCollector } from '../telemetry/trace_store.js';
import {
  DECISION_SCHEMAS,
  buildDecisionRequest,
  getDecisionConfidence,
  isAbstention,
  isAmbiguous,
  validateDecisionRequest,
  validateDecisionResponse,
  type DecisionContractErrorCode,
  type DecisionSchemaName,
  type LayaDecisionRequest,
  type LayaDecisionResponse,
} from './decision_contract.js';
import { summarizeLatencies, type LatencySummary } from './stats.js';

export const DEFAULT_LAYA_DECIDE_URL = 'http://127.0.0.1:8090/decide';
const DEFAULT_LAYA_TIMEOUT_MS = 2000;
const MAX_METRIC_SAMPLES = 512;

export type LayaFailureStatus =
  | 'service_unavailable'
  | 'model_not_loaded'
  | 'invalid_schema'
  | 'malformed_request'
  | 'timeout'
  | 'gpu_oom'
  | 'invalid_output'
  | 'unsupported_input'
  | 'abstention'
  | 'ambiguous'
  | 'unknown_category';

export const LAYA_FAILURE_STATUSES: readonly LayaFailureStatus[] = [
  'service_unavailable',
  'model_not_loaded',
  'invalid_schema',
  'malformed_request',
  'timeout',
  'gpu_oom',
  'invalid_output',
  'unsupported_input',
  'abstention',
  'ambiguous',
  'unknown_category',
];

export type LayaFallback = 'existing_decision_mechanism';

interface LayaResultCommon {
  /** Always false: a model answer is never an authorization. */
  authoritative: false;
  /** Always false: protected actions still require existing policy/approval gates. */
  authorized: false;
  recommendationOnly: true;
  traceId: string;
  schemaName?: string;
  schemaVersion?: string;
  requestId?: string;
  taskId?: string;
  latencyMs: number;
  httpStatus?: number;
  confidence?: number;
}

export interface LayaAdapterSuccess extends LayaResultCommon {
  ok: true;
  status: 'accepted';
  fallback: null;
  admittedByAdapter: true;
  decision: LayaDecisionResponse;
  schemaName: string;
  schemaVersion: string;
  requestId: string;
  taskId: string;
  httpStatus: number;
}

export interface LayaAdapterFailure extends LayaResultCommon {
  ok: false;
  status: LayaFailureStatus;
  fallback: LayaFallback;
  error: string;
  issues?: string[];
  /** Present for validated abstention / ambiguity outcomes so callers can inspect the answer. */
  decision?: LayaDecisionResponse;
}

export type LayaAdapterResult = LayaAdapterSuccess | LayaAdapterFailure;

export interface LayaAdapterOptions {
  url?: string;
  allowRemote?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  clock?: () => number;
  /** Top-two probability margin below which a prediction is treated as ambiguous (default 0.05). */
  marginThreshold?: number;
}

export interface LayaAdapterMetricsSnapshot {
  total: number;
  accepted: number;
  failures: number;
  byStatus: Record<string, number>;
  abstentionRate: number | null;
  failureRate: number | null;
  averageLatencyMs: number | null;
  latency: LatencySummary;
  latencyWindowSize: number;
  maxSamples: number;
  lastStatus: string | null;
}

/** Bounded in-memory adapter metrics (exact counters + a ring window for latency quantiles). */
export class LayaAdapterMetrics {
  private total = 0;
  private readonly counts = new Map<string, number>();
  private samples: Array<{ latencyMs: number }> = [];
  private lastStatus: string | null = null;

  record(status: string, latencyMs: number): void {
    this.total += 1;
    this.counts.set(status, (this.counts.get(status) ?? 0) + 1);
    this.lastStatus = status;
    this.samples.push({ latencyMs: Math.max(0, latencyMs) });
    if (this.samples.length > MAX_METRIC_SAMPLES) {
      this.samples = this.samples.slice(-MAX_METRIC_SAMPLES);
    }
  }

  snapshot(): LayaAdapterMetricsSnapshot {
    const byStatus: Record<string, number> = {};
    for (const [status, count] of [...this.counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      byStatus[status] = count;
    }
    const accepted = this.counts.get('accepted') ?? 0;
    const abstentions = this.counts.get('abstention') ?? 0;
    const failures = this.total - accepted;
    const latencyValues = this.samples.map((sample) => sample.latencyMs);
    const average = latencyValues.length > 0 ? latencyValues.reduce((sum, value) => sum + value, 0) / latencyValues.length : null;
    return {
      total: this.total,
      accepted,
      failures,
      byStatus,
      abstentionRate: this.total > 0 ? roundRate(abstentions / this.total) : null,
      failureRate: this.total > 0 ? roundRate(failures / this.total) : null,
      averageLatencyMs: average === null ? null : Math.round(average * 100) / 100,
      latency: summarizeLatencies(latencyValues),
      latencyWindowSize: latencyValues.length,
      maxSamples: MAX_METRIC_SAMPLES,
      lastStatus: this.lastStatus,
    };
  }

  reset(): void {
    this.total = 0;
    this.counts.clear();
    this.samples = [];
    this.lastStatus = null;
  }
}

function roundRate(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export const layaAdapterMetrics = new LayaAdapterMetrics();

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isLayaDecideEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PIPELINE_LAYA_DECIDE_ENABLED?.trim() === '1';
}

function resolveTimeoutMs(explicit: number | undefined, env: NodeJS.ProcessEnv): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit;
  const parsed = Number(env.PIPELINE_LAYA_TIMEOUT_MS?.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LAYA_TIMEOUT_MS;
}

function resolveEndpoint(
  explicitUrl: string | undefined,
  env: NodeJS.ProcessEnv,
  allowRemote: boolean
): { ok: true; url: string } | { ok: false; error: string } {
  const configured = explicitUrl ?? env.PIPELINE_LAYA_DECIDE_URL ?? env.PIPELINE_LAYA_URL;
  const url = configured?.trim() || DEFAULT_LAYA_DECIDE_URL;
  if (!allowRemote && !isLoopbackUrl(url)) {
    return { ok: false, error: 'Laya endpoint must be loopback unless allowRemote is true (fail-closed)' };
  }
  if (!isLoopbackUrl(url) && !/^https?:\/\//i.test(url)) {
    return { ok: false, error: 'Laya endpoint must be an http(s) URL' };
  }
  return { ok: true, url };
}

const SERVICE_ERROR_CODES = new Set<string>([
  'service_unavailable',
  'model_not_loaded',
  'invalid_schema',
  'malformed_request',
  'timeout',
  'gpu_oom',
  'invalid_output',
  'unsupported_input',
  'unknown_category',
]);

interface ServiceErrorInfo {
  code?: string;
  message?: string;
}

function extractServiceError(bodyText: string): ServiceErrorInfo {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = parsed?.error;
    if (typeof err === 'string') {
      const message = typeof parsed.message === 'string' ? parsed.message : undefined;
      return { code: err, ...(message ? { message } : {}) };
    }
    if (err && typeof err === 'object') {
      const record = err as Record<string, unknown>;
      const code = typeof record.code === 'string' ? record.code : undefined;
      const message = typeof record.message === 'string' ? record.message : undefined;
      return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
    }
    if (typeof parsed?.code === 'string') {
      const message = typeof parsed.message === 'string' ? parsed.message : undefined;
      return { code: parsed.code, ...(message ? { message } : {}) };
    }
  } catch {
    // Non-JSON error body: handled by HTTP status mapping below.
  }
  return {};
}

function statusForHttpError(httpStatus: number, info: ServiceErrorInfo): LayaFailureStatus {
  if (info.code && SERVICE_ERROR_CODES.has(info.code)) return info.code as LayaFailureStatus;
  if (httpStatus === 408 || httpStatus === 504) return 'timeout';
  if (httpStatus === 503) return 'model_not_loaded';
  if (httpStatus === 507) return 'gpu_oom';
  if (httpStatus === 400 || httpStatus === 422) return 'malformed_request';
  return 'service_unavailable';
}

function statusForContractCode(code: DecisionContractErrorCode): LayaFailureStatus {
  return code;
}

function resolveTraceIdForRequest(rawRequest: unknown): string {
  if (rawRequest && typeof rawRequest === 'object') {
    const candidate = (rawRequest as Record<string, unknown>).traceId;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return currentTraceId() ?? newOtlpTraceId();
}

function extractRequestIds(rawRequest: unknown): { requestId?: string; taskId?: string; schemaName?: string } {
  if (!rawRequest || typeof rawRequest !== 'object') return {};
  const record = rawRequest as Record<string, unknown>;
  return {
    ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
    ...(typeof record.taskId === 'string' ? { taskId: record.taskId } : {}),
    ...(typeof record.schemaName === 'string' ? { schemaName: record.schemaName } : {}),
  };
}

interface RawCallSuccess {
  kind: 'response';
  httpStatus: number;
  bodyText: string;
}
interface RawCallTimeout {
  kind: 'timeout';
  error: string;
}
interface RawCallNetworkError {
  kind: 'network_error';
  error: string;
}
type RawCallOutcome = RawCallSuccess | RawCallTimeout | RawCallNetworkError;

function describeFetchError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError' || /aborted|timeout/i.test(err.message);
}

export class LayaAdapter {
  private readonly endpoint: { ok: true; url: string } | { ok: false; error: string };
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  private readonly allowRemote: boolean;
  private readonly marginThreshold: number;

  constructor(options: LayaAdapterOptions = {}) {
    const env = options.env ?? process.env;
    this.allowRemote = options.allowRemote === true;
    this.endpoint = resolveEndpoint(options.url, env, this.allowRemote);
    this.timeoutMs = resolveTimeoutMs(options.timeoutMs, env);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.clock ?? Date.now;
    this.marginThreshold = options.marginThreshold ?? 0.05;
  }

  get endpointUrl(): string | undefined {
    return this.endpoint.ok ? this.endpoint.url : undefined;
  }

  get isLoopbackOnly(): boolean {
    return !this.allowRemote;
  }

  /** Calls Laya for one versioned decision request. Never throws; failures return a fallback result. */
  async decide(rawRequest: unknown, options: { signal?: AbortSignal } = {}): Promise<LayaAdapterResult> {
    const started = this.clock();
    const traceId = resolveTraceIdForRequest(rawRequest);
    let result: LayaAdapterResult;
    try {
      result = await this.evaluate(rawRequest, traceId, started, options);
    } catch (err) {
      result = this.failure(started, traceId, {
        status: 'service_unavailable',
        error: `Laya adapter error: ${describeFetchError(err)}`,
        ...extractRequestIds(rawRequest),
      });
    }
    this.recordTelemetry(result, started);
    return result;
  }

  private elapsed(started: number): number {
    return Math.max(0, this.clock() - started);
  }

  private failure(
    started: number,
    traceId: string,
    input: Omit<LayaAdapterFailure, 'ok' | 'fallback' | 'authoritative' | 'authorized' | 'recommendationOnly' | 'traceId' | 'latencyMs'>
  ): LayaAdapterFailure {
    return {
      ok: false,
      fallback: 'existing_decision_mechanism',
      authoritative: false,
      authorized: false,
      recommendationOnly: true,
      traceId,
      latencyMs: this.elapsed(started),
      ...input,
    };
  }

  private async evaluate(
    rawRequest: unknown,
    traceId: string,
    started: number,
    options: { signal?: AbortSignal }
  ): Promise<LayaAdapterResult> {
    const validation = validateDecisionRequest(rawRequest);
    const requestIds = extractRequestIds(rawRequest);
    if (!validation.ok) {
      return this.failure(started, traceId, {
        status: statusForContractCode(validation.code),
        error: validation.error,
        ...(validation.issues.length > 0 ? { issues: validation.issues } : {}),
        ...(requestIds.requestId ? { requestId: requestIds.requestId } : {}),
        ...(requestIds.taskId ? { taskId: requestIds.taskId } : {}),
        ...(requestIds.schemaName ? { schemaName: requestIds.schemaName } : {}),
      });
    }
    if (!this.endpoint.ok) {
      return this.failure(started, traceId, {
        status: 'service_unavailable',
        error: this.endpoint.error,
        requestId: validation.request.requestId,
        taskId: validation.request.taskId,
        schemaName: validation.request.schemaName,
        schemaVersion: validation.request.schemaVersion,
      });
    }
    const outcome = await this.performRequest(this.endpoint.url, validation.request, traceId, options.signal);
    return this.interpretOutcome(validation.request, traceId, started, outcome);
  }

  private async performRequest(
    url: string,
    request: LayaDecisionRequest,
    traceId: string,
    callerSignal?: AbortSignal
  ): Promise<RawCallOutcome> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timer.unref?.();
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        return { kind: 'timeout', error: 'Laya request aborted by caller' };
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-laya-trace-id': traceId },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      const bodyText = await response.text();
      return { kind: 'response', httpStatus: response.status, bodyText };
    } catch (err) {
      if (timedOut) return { kind: 'timeout', error: `Laya inference timed out after ${this.timeoutMs} ms` };
      if (callerSignal?.aborted || isAbortOrTimeoutError(err)) {
        return { kind: 'timeout', error: `Laya request aborted/timed out: ${describeFetchError(err)}` };
      }
      return { kind: 'network_error', error: describeFetchError(err) };
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private interpretOutcome(
    request: LayaDecisionRequest,
    traceId: string,
    started: number,
    outcome: RawCallOutcome
  ): LayaAdapterResult {
    const base = {
      requestId: request.requestId,
      taskId: request.taskId,
      schemaName: request.schemaName,
      schemaVersion: request.schemaVersion,
    };
    if (outcome.kind === 'timeout') {
      return this.failure(started, traceId, { ...base, status: 'timeout', error: outcome.error });
    }
    if (outcome.kind === 'network_error') {
      return this.failure(started, traceId, { ...base, status: 'service_unavailable', error: outcome.error });
    }
    if (outcome.httpStatus < 200 || outcome.httpStatus >= 300) {
      const info = extractServiceError(outcome.bodyText);
      const status = statusForHttpError(outcome.httpStatus, info);
      const detail = info.message?.slice(0, 300);
      return this.failure(started, traceId, {
        ...base,
        status,
        httpStatus: outcome.httpStatus,
        error: detail || `Laya service returned HTTP ${outcome.httpStatus}${info.code ? ` (${info.code})` : ''}`,
      });
    }
    return this.interpretSuccessBody(request, traceId, started, outcome);
  }

  private interpretSuccessBody(
    request: LayaDecisionRequest,
    traceId: string,
    started: number,
    outcome: RawCallSuccess
  ): LayaAdapterResult {
    const base = {
      requestId: request.requestId,
      taskId: request.taskId,
      schemaName: request.schemaName,
      schemaVersion: request.schemaVersion,
      httpStatus: outcome.httpStatus,
    };
    let raw: unknown;
    try {
      raw = JSON.parse(outcome.bodyText);
    } catch {
      return this.failure(started, traceId, { ...base, status: 'invalid_output', error: 'Laya service returned malformed JSON' });
    }
    const validated = validateDecisionResponse(request.schemaName, raw, {
      expectedRequestId: request.requestId,
      expectedTaskId: request.taskId,
    });
    if (!validated.ok) {
      return this.failure(started, traceId, {
        ...base,
        status: statusForContractCode(validated.code),
        error: validated.error,
        ...(validated.issues.length > 0 ? { issues: validated.issues } : {}),
      });
    }
    const response = validated.response;
    const confidence = getDecisionConfidence(response);
    const responseTraceId = response.traceId ?? traceId;
    if (isAbstention(response)) {
      return this.failure(started, traceId, {
        ...base,
        status: 'abstention',
        error: response.abstention.reason?.trim() || 'Laya abstained from deciding',
        decision: response,
        ...(confidence !== undefined ? { confidence } : {}),
      });
    }
    if (isAmbiguous(response, { marginThreshold: this.marginThreshold })) {
      return this.failure(started, traceId, {
        ...base,
        status: 'ambiguous',
        error: 'Laya prediction is ambiguous; deeper reasoning or review is required',
        decision: response,
        ...(confidence !== undefined ? { confidence } : {}),
      });
    }
    return {
      ok: true,
      status: 'accepted',
      fallback: null,
      admittedByAdapter: true,
      authoritative: false,
      authorized: false,
      recommendationOnly: true,
      traceId: responseTraceId,
      requestId: request.requestId,
      taskId: request.taskId,
      schemaName: request.schemaName,
      schemaVersion: request.schemaVersion,
      decision: response,
      ...(confidence !== undefined ? { confidence } : {}),
      latencyMs: this.elapsed(started),
      httpStatus: outcome.httpStatus,
    };
  }

  private recordTelemetry(result: LayaAdapterResult, started: number): void {
    try {
      layaAdapterMetrics.record(result.status, result.latencyMs);
      const checkpoint = result.decision?.checkpoint;
      runTraceCollector.recordSpan(result.traceId, {
        name: 'laya:decide',
        kind: 'routing',
        startMs: started,
        endMs: started + result.latencyMs,
        durationMs: result.latencyMs,
        status: result.ok ? 'completed' : 'failed',
        attributes: {
          outcome: result.status,
          accepted: result.ok,
          fallback: result.fallback ?? 'none',
          authorized: false,
          authoritative: false,
          schemaName: result.schemaName ?? 'unknown',
          schemaVersion: result.schemaVersion ?? 'unknown',
          requestId: result.requestId ?? 'unknown',
          taskId: result.taskId ?? 'unknown',
          ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
          ...(result.confidence !== undefined ? { confidence: result.confidence } : {}),
          ...(checkpoint ? { checkpoint: `${checkpoint.modelId}@${checkpoint.revision}` } : {}),
          ...(result.decision ? { predictionSetSize: result.decision.predictionSet?.length ?? 0 } : {}),
        },
      });
    } catch {
      // Telemetry must never alter adapter behavior.
    }
  }
}

export function createLayaAdapter(options: LayaAdapterOptions = {}): LayaAdapter {
  return new LayaAdapter(options);
}

/** Builds an adapter from env only when `PIPELINE_LAYA_DECIDE_ENABLED=1` (off by default). */
export function createLayaAdapterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Omit<LayaAdapterOptions, 'env'> = {}
): LayaAdapter | undefined {
  if (!isLayaDecideEnabled(env)) return undefined;
  return new LayaAdapter({ ...overrides, env });
}

/** Convenience builder for callers that already know the schema name. */
export function buildLayaRequest(input: {
  schemaName: DecisionSchemaName;
  taskId: string;
  text: string;
  requestId?: string;
  traceId?: string;
  correlationId?: string;
  payload?: Record<string, unknown>;
  context?: Record<string, unknown>;
  timestamp?: string;
}): LayaDecisionRequest {
  if (!DECISION_SCHEMAS[input.schemaName]) throw new Error(`Unknown decision schema "${String(input.schemaName)}"`);
  return buildDecisionRequest(input);
}
