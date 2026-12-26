import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DECISION_SCHEMAS,
  DECISION_SCHEMA_NAMES,
  DECISION_SCHEMA_VERSION,
  buildDecisionRequest,
  getDecisionConfidence,
  getDecisionSchema,
  isAbstention,
  isAmbiguous,
  listDecisionSchemas,
  validateDecisionRequest,
  validateDecisionResponse,
  type LayaDecisionRequest,
} from '../src/core/laya/decision_contract.js';
import {
  DEFAULT_LAYA_DECIDE_URL,
  LayaAdapter,
  createLayaAdapterFromEnv,
  isLayaDecideEnabled,
  isLoopbackUrl,
  layaAdapterMetrics,
  type LayaAdapterResult,
} from '../src/core/laya/adapter.js';
import {
  buildLayaBaselineReport,
  renderLayaBaselineMarkdown,
  summarizeLayaBaseline,
} from '../src/core/laya/baseline.js';
import { computeExpectedCalibrationError, summarizeLatencies } from '../src/core/laya/stats.js';
import { runTraceCollector, runWithTraceId, type RunTrace } from '../src/core/telemetry/trace_store.js';
import type { ResourceSnapshot } from '../src/core/telemetry/resource_snapshot.js';

const LOCAL_URL = 'http://127.0.0.1:8090/decide';

function baseResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'req-1',
    taskId: 'task-1',
    schemaName: 'task_classification',
    schemaVersion: DECISION_SCHEMA_VERSION,
    selectedDecision: 'coding',
    probabilities: { coding: 0.91, reasoning: 0.09 },
    abstention: { abstained: false },
    predictionSet: ['coding'],
    checkpoint: { modelId: 'convaiinnovations/laya', revision: 'a'.repeat(40), packageVersion: '1.2.3' },
    inferenceDurationMs: 12.5,
    timestamp: '2026-01-01T00:00:00.000Z',
    validationStatus: 'valid',
    authoritative: false,
    authorized: false,
    ...overrides,
  };
}

function prebusResponse(request: LayaDecisionRequest, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: request.requestId,
    taskId: request.taskId,
    schemaName: 'prebus_event_screening',
    schemaVersion: DECISION_SCHEMA_VERSION,
    selectedDecision: 'screen_pass',
    probabilities: { screen_pass: 0.95, defer: 0.05 },
    abstention: { abstained: false },
    predictionSet: ['screen_pass'],
    checkpoint: { modelId: 'convaiinnovations/laya', revision: 'b'.repeat(40), packageVersion: '1.2.3' },
    inferenceDurationMs: 8,
    timestamp: '2026-01-01T00:00:00.000Z',
    validationStatus: 'valid',
    authoritative: false,
    authorized: false,
    ...(request.traceId ? { traceId: request.traceId } : {}),
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeRequest(overrides: Partial<LayaDecisionRequest> = {}): LayaDecisionRequest {
  return {
    ...buildDecisionRequest({
      schemaName: 'task_classification',
      taskId: 'task-1',
      requestId: 'req-1',
      text: 'Fix the login bug',
      traceId: 'trace-abc-123',
      correlationId: 'corr-1',
    }),
    ...overrides,
  };
}

const adapterOptions = { env: {} as NodeJS.ProcessEnv };

describe('Laya Phase 3 — versioned decision contract registry', () => {
  it('registers the five core categories with exact allowed values plus prebus screening', () => {
    expect(DECISION_SCHEMA_VERSION).toBe('1.0.0');
    expect(DECISION_SCHEMA_NAMES).toEqual([
      'task_classification',
      'task_urgency',
      'execution_complexity',
      'routing_recommendation',
      'escalation_requirement',
      'prebus_event_screening',
    ]);
    expect([...DECISION_SCHEMAS.task_classification.allowedValues]).toEqual([
      'reasoning',
      'coding',
      'research',
      'monitoring',
      'maintenance',
      'communication',
      'background processing',
      'human review',
    ]);
    expect([...DECISION_SCHEMAS.task_urgency.allowedValues]).toEqual([0, 1, 2, 3, 4]);
    expect([...DECISION_SCHEMAS.execution_complexity.allowedValues]).toEqual(['simple', 'moderate', 'complex', 'unknown']);
    expect([...DECISION_SCHEMAS.routing_recommendation.allowedValues]).toEqual([
      'deterministic handler',
      'Laya-assisted workflow',
      'Gemma',
      'Qwen',
      'multi-agent workflow',
      'human review',
    ]);
    expect([...DECISION_SCHEMAS.escalation_requirement.allowedValues]).toEqual([
      'proceed to policy validation',
      'request more information',
      'escalate to a reasoning model',
      'request human review',
    ]);
    for (const schema of listDecisionSchemas()) {
      expect(schema.authoritative).toBe(false);
      expect(schema.authorized).toBe(false);
    }
    expect(getDecisionSchema('does_not_exist')).toBeUndefined();
  });

  it('validates requests: all schemas accepted, unknown schema/version and bad input rejected', () => {
    for (const name of DECISION_SCHEMA_NAMES) {
      const request = buildDecisionRequest({ schemaName: name, taskId: 'task-1', text: 'Some input text' });
      const validated = validateDecisionRequest(request);
      expect(validated.ok, name).toBe(true);
    }
    expect(validateDecisionRequest(null)).toMatchObject({ ok: false, code: 'malformed_request' });
    expect(
      validateDecisionRequest({ ...makeRequest(), schemaName: 'made_up_schema' })
    ).toMatchObject({ ok: false, code: 'invalid_schema' });
    expect(
      validateDecisionRequest({ ...makeRequest(), schemaVersion: '2.0.0' })
    ).toMatchObject({ ok: false, code: 'invalid_schema' });
    expect(validateDecisionRequest({ ...makeRequest(), text: '   ' })).toMatchObject({
      ok: false,
      code: 'unsupported_input',
    });
    expect(validateDecisionRequest({ ...makeRequest(), text: 42 })).toMatchObject({
      ok: false,
      code: 'malformed_request',
    });
    expect(validateDecisionRequest({ ...makeRequest(), unexpected: true })).toMatchObject({
      ok: false,
      code: 'malformed_request',
    });
  });

  it('validates contract responses for every schema, rejects unknown schema and policy violations', () => {
    const cases: Array<[string, string | number]> = [
      ['task_classification', 'coding'],
      ['task_urgency', 3],
      ['execution_complexity', 'complex'],
      ['routing_recommendation', 'human review'],
      ['escalation_requirement', 'request human review'],
      ['prebus_event_screening', 'screen_pass'],
    ];
    for (const [schemaName, value] of cases) {
      const response = baseResponse({
        schemaName,
        selectedDecision: value,
        probabilities: { [String(value)]: 0.9 },
        predictionSet: [value],
      });
      const validated = validateDecisionResponse(schemaName, response, { expectedRequestId: 'req-1', expectedTaskId: 'task-1' });
      expect(validated.ok, schemaName).toBe(true);
    }

    expect(validateDecisionResponse('unknown_schema', baseResponse())).toMatchObject({ ok: false, code: 'invalid_schema' });
    expect(validateDecisionResponse('task_classification', baseResponse({ selectedDecision: 'gardening' }))).toMatchObject({
      ok: false,
      code: 'unknown_category',
    });
    expect(validateDecisionResponse('task_classification', baseResponse({ authoritative: true }))).toMatchObject({
      ok: false,
      code: 'invalid_output',
    });
    expect(validateDecisionResponse('task_classification', baseResponse({ authorized: true }))).toMatchObject({
      ok: false,
      code: 'invalid_output',
    });
    expect(validateDecisionResponse('task_classification', baseResponse({ validationStatus: 'invalid' }))).toMatchObject({
      ok: false,
      code: 'invalid_output',
    });
    expect(validateDecisionResponse('task_classification', baseResponse({ requestId: 'other' }), { expectedRequestId: 'req-1' })).toMatchObject({
      ok: false,
      code: 'invalid_output',
    });
    expect(
      validateDecisionResponse(
        'task_classification',
        baseResponse({ selectedDecision: null, abstention: { abstained: false } })
      )
    ).toMatchObject({ ok: false, code: 'invalid_output' });
    expect(
      validateDecisionResponse('prebus_event_screening', prebusResponse(makeRequest(), { predictionSet: null }))
    ).toMatchObject({ ok: false, code: 'invalid_output' });
    expect(
      validateDecisionResponse('prebus_event_screening', prebusResponse(makeRequest(), { predictionSet: [] }))
    ).toMatchObject({ ok: false, code: 'invalid_output' });
    expect(
      validateDecisionResponse(
        'prebus_event_screening',
        prebusResponse(makeRequest(), { predictionSet: ['screen_pass'], probabilities: null })
      )
    ).toMatchObject({ ok: false, code: 'invalid_output' });
    expect(
      validateDecisionResponse('task_classification', baseResponse({ probabilities: { coding: 0.5, invented: 0.5 } }))
    ).toMatchObject({ ok: false, code: 'unknown_category' });
  });

  it('detects abstention, ambiguity, and extracts decision confidence', () => {
    const abstained = baseResponse({
      selectedDecision: null,
      probabilities: null,
      abstention: { abstained: true, reason: 'not enough context' },
      validationStatus: 'abstained',
    });
    const abstainedResult = validateDecisionResponse('task_classification', abstained);
    expect(abstainedResult.ok).toBe(true);
    if (abstainedResult.ok) {
      expect(isAbstention(abstainedResult.response)).toBe(true);
      expect(getDecisionConfidence(abstainedResult.response)).toBeUndefined();
    }

    const wideSet = baseResponse({ predictionSet: ['coding', 'reasoning'] });
    const wide = validateDecisionResponse('task_classification', wideSet);
    expect(wide.ok).toBe(true);
    if (wide.ok) expect(isAmbiguous(wide.response)).toBe(true);

    const narrowMargin = baseResponse({ probabilities: { coding: 0.51, reasoning: 0.49 }, predictionSet: ['coding'] });
    const narrow = validateDecisionResponse('task_classification', narrowMargin);
    expect(narrow.ok).toBe(true);
    if (narrow.ok) {
      expect(isAmbiguous(narrow.response)).toBe(true);
      expect(isAbstention(narrow.response)).toBe(false);
      expect(getDecisionConfidence(narrow.response)).toBe(0.51);
    }
    const clear = validateDecisionResponse('task_classification', baseResponse());
    expect(clear.ok).toBe(true);
    if (clear.ok) {
      expect(isAmbiguous(clear.response)).toBe(false);
      expect(getDecisionConfidence(clear.response)).toBe(0.91);
    }
  });
});

describe('Laya Phase 4 — decision adapter', () => {
  beforeEach(() => {
    layaAdapterMetrics.reset();
  });
  afterEach(() => {
    layaAdapterMetrics.reset();
  });

  it('accepts a valid versioned response and keeps it advisory-only', async () => {
    const request = makeRequest();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sent.schemaName).toBe('task_classification');
      expect(sent.schemaVersion).toBe('1.0.0');
      expect(sent.requestId).toBe('req-1');
      expect((init?.headers as Record<string, string>)['x-laya-trace-id']).toBe('trace-abc-123');
      return jsonResponse(baseResponse({ traceId: 'trace-abc-123' }));
    }) as unknown as typeof fetch;

    const adapter = new LayaAdapter({ ...adapterOptions, url: LOCAL_URL, fetchImpl, timeoutMs: 500 });
    const result = await adapter.decide(request);
    expect(result.ok).toBe(true);
    expect(result.status).toBe('accepted');
    expect(result.fallback).toBeNull();
    expect(result.authoritative).toBe(false);
    expect(result.authorized).toBe(false);
    expect(result.recommendationOnly).toBe(true);
    expect(result.traceId).toBe('trace-abc-123');
    expect(result.confidence).toBe(0.91);
    if (result.ok) {
      expect(result.decision.selectedDecision).toBe('coding');
      expect(result.decision.checkpoint.modelId).toBe('convaiinnovations/laya');
      expect(result.decision.validationStatus).toBe('valid');
      expect(result.requestId).toBe('req-1');
      expect(result.taskId).toBe('task-1');
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('maps abstention and ambiguity to explicit failures with fallback, never permission', async () => {
    const abstained = baseResponse({
      selectedDecision: null,
      probabilities: null,
      abstention: { abstained: true, reason: 'insufficient context' },
      validationStatus: 'abstained',
    });
    const adapterA = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => jsonResponse(abstained)) as unknown as typeof fetch,
    });
    const abstainResult = await adapterA.decide(makeRequest());
    expect(abstainResult.ok).toBe(false);
    expect(abstainResult.status).toBe('abstention');
    expect(abstainResult.fallback).toBe('existing_decision_mechanism');
    expect(abstainResult.authorized).toBe(false);
    expect(abstainResult.error).toContain('insufficient context');
    expect(abstainResult.decision?.abstention.abstained).toBe(true);

    const ambiguous = baseResponse({ probabilities: { coding: 0.51, reasoning: 0.49 }, predictionSet: ['coding'] });
    const adapterB = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => jsonResponse(ambiguous)) as unknown as typeof fetch,
    });
    const ambiguousResult = await adapterB.decide(makeRequest());
    expect(ambiguousResult.ok).toBe(false);
    expect(ambiguousResult.status).toBe('ambiguous');
    expect(ambiguousResult.fallback).toBe('existing_decision_mechanism');
    expect(ambiguousResult.authorized).toBe(false);

    const wideSet = baseResponse({ predictionSet: ['coding', 'reasoning'] });
    const adapterC = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => jsonResponse(wideSet)) as unknown as typeof fetch,
    });
    expect((await adapterC.decide(makeRequest())).status).toBe('ambiguous');
  });

  it.each([
    ['unknown category', baseResponse({ selectedDecision: 'gardening' }), 'unknown_category'],
    ['authoritative response', baseResponse({ authoritative: true }), 'invalid_output'],
    ['authorized response', baseResponse({ authorized: true }), 'invalid_output'],
    ['response mismatch requestId', baseResponse({ requestId: 'req-other' }), 'invalid_output'],
  ] as const)('rejects invalid output: %s', async (_label, response, expectedStatus) => {
    const adapter = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => jsonResponse(response)) as unknown as typeof fetch,
    });
    const result = await adapter.decide(makeRequest());
    expect(result.ok).toBe(false);
    expect(result.status).toBe(expectedStatus);
    expect(result.fallback).toBe('existing_decision_mechanism');
    expect(result.authorized).toBe(false);
    expect(result.authoritative).toBe(false);
  });

  it('rejects malformed JSON and prebus responses missing a required prediction set', async () => {
    const malformed = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => jsonResponse('{not json', 200)) as unknown as typeof fetch,
    });
    const malformedResult = await malformed.decide(makeRequest());
    expect(malformedResult).toMatchObject({ ok: false, status: 'invalid_output', fallback: 'existing_decision_mechanism' });

    const prebusRequest = buildDecisionRequest({
      schemaName: 'prebus_event_screening',
      taskId: 'task-1',
      requestId: 'req-1',
      text: 'Event payload text',
      traceId: 'trace-prebus',
    });
    const missingPredictionSet = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => jsonResponse(prebusResponse(prebusRequest, { predictionSet: null }))) as unknown as typeof fetch,
    });
    const prebusResult = await missingPredictionSet.decide(prebusRequest);
    expect(prebusResult.ok).toBe(false);
    expect(prebusResult.status).toBe('invalid_output');
    expect(prebusResult.fallback).toBe('existing_decision_mechanism');
  });

  it('maps HTTP 503 model_not_loaded, gpu_oom, network failure, and timeout statuses', async () => {
    const notLoaded = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () =>
        jsonResponse({ error: { code: 'model_not_loaded', message: 'Laya model is not loaded' } }, 503)) as unknown as typeof fetch,
    });
    expect(await notLoaded.decide(makeRequest())).toMatchObject({
      ok: false,
      status: 'model_not_loaded',
      httpStatus: 503,
      fallback: 'existing_decision_mechanism',
    });

    const gpuOom = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => jsonResponse({ error: { code: 'gpu_oom', message: 'CUDA out of memory' } }, 503)) as unknown as typeof fetch,
    });
    expect(await gpuOom.decide(makeRequest())).toMatchObject({ ok: false, status: 'gpu_oom', fallback: 'existing_decision_mechanism' });

    const network = new LayaAdapter({
      ...adapterOptions,
      url: LOCAL_URL,
      fetchImpl: (async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8090');
      }) as unknown as typeof fetch,
    });
    const networkResult = await network.decide(makeRequest());
    expect(networkResult).toMatchObject({ ok: false, status: 'service_unavailable', fallback: 'existing_decision_mechanism' });
    expect(networkResult.authorized).toBe(false);

    const slowFetch = (async (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
      })) as unknown as typeof fetch;
    const slow = new LayaAdapter({ ...adapterOptions, url: LOCAL_URL, fetchImpl: slowFetch, timeoutMs: 25 });
    const timeoutResult = await slow.decide(makeRequest());
    expect(timeoutResult).toMatchObject({ ok: false, status: 'timeout', fallback: 'existing_decision_mechanism' });
    expect(timeoutResult.error).toMatch(/timed out|aborted/i);
  });

  it('rejects invalid requests before any network call', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(baseResponse())) as unknown as typeof fetch;
    const adapter = new LayaAdapter({ ...adapterOptions, url: LOCAL_URL, fetchImpl });
    expect(await adapter.decide({ ...makeRequest(), schemaName: 'unknown' })).toMatchObject({ ok: false, status: 'invalid_schema' });
    expect(await adapter.decide({ ...makeRequest(), schemaVersion: '9.9.9' })).toMatchObject({ ok: false, status: 'invalid_schema' });
    expect(await adapter.decide({ ...makeRequest(), text: '' })).toMatchObject({ ok: false, status: 'unsupported_input' });
    expect(await adapter.decide({ ...makeRequest(), text: 7 })).toMatchObject({ ok: false, status: 'malformed_request' });
    expect(await adapter.decide('not-an-object')).toMatchObject({ ok: false, status: 'malformed_request' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces loopback by default and requires allowRemote for remote endpoints', async () => {
    expect(isLoopbackUrl('http://127.0.0.1:8090/decide')).toBe(true);
    expect(isLoopbackUrl('http://localhost:8090/decide')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:8090/decide')).toBe(true);
    expect(isLoopbackUrl('https://remote.example.com/decide')).toBe(false);
    expect(isLoopbackUrl('ftp://127.0.0.1/decide')).toBe(false);

    const fetchImpl = vi.fn(async () => jsonResponse(baseResponse({ traceId: 'trace-abc-123' }))) as unknown as typeof fetch;
    const remote = new LayaAdapter({ ...adapterOptions, url: 'https://remote.example.com/decide', fetchImpl });
    const rejected = await remote.decide(makeRequest());
    expect(rejected.ok).toBe(false);
    expect(rejected.status).toBe('service_unavailable');
    expect(rejected.error).toMatch(/loopback/i);
    expect(fetchImpl).not.toHaveBeenCalled();

    const allowed = new LayaAdapter({ ...adapterOptions, url: 'https://remote.example.com/decide', fetchImpl, allowRemote: true });
    const accepted = await allowed.decide(makeRequest());
    expect(accepted.ok).toBe(true);

    const envRemote = new LayaAdapter({
      ...adapterOptions,
      env: { PIPELINE_LAYA_DECIDE_URL: 'https://remote.example.com/decide' } as NodeJS.ProcessEnv,
      fetchImpl,
    });
    expect((await envRemote.decide(makeRequest())).status).toBe('service_unavailable');
    expect(envRemote.endpointUrl).toBeUndefined();
  });

  it('is off by default, respects env enablement, and resolves the default loopback endpoint', async () => {
    expect(isLayaDecideEnabled({})).toBe(false);
    expect(isLayaDecideEnabled({ PIPELINE_LAYA_DECIDE_ENABLED: '0' })).toBe(false);
    expect(isLayaDecideEnabled({ PIPELINE_LAYA_DECIDE_ENABLED: '1' })).toBe(true);
    expect(createLayaAdapterFromEnv({})).toBeUndefined();
    const enabled = createLayaAdapterFromEnv({ PIPELINE_LAYA_DECIDE_ENABLED: '1' } as NodeJS.ProcessEnv);
    expect(enabled).toBeDefined();
    expect(enabled?.endpointUrl).toBe(DEFAULT_LAYA_DECIDE_URL);
    expect(DEFAULT_LAYA_DECIDE_URL).toBe('http://127.0.0.1:8090/decide');
  });

  it('records laya:decide span on an active trace and bounded in-memory metrics', async () => {
    const traceId = runTraceCollector.startTrace('laya-adapter-test', 'test-profile');
    const request = makeRequest({ traceId });
    let mode: 'ok' | 'not_loaded' = 'ok';
    const fetchImpl = (async () => {
      if (mode === 'not_loaded') return jsonResponse({ error: { code: 'model_not_loaded', message: 'not loaded' } }, 503);
      return jsonResponse(baseResponse({ traceId, requestId: request.requestId, taskId: request.taskId }));
    }) as unknown as typeof fetch;
    const adapter = new LayaAdapter({ ...adapterOptions, url: LOCAL_URL, fetchImpl });

    const first = await runWithTraceId(traceId, () => adapter.decide(request));
    expect(first.ok).toBe(true);
    mode = 'not_loaded';
    const second = await runWithTraceId(traceId, () => adapter.decide(request));
    expect(second.ok).toBe(false);

    const trace = runTraceCollector.getTrace(traceId);
    const spans = trace?.spans.filter((span) => span.name === 'laya:decide') ?? [];
    expect(spans).toHaveLength(2);
    expect(spans[0]!.kind).toBe('routing');
    expect(spans[0]!.status).toBe('completed');
    expect(spans[0]!.attributes?.outcome).toBe('accepted');
    expect(spans[0]!.attributes?.authorized).toBe(false);
    expect(spans[0]!.attributes?.checkpoint).toContain('convaiinnovations/laya@');
    expect(spans[1]!.status).toBe('failed');
    expect(spans[1]!.attributes?.outcome).toBe('model_not_loaded');

    const snapshot = layaAdapterMetrics.snapshot();
    expect(snapshot.total).toBe(2);
    expect(snapshot.accepted).toBe(1);
    expect(snapshot.failures).toBe(1);
    expect(snapshot.byStatus).toMatchObject({ accepted: 1, model_not_loaded: 1 });
    expect(snapshot.abstentionRate).toBe(0);
    expect(snapshot.failureRate).toBe(0.5);
    expect(snapshot.latency.count).toBe(2);
    expect(snapshot.lastStatus).toBe('model_not_loaded');
  });
});

describe('Laya Phase 1 — baseline report from existing telemetry', () => {
  it('returns insufficient_data with zero samples and null latencies for empty telemetry', () => {
    const report = buildLayaBaselineReport({ traces: [], generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(report.status).toBe('insufficient_data');
    expect(report.sampleCount).toBe(0);
    expect(report.traceCount).toBe(0);
    for (const bucket of Object.values(report.spanBuckets)) {
      expect(bucket.spanCount).toBe(0);
      expect(bucket.latency).toEqual({ count: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, meanMs: null });
    }
    expect(report.decisions).toMatchObject({ totalClassifiedSpans: 0, deterministic: 0, model: 0, unclassified: 0, laya: 0 });
    expect(report.repetitiveCandidates).toEqual([]);
    expect(report.decisionInventory).toHaveLength(5);
    expect(report.decisionInventory.every((entry) => entry.status === 'insufficient_data' && entry.observedSampleCount === 0)).toBe(true);
    expect(report.resource.captured).toBe(false);
    expect(report.notes.length).toBeGreaterThan(0);
    const markdown = renderLayaBaselineMarkdown(report);
    expect(markdown).toContain('insufficient_data');
    expect(markdown).toContain('No repeated');
    expect(summarizeLayaBaseline(report)).toMatchObject({ status: 'insufficient_data', samples: 0, slmP50Ms: null });
  });

  it('computes deterministic span stats, decision counts, repetitive candidates and inventory from seeded traces', () => {
    const trace: RunTrace = {
      traceId: 'trace-1',
      initiativeId: 'init-1',
      profile: 'dev',
      status: 'completed',
      startedAt: 0,
      finishedAt: 1000,
      durationMs: 1000,
      spans: [
        { spanId: 's0', name: 'run:init-1', kind: 'run', startMs: 0, endMs: 1000, durationMs: 1000, status: 'completed' },
        { spanId: 's1', name: 'llm.call', kind: 'agent', startMs: 10, endMs: 110, durationMs: 100, status: 'completed' },
        { spanId: 's2', name: 'intent:classify', kind: 'routing', startMs: 120, endMs: 150, durationMs: 30, status: 'completed', attributes: { deterministic: true, intent: 'chat' } },
        { spanId: 's3', name: 'llm.call', kind: 'agent', startMs: 200, endMs: 400, durationMs: 200, status: 'completed' },
        { spanId: 's4', name: 'intent:model', kind: 'routing', startMs: 210, endMs: 260, durationMs: 50, status: 'completed', attributes: { deterministic: false } },
        { spanId: 's5', name: 'route:tier', kind: 'routing', startMs: 300, endMs: 340, durationMs: 40, status: 'completed', attributes: { tier: 'local' } },
        { spanId: 's6', name: 'laya:decide', kind: 'routing', startMs: 350, endMs: 370, durationMs: 20, status: 'completed' },
        { spanId: 's7', name: 'lane:primary:decision', kind: 'queue', startMs: 400, endMs: 430, durationMs: 30, status: 'completed', attributes: { engine: 'primary', lane: 'decision' } },
        { spanId: 's8', name: 'llm.call', kind: 'agent', startMs: 500, endMs: 700, durationMs: 200, status: 'completed' },
      ],
    };
    const resource = {
      collectedAt: 123,
      stale: false,
      backendEpoch: 'epoch-1',
      host: { cpuModel: 'Test CPU', logicalCpus: 8, totalMemoryMb: 16000, freeMemoryMb: 8000, cpuLoadRatio: 0.1, memoryUsedRatio: 0.5 },
      gpu: { available: false, probeStatus: 'unavailable', devices: [], error: 'no gpu' },
      runtime: { vramPressure: 'low', residentModels: [{ name: 'gemma' }], slmScheduler: { enabled: true }, activeVoiceSessions: 0 },
    } as unknown as ResourceSnapshot;

    const report = buildLayaBaselineReport({ traces: [trace], resource, generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(report.status).toBe('ok');
    expect(report.sampleCount).toBe(9);
    expect(report.spanBuckets.llm).toMatchObject({ spanCount: 3, tracesWithBucket: 1 });
    expect(report.spanBuckets.llm.latency).toMatchObject({ count: 3, p50Ms: 200, p95Ms: 200, maxMs: 200, meanMs: 166.67 });
    // The queue span carries SLM engine attributes (`engine: 'primary'`), so it lands in the SLM bucket.
    expect(report.spanBuckets.slm).toMatchObject({ spanCount: 3, tracesWithBucket: 1 });
    expect(report.spanBuckets.slm.latency).toMatchObject({ count: 3, p50Ms: 30, p95Ms: 50, maxMs: 50, meanMs: 36.67 });
    expect(report.spanBuckets.routing.spanCount).toBe(2);
    expect(report.spanBuckets.queue.spanCount).toBe(0);
    expect(report.decisions).toMatchObject({
      totalClassifiedSpans: 7,
      deterministic: 1,
      model: 5,
      laya: 1,
      unclassified: 1,
      classifiers: { total: 2, deterministic: 1, model: 1 },
      tiers: { total: 1, local: 1, frontier: 0, other: 0 },
      escalations: 0,
    });
    expect(report.repetitiveCandidates).toHaveLength(1);
    expect(report.repetitiveCandidates[0]).toMatchObject({
      name: 'llm.call',
      kind: 'agent',
      occurrences: 3,
      totalDurationMs: 500,
      meanDurationMs: 166.67,
      traceCount: 1,
    });
    const byName = Object.fromEntries(report.decisionInventory.map((entry) => [entry.name, entry]));
    expect(byName.task_classification).toMatchObject({ observedSampleCount: 2, status: 'observed' });
    expect(byName.task_urgency).toMatchObject({ observedSampleCount: 0, status: 'insufficient_data' });
    expect(byName.execution_complexity).toMatchObject({ observedSampleCount: 1, status: 'observed' });
    expect(byName.routing_recommendation).toMatchObject({ observedSampleCount: 7, status: 'observed' });
    expect(byName.escalation_requirement).toMatchObject({ observedSampleCount: 0, status: 'insufficient_data' });
    expect(report.resource).toMatchObject({
      captured: true,
      collectedAt: 123,
      backendEpoch: 'epoch-1',
      host: { cpuModel: 'Test CPU', logicalCpus: 8 },
      gpu: { available: false, probeStatus: 'unavailable', deviceCount: 0 },
      runtime: { vramPressure: 'low', residentModels: ['gemma'], slmEnabled: true },
    });
    const markdown = renderLayaBaselineMarkdown(report);
    expect(markdown).toContain('| llm | 3 | 1 | 200 | 200 | 200 | 200 | 166.67 |');
    expect(markdown).toContain('| `agent|llm.call||||` | 3 | 1 | 166.67 |');
    expect(summarizeLayaBaseline(report)).toMatchObject({
      status: 'ok',
      samples: 9,
      slmSpans: 3,
      llmSpans: 3,
      routingSpans: 2,
      slmP50Ms: 30,
      slmP95Ms: 50,
      deterministic: 1,
      model: 5,
      repetitiveCandidates: 1,
      inventoryObserved: 3,
    });
  });

  it('computes stats helpers without fabricating values', () => {
    expect(summarizeLatencies([])).toEqual({ count: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, meanMs: null });
    expect(summarizeLatencies([50, 10, 30, 20, 40])).toMatchObject({ count: 5, p50Ms: 30, p95Ms: 50, p99Ms: 50, maxMs: 50, meanMs: 30 });
    expect(computeExpectedCalibrationError([], 10)).toEqual({ ece: null, bins: 10, samples: 0 });
    expect(
      computeExpectedCalibrationError(
        [
          { confidence: 0.9, correct: true },
          { confidence: 0.9, correct: false },
        ],
        10
      )
    ).toMatchObject({ samples: 2, ece: 0.4 });
    expect(computeExpectedCalibrationError([{ confidence: 1, correct: true }, { confidence: 0, correct: false }], 10).ece).toBe(0);
  });
});
