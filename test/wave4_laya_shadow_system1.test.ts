import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LayaShadowRunner,
  MIN_SHADOW_DECISIONS_FOR_CI,
  evaluateShadowMetrics,
  flushLayaShadow,
  getLayaShadowMetrics,
  getLayaShadowRunner,
  isLayaShadowEnabled,
  resetLayaShadowForTesting,
  scheduleLayaShadow,
  setLayaShadowAdapter,
  shadowRecordFromFixture,
  type LayaShadowObservation,
  type LayaShadowRecord,
  type ShadowFixtureRecord,
} from '../src/core/laya/shadow.js';
import type { LayaAdapterResult } from '../src/core/laya/adapter.js';
import { DECISION_SCHEMAS, DECISION_SCHEMA_VERSION, type LayaDecisionRequest } from '../src/core/laya/decision_contract.js';
import {
  createPreBusFilterFromEnv,
  createLayaSemanticFilter,
  type EventAppendInput,
} from '../src/core/events/index.js';
import type { SemanticFilterContext } from '../src/core/events/pre_bus_filter.js';
import { LocalSlmClassifier } from '../src/core/channels/intent_classifier.js';
import { CapabilityRegistry, LexicalScorer, RegistryEntrySchema, SemanticRouter, type RouteScorer } from '../src/core/a2a/index.js';
import { decideTier } from '../src/core/cognition/cortex.js';

function accepted(selected: string | number, overrides: Record<string, unknown> = {}): LayaAdapterResult {
  const selectedValue = selected as never;
  return {
    ok: true,
    status: 'accepted',
    fallback: null,
    admittedByAdapter: true,
    authoritative: false,
    authorized: false,
    recommendationOnly: true,
    traceId: 'trace-shadow',
    requestId: 'req-shadow',
    taskId: 'task-shadow',
    schemaName: 'task_classification',
    schemaVersion: DECISION_SCHEMA_VERSION,
    latencyMs: 12,
    httpStatus: 200,
    confidence: 0.8,
    ...overrides,
    decision: {
      requestId: 'req-shadow',
      taskId: 'task-shadow',
      schemaName: 'task_classification',
      schemaVersion: DECISION_SCHEMA_VERSION,
      selectedDecision: selectedValue,
      probabilities: { [String(selected)]: 0.8 },
      abstention: { abstained: false },
      predictionSet: [selectedValue],
      checkpoint: { modelId: 'convaiinnovations/laya', revision: 'c'.repeat(40), packageVersion: '1.2.3' },
      inferenceDurationMs: 12,
      timestamp: '2026-01-01T00:00:00.000Z',
      validationStatus: 'valid',
      authoritative: false,
      authorized: false,
    },
  } as LayaAdapterResult;
}

function rejected(status: string, error: string): LayaAdapterResult {
  return {
    ok: false,
    status: status as never,
    fallback: 'existing_decision_mechanism',
    authoritative: false,
    authorized: false,
    recommendationOnly: true,
    traceId: 'trace-shadow',
    latencyMs: 5,
    error,
  };
}

function parseFixtureRecord(raw: Record<string, unknown>): LayaShadowRecord {
  return shadowRecordFromFixture(raw as unknown as ShadowFixtureRecord);
}

describe('Laya Phase 5 — shadow comparison and metrics', () => {
  it('classifies agreement, disagreement, abstention and error without conflating them', () => {
    const cases: Array<[string | number, string, string | number | null, string]> = [
      ['coding', 'accepted', 'coding', 'agreement'],
      ['coding', 'accepted', 'research', 'disagreement'],
      ['coding', 'abstention', null, 'abstention'],
      ['coding', 'accepted', null, 'error'],
      ['coding', 'service_unavailable', null, 'error'],
      ['coding', 'invalid_output', 'coding', 'error'],
    ];
    const records: LayaShadowRecord[] = cases.map(([production, status, layaValue, _outcome], index) =>
      parseFixtureRecord({
        id: `case-${index}`,
        system: 'task_classification',
        schemaName: 'task_classification',
        production: { value: production },
        laya: { status, value: layaValue, latencyMs: index * 10 },
        label: production,
      })
    );
    expect(records.map((record) => record.outcome)).toEqual(cases.map(([, , , outcome]) => outcome));
    const metrics = evaluateShadowMetrics(records);
    expect(metrics.counts).toMatchObject({ total: 6, agreement: 1, disagreement: 1, abstention: 1, error: 3, comparable: 2 });
    expect(metrics.agreementRate).toBe(0.5);
    expect(metrics.abstentionRate).toBe(0.1667);
    expect(metrics.errorRate).toBe(0.5);
  });

  it('computes latency percentiles, ECE and labelled FP/FN rates honestly', () => {
    const records: LayaShadowRecord[] = [
      parseFixtureRecord({
        id: 'u1',
        system: 'task_urgency',
        schemaName: 'task_urgency',
        production: { value: 4 },
        laya: { status: 'accepted', value: 4, confidence: 0.9, latencyMs: 10 },
        label: 4,
      }),
      parseFixtureRecord({
        id: 'u2',
        system: 'task_urgency',
        schemaName: 'task_urgency',
        production: { value: 3 },
        laya: { status: 'accepted', value: 2, confidence: 0.8, latencyMs: 20 },
        label: 3,
      }),
      parseFixtureRecord({
        id: 'u3',
        system: 'task_urgency',
        schemaName: 'task_urgency',
        production: { value: 1 },
        laya: { status: 'accepted', value: 4, confidence: 0.6, latencyMs: 30 },
        label: 1,
      }),
      parseFixtureRecord({
        id: 'u4',
        system: 'task_urgency',
        schemaName: 'task_urgency',
        production: { value: 2 },
        laya: { status: 'abstention', value: null, latencyMs: 40 },
        label: 2,
      }),
      parseFixtureRecord({
        id: 'u5',
        system: 'task_urgency',
        schemaName: 'task_urgency',
        production: { value: 0 },
        laya: { status: 'accepted', value: 0, latencyMs: 50 },
        label: 0,
      }),
    ];
    const metrics = evaluateShadowMetrics(records, { bins: 10 });
    expect(metrics.counts).toMatchObject({ total: 5, agreement: 2, disagreement: 2, abstention: 1, labeled: 5 });
    expect(metrics.latency).toMatchObject({ count: 5, p50Ms: 30, p95Ms: 50, p99Ms: 50 });
    expect(metrics.overhead.count).toBe(5);
    expect(metrics.ece.samples).toBe(3);
    expect(metrics.ece.labeledAccepted).toBe(4);
    expect(metrics.ece.ece).not.toBeNull();
    expect(metrics.ece.ece as number).toBeGreaterThan(0);
    expect(metrics.ece.ece as number).toBeLessThanOrEqual(1);
    const rates = metrics.errorRates.task_urgency;
    expect(rates).toMatchObject({
      positiveValues: ['3', '4'],
      truePositives: 1,
      falsePositives: 1,
      trueNegatives: 1,
      falseNegatives: 1,
      falsePositiveRate: 0.5,
      falseNegativeRate: 0.5,
      accuracy: 0.5,
      samples: 4,
    });
    expect(metrics.correctnessDisclaimer).toMatch(/not proof of correctness/i);
    expect(metrics.insufficientSamplesForCi).toBe(true);
    expect(MIN_SHADOW_DECISIONS_FOR_CI).toBe(1000);
  });

  it('evaluates the checked-in fixture and honestly flags it as insufficient for CI', () => {
    const fixturePath = resolve(process.cwd(), 'test', 'fixtures', 'laya_shadow_eval.jsonl');
    const lines = readFileSync(fixturePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const records = lines.map((line) => parseFixtureRecord(JSON.parse(line) as Record<string, unknown>));
    expect(records.length).toBeGreaterThanOrEqual(10);
    const schemas = new Set(records.map((record) => record.schemaName));
    expect(schemas.has('task_classification')).toBe(true);
    expect(schemas.has('execution_complexity')).toBe(true);
    expect(schemas.has('task_urgency')).toBe(true);
    expect(schemas.has('routing_recommendation')).toBe(true);

    const metrics = evaluateShadowMetrics(records, { includeResource: true });
    expect(metrics.counts.total).toBe(records.length);
    expect(metrics.counts).toMatchObject({ agreement: 8, disagreement: 4, abstention: 1, error: 1, comparable: 12 });
    expect(metrics.agreementRate).toBe(0.6667);
    expect(metrics.agreementRateOfTotal).toBe(0.5714);
    expect(metrics.abstentionRate).toBe(0.0714);
    expect(metrics.errorRate).toBe(0.0714);
    expect(metrics.latency).toMatchObject({ count: 14, p50Ms: 17.1, p95Ms: 27.1, p99Ms: 27.1 });
    expect(metrics.ece.samples).toBe(12);
    expect(metrics.ece.labeledAccepted).toBe(12);
    expect(Object.keys(metrics.errorRates).sort()).toEqual([
      'execution_complexity',
      'routing_recommendation',
      'task_classification',
      'task_urgency',
    ]);
    expect(metrics.errorRates.task_urgency).toMatchObject({ truePositives: 1, falsePositives: 0, trueNegatives: 2, falseNegatives: 0 });
    expect(metrics.errorRates.execution_complexity).toMatchObject({ truePositives: 0, falsePositives: 0, trueNegatives: 2, falseNegatives: 1 });
    expect(metrics.errorRates.routing_recommendation).toMatchObject({ truePositives: 1, falsePositives: 0, trueNegatives: 1, falseNegatives: 0 });
    expect(metrics.errorRates.task_classification).toMatchObject({ truePositives: 0, falsePositives: 0, trueNegatives: 3, falseNegatives: 1 });
    expect(metrics.insufficientSamplesForCi).toBe(true);
    expect(metrics.resourceSnapshot).toBeDefined();
    expect(metrics.resourceSnapshot).toHaveProperty('gpuAvailable');
  });

  it('runs shadow observations with an injected adapter and computes labelled metrics', async () => {
    const adapter = { decide: vi.fn(async () => accepted('coding', { latencyMs: 20 })) };
    const runner = new LayaShadowRunner({
      adapter,
      env: { PIPELINE_LAYA_SHADOW: '1' } as NodeJS.ProcessEnv,
      clock: () => 1_700_000_000_000,
      idFactory: (() => {
        let n = 0;
        return () => `shadow-${++n}`;
      })(),
    });
    const observation: LayaShadowObservation = {
      system: 'task_classification',
      schemaName: 'task_classification',
      text: 'Fix the login bug',
      production: { value: 'coding' },
      label: 'coding',
      taskId: 'task-1',
    };
    const record = await runner.observe(observation);
    expect(record).toBeDefined();
    expect(record).toMatchObject({
      id: 'shadow-1',
      system: 'task_classification',
      outcome: 'agreement',
      label: 'coding',
      overheadMs: expect.any(Number),
    });
    expect(record?.laya).toMatchObject({ status: 'accepted', value: 'coding', latencyMs: 20, confidence: 0.8 });
    expect(record?.laya.checkpointId).toContain('convaiinnovations/laya@');
    expect(adapter.decide).toHaveBeenCalledTimes(1);
    const sent = adapter.decide.mock.calls[0]![0] as LayaDecisionRequest;
    expect(sent.schemaName).toBe('task_classification');
    expect(sent.schemaVersion).toBe('1.0.0');
    expect(sent.text).toBe('Fix the login bug');
    expect(sent.taskId).toBe('task-1');
    expect(sent.traceId).toMatch(/^[0-9a-f]{32}$/);

    const metrics = runner.getMetrics();
    expect(metrics.counts).toMatchObject({ total: 1, agreement: 1, labeled: 1 });
    expect(metrics.ece.samples).toBe(1);
    expect(metrics.ece.ece).toBeCloseTo(0.2, 5);

    const abstainedRunner = new LayaShadowRunner({
      adapter: { decide: vi.fn(async () => rejected('abstention', 'unsure')) },
      env: { PIPELINE_LAYA_SHADOW: '1' } as NodeJS.ProcessEnv,
    });
    const abstainedRecord = await abstainedRunner.observe({ ...observation, production: { value: 'coding' } });
    expect(abstainedRecord?.outcome).toBe('abstention');
    expect(abstainedRunner.getMetrics().abstentionRate).toBe(1);

    const disabledRunner = new LayaShadowRunner({
      adapter: { decide: vi.fn(async () => accepted('coding')) },
      env: {} as NodeJS.ProcessEnv,
    });
    expect(disabledRunner.isEnabled()).toBe(false);
    expect(await disabledRunner.observe(observation)).toBeUndefined();
    expect(disabledRunner.schedule(observation)).toBe(false);
    expect(disabledRunner.stats().logSize).toBe(0);
  });

  it('schedules fire-and-forget work safely, swallows adapter errors, and enforces bounded log/queue', async () => {
    let release: (() => void) | undefined;
    const slowAdapter = {
      decide: vi.fn(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return accepted('coding', { latencyMs: 30 });
      }),
    };
    const runner = new LayaShadowRunner({
      adapter: slowAdapter,
      env: { PIPELINE_LAYA_SHADOW: '1' } as NodeJS.ProcessEnv,
      maxPending: 1,
      maxLogEntries: 2,
    });
    const observation: LayaShadowObservation = {
      system: 'task_classification',
      schemaName: 'task_classification',
      text: 'Fix the login bug',
      production: { value: 'coding' },
    };
    expect(runner.schedule(observation)).toBe(true);
    expect(runner.stats().pending).toBe(1);
    expect(runner.schedule(observation)).toBe(false);
    expect(runner.stats()).toMatchObject({ dropped: 1, pending: 1 });
    // Let the scheduled microtask enter the injected adapter so `release` is assigned.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(slowAdapter.decide).toHaveBeenCalledTimes(1);
    release?.();
    await runner.flush();
    expect(runner.stats().pending).toBe(0);
    expect(runner.recordsSnapshot()).toHaveLength(1);

    const fastRunner = new LayaShadowRunner({
      adapter: { decide: vi.fn(async () => accepted('coding')) },
      env: { PIPELINE_LAYA_SHADOW: '1' } as NodeJS.ProcessEnv,
      maxLogEntries: 2,
      idFactory: (() => {
        let n = 0;
        return () => `fast-${++n}`;
      })(),
    });
    for (let i = 0; i < 3; i += 1) {
      await fastRunner.observe({ ...observation, id: `obs-${i}` });
    }
    expect(fastRunner.recordsSnapshot().map((record) => record.id)).toEqual(['obs-1', 'obs-2']);
    expect(fastRunner.getMetrics().counts.total).toBe(2);

    const throwingRunner = new LayaShadowRunner({
      adapter: {
        decide: vi.fn(async () => {
          throw new Error('adapter blew up');
        }),
      },
      env: { PIPELINE_LAYA_SHADOW: '1' } as NodeJS.ProcessEnv,
    });
    expect(throwingRunner.schedule(observation)).toBe(true);
    await expect(throwingRunner.flush()).resolves.toBeUndefined();
    expect(throwingRunner.recordsSnapshot()).toHaveLength(0);

    const badObservationRunner = new LayaShadowRunner({
      adapter: { decide: vi.fn(async () => accepted('coding')) },
      env: { PIPELINE_LAYA_SHADOW: '1' } as NodeJS.ProcessEnv,
    });
    expect(badObservationRunner.schedule({ ...observation, text: '   ' })).toBe(false);
    expect(badObservationRunner.stats().skipped).toBe(1);
  });
});

describe('Laya Phase 5 — production shadow hooks are off by default and non-interfering', () => {
  beforeEach(() => {
    delete process.env.PIPELINE_LAYA_SHADOW;
    resetLayaShadowForTesting();
  });
  afterEach(async () => {
    await flushLayaShadow();
    resetLayaShadowForTesting();
    delete process.env.PIPELINE_LAYA_SHADOW;
  });

  function completion(content: string): Response {
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('is disabled unless PIPELINE_LAYA_SHADOW=1 and scheduleLayaShadow is a safe no-op', () => {
    expect(isLayaShadowEnabled({})).toBe(false);
    expect(isLayaShadowEnabled({ PIPELINE_LAYA_SHADOW: '0' })).toBe(false);
    expect(isLayaShadowEnabled({ PIPELINE_LAYA_SHADOW: '1' })).toBe(true);
    const decide = vi.fn(async () => accepted('chat'));
    setLayaShadowAdapter({ decide });
    expect(
      scheduleLayaShadow({
        system: 'intent_classifier',
        schemaName: 'task_classification',
        text: 'hello',
        production: { value: 'chat' },
      })
    ).toBe(false);
    expect(decide).not.toHaveBeenCalled();
    expect(getLayaShadowMetrics().counts.total).toBe(0);
  });

  it('intent classifier hook: unchanged results when disabled; safe with injected adapter when enabled', async () => {
    const message = 'what do you make of the gateway design';
    const classifier = () =>
      new LocalSlmClassifier({
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'test-model',
        timeoutMs: 100,
        breakerMs: 0,
        startupGraceMs: 0,
        log: () => {},
        fetch: (async () => completion('{"intent":"chat","command":null}')) as unknown as typeof fetch,
      });

    const spyDisabled = vi.fn(async () => accepted('chat'));
    setLayaShadowAdapter({ decide: spyDisabled });
    await expect(classifier().classify(message)).resolves.toEqual({ intent: 'chat' });
    await flushLayaShadow();
    expect(spyDisabled).not.toHaveBeenCalled();

    // Rules-handled messages also stay identical and do not hit the shadow adapter when disabled.
    await expect(classifier().classify('status')).resolves.toEqual({ intent: 'command', command: 'status', via: 'rules' });
    expect(spyDisabled).not.toHaveBeenCalled();

    process.env.PIPELINE_LAYA_SHADOW = '1';
    setLayaShadowAdapter({
      decide: async () => {
        throw new Error('shadow adapter failure must be swallowed');
      },
    });
    await expect(classifier().classify(message)).resolves.toEqual({ intent: 'chat' });
    await expect(flushLayaShadow()).resolves.toBeUndefined();
    expect(getLayaShadowRunner().stats().pending).toBe(0);

    const captured: LayaDecisionRequest[] = [];
    const spyEnabled = vi.fn(async (request: LayaDecisionRequest) => {
      captured.push(request);
      return accepted('chat');
    });
    setLayaShadowAdapter({ decide: spyEnabled });
    await expect(classifier().classify(message)).resolves.toEqual({ intent: 'chat' });
    await flushLayaShadow();
    expect(spyEnabled).toHaveBeenCalledTimes(1);
    expect(captured[0]).toMatchObject({
      schemaName: 'task_classification',
      schemaVersion: DECISION_SCHEMA_VERSION,
      text: message,
    });
    const records = getLayaShadowRunner().recordsSnapshot();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      system: 'intent_classifier',
      schemaName: 'task_classification',
      outcome: 'agreement',
    });
  });

  it('semantic router hook: decision unchanged even if the adapter throws, and enabled hook records observation', async () => {
    const entry = (id: string, capabilities: string[]) =>
      RegistryEntrySchema.parse({ id, summary: `${id} profile`, capabilities, sla: { typical_seconds: 60, max_seconds: 600 } });
    const registry = () => new CapabilityRegistry([entry('alpha', ['one']), entry('beta', ['two']), entry('gamma', ['three'])]);
    const scorer: RouteScorer = { name: 'lexical', score: async () => ({ scores: [0.6, 0.1, 0.05], scorer: 'lexical', degraded: false }) };
    const baseline = await new SemanticRouter(registry, scorer).route('build the thing');
    expect(baseline.outcome).toBe('route');

    process.env.PIPELINE_LAYA_SHADOW = '1';
    setLayaShadowAdapter({
      decide: async () => {
        throw new Error('boom');
      },
    });
    const withShadow = new SemanticRouter(registry, scorer);
    await expect(withShadow.route('build the thing', 'trace-router-1')).resolves.toEqual(baseline);
    await expect(flushLayaShadow()).resolves.toBeUndefined();
    expect(getLayaShadowRunner().recordsSnapshot()).toHaveLength(0);

    const captured: LayaDecisionRequest[] = [];
    const spy = vi.fn(async (request: LayaDecisionRequest) => {
      captured.push(request);
      return accepted('human review');
    });
    setLayaShadowAdapter({ decide: spy });
    await expect(new SemanticRouter(registry, scorer).route('build the thing', 'trace-router-1')).resolves.toEqual(baseline);
    await flushLayaShadow();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ schemaName: 'routing_recommendation', schemaVersion: DECISION_SCHEMA_VERSION, traceId: 'trace-router-1' });
    expect(captured[0]!.text).toBe('build the thing');
    const records = getLayaShadowRunner().recordsSnapshot();
    expect(records[0]).toMatchObject({
      system: 'semantic_router',
      schemaName: 'routing_recommendation',
      traceId: 'trace-router-1',
      production: { value: 'alpha' },
    });
  });

  it('decideTier hook: tier decision is unchanged and observation uses escalation_requirement', async () => {
    const signals = { title: 'Fix typo in docs', description: 'Small documentation wording change', text: 'fix a typo' };
    const baseline = decideTier(signals);

    process.env.PIPELINE_LAYA_SHADOW = '1';
    setLayaShadowAdapter({
      decide: async () => {
        throw new Error('boom');
      },
    });
    expect(decideTier(signals)).toEqual(baseline);
    await expect(flushLayaShadow()).resolves.toBeUndefined();
    expect(getLayaShadowRunner().recordsSnapshot()).toHaveLength(0);

    const captured: LayaDecisionRequest[] = [];
    setLayaShadowAdapter({
      decide: async (request: LayaDecisionRequest) => {
        captured.push(request);
        return accepted('proceed to policy validation');
      },
    });
    expect(decideTier(signals)).toEqual(baseline);
    await flushLayaShadow();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ schemaName: 'escalation_requirement', schemaVersion: DECISION_SCHEMA_VERSION });
    expect(captured[0]!.text).toContain('Fix typo in docs');
    const record = getLayaShadowRunner().recordsSnapshot()[0]!;
    expect(record.system).toBe('cortex_decide_tier');
    expect(record.production.value).toBe(
      baseline.tier === 'frontier' ? 'escalate to a reasoning model' : 'proceed to policy validation'
    );
  });
});

describe('System 1 Laya semantic filter — versioned contract with legacy compatibility', () => {
  const originalTrace = 'smoke-trace';

  function event(overrides: Partial<EventAppendInput> = {}): EventAppendInput {
    return {
      idempotencyKey: `laya-s1-${Math.random().toString(36).slice(2)}`,
      aggregateType: 'task',
      aggregateId: 'TASK-9',
      eventType: 'task.status_changed',
      correlationId: 'corr-s1',
      payload: { note: 'Build passed for org Acme at /app/src/index.ts' },
      ...overrides,
    };
  }

  function ctx(): SemanticFilterContext {
    return {
      aggregateType: 'task',
      aggregateId: 'TASK-9',
      eventType: 'task.status_changed',
      correlationId: 'corr-s1',
      untrusted: false,
      payload: { note: 'Build passed for org Acme at /app/src/index.ts' },
      canonicalPayloadJson: '{"note":"Build passed for org Acme at /app/src/index.ts"}',
    };
  }

  function versionedResponse(request: LayaDecisionRequest, overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

  function versionedFetch(overrides: Record<string, unknown> = {}, captured?: { request?: LayaDecisionRequest; init?: RequestInit }) {
    return (async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as LayaDecisionRequest;
      if (captured) {
        captured.request = request;
        captured.init = init;
      }
      return new Response(JSON.stringify(versionedResponse(request, overrides)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
  }

  it('sends a versioned prebus request to PIPELINE_LAYA_URL and accepts a valid contract response', async () => {
    const captured: { request?: LayaDecisionRequest; init?: RequestInit } = {};
    const fetchImpl = versionedFetch({}, captured);
    const filter = createPreBusFilterFromEnv(
      { PIPELINE_SYSTEM1_PREBUS_ENGINE: 'laya', PIPELINE_LAYA_URL: 'http://127.0.0.1:8090/classify', PIPELINE_SYSTEM1_TIMEOUT_MS: '500' },
      { fetchImpl, minConfidence: 0.6 }
    );
    const result = await filter.evaluate(event());
    expect(result.status).toBe('pass');
    if (result.status !== 'pass') return;
    expect(result.intent).toBe('laya_screened');
    expect(result.traceId).toBeDefined();
    expect(result.detail).toMatchObject({
      mode: 'versioned',
      schemaName: 'prebus_event_screening',
      schemaVersion: DECISION_SCHEMA_VERSION,
      taskId: 'TASK-9',
      authoritative: false,
      authorized: false,
      confidence: 0.95,
      abstained: false,
      ambiguous: false,
    });
    expect(result.detail?.checkpointId).toContain('convaiinnovations/laya@');
    expect(result.detail?.requestId).toBe(captured.request?.requestId);
    expect(result.detail?.traceId).toBe(captured.request?.traceId);

    const sent = captured.request!;
    expect(sent).toMatchObject({
      schemaName: 'prebus_event_screening',
      schemaVersion: DECISION_SCHEMA_VERSION,
      taskId: 'TASK-9',
      correlationId: 'corr-s1',
      traceId: result.traceId,
    });
    expect(sent.requestId).toMatch(/^req-/);
    expect(sent.text).toContain('Build passed for org Acme');
    expect(sent.payload).toMatchObject({
      aggregateType: 'task',
      aggregateId: 'TASK-9',
      eventType: 'task.status_changed',
      correlationId: 'corr-s1',
    });
    expect((captured.init?.headers as Record<string, string>)['x-laya-trace-id']).toBe(result.traceId);
    expect(JSON.stringify(sent)).not.toContain('authorized: true');
  });

  it.each([
    [
      'abstention',
      { selectedDecision: null, probabilities: null, abstention: { abstained: true, reason: 'unsure' }, validationStatus: 'abstained' },
      /abstain/i,
    ],
    ['low confidence', { probabilities: { screen_pass: 0.2, defer: 0.8 } }, /below threshold/i],
    ['invalid schema version', { schemaVersion: '9.9.9' }, /invalid_schema/i],
    ['unknown category', { selectedDecision: 'allow_everything', probabilities: { allow_everything: 0.99 } }, /unknown_category/i],
    ['missing prediction set', { predictionSet: null }, /invalid_output/i],
    ['empty prediction set', { predictionSet: [] }, /invalid_output/i],
    ['missing probability distribution', { probabilities: null }, /invalid_output/i],
    ['ambiguous prediction set', { predictionSet: ['screen_pass', 'defer'] }, /ambiguous/i],
    ['trace mismatch', { traceId: 'different-trace-id' }, /traceId mismatch/i],
    ['malformed contract', { validationStatus: 'invalid' }, /invalid_output/i],
    ['malformed versioned contract never falls back to legacy', { authoritative: true, allowed: true }, /invalid_output/i],
    ['defer decision', { selectedDecision: 'defer', probabilities: { screen_pass: 0.2, defer: 0.8 }, predictionSet: ['defer'] }, /deferred/i],
  ] as const)('fails closed on %s', async (_label, overrides, pattern) => {
    const fetchImpl = versionedFetch(overrides as Record<string, unknown>);
    const filter = createLayaSemanticFilter({ layaUrl: 'http://127.0.0.1:8090/classify', fetchImpl, minConfidence: 0.6 });
    const decision = await filter(ctx(), new AbortController().signal);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.reason).toMatch(pattern);
    expect(decision.reason).toMatch(/\[trace [0-9a-f]+;/i);
    expect(decision.traceId).toBeDefined();
    expect(decision.detail).toMatchObject({ mode: 'versioned', authoritative: false, authorized: false });
  });

  it('fails closed through PreBusFilter for a malformed contract response and carries trace linkage on defer', async () => {
    const fetchImpl = versionedFetch({ schemaVersion: '9.9.9' });
    const filter = createPreBusFilterFromEnv(
      { PIPELINE_SYSTEM1_PREBUS_ENGINE: 'laya', PIPELINE_LAYA_URL: 'http://127.0.0.1:8090/classify' },
      { fetchImpl, minConfidence: 0.6 }
    );
    const result = await filter.evaluate(event());
    expect(result.status).toBe('defer');
    if (result.status !== 'defer') return;
    expect(result.code).toBe('semantic_rejected');
    expect(result.reason).toMatch(/invalid_schema/i);
    expect(result.traceId).toBeDefined();
    expect(result.detail).toMatchObject({ mode: 'versioned', validationCode: 'invalid_schema', authorized: false });
  });

  it('keeps legacy response compatibility while attaching trace linkage detail', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ allowed: true, intent: 'status_update', entities: ['TASK-9'], confidence: 0.94 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const filter = createLayaSemanticFilter({ layaUrl: 'http://127.0.0.1:8090/classify', fetchImpl, minConfidence: 0.6 });
    const decision = await filter(ctx(), new AbortController().signal);
    expect(decision.allowed).toBe(true);
    if (!decision.allowed) return;
    expect(decision).toMatchObject({ intent: 'status_update', entities: ['TASK-9'], confidence: 0.94 });
    expect(decision.traceId).toBeDefined();
    expect(decision.detail).toMatchObject({ mode: 'legacy', authoritative: false, authorized: false, selectedDecision: 'status_update' });

    const lowConf = createLayaSemanticFilter({
      layaUrl: 'http://127.0.0.1:8090/classify',
      minConfidence: 0.6,
      fetchImpl: (async () => new Response(JSON.stringify({ allowed: true, confidence: 0.2 }), { status: 200 })) as unknown as typeof fetch,
    });
    const low = await lowConf(ctx(), new AbortController().signal);
    expect(low.allowed).toBe(false);
    if (low.allowed) return;
    expect(low.reason).toMatch(/below threshold/i);
    expect(low.detail?.mode).toBe('legacy');
  });

  it('fails closed on HTTP errors and never treats unknown shapes as permission', async () => {
    const httpError = createLayaSemanticFilter({
      layaUrl: 'http://127.0.0.1:8090/classify',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { code: 'model_not_loaded', message: 'not loaded' } }), { status: 503 })) as unknown as typeof fetch,
    });
    const errDecision = await httpError(ctx(), new AbortController().signal);
    expect(errDecision.allowed).toBe(false);
    if (!errDecision.allowed) {
      expect(errDecision.reason).toMatch(/HTTP 503/);
      expect(errDecision.detail?.validationCode).toBe('model_not_loaded');
      expect(errDecision.detail?.reason).toMatch(/HTTP 503/);
    }

    const unknownShape = createLayaSemanticFilter({
      layaUrl: 'http://127.0.0.1:8090/classify',
      fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch,
    });
    const shapeDecision = await unknownShape(ctx(), new AbortController().signal);
    expect(shapeDecision.allowed).toBe(false);
    if (!shapeDecision.allowed)
      expect(shapeDecision.reason).toMatch(/neither a versioned contract response nor a legacy decision/i);
  });
});

describe('Laya Phase 2 — Python service static and live smoke checks', () => {
  const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const root = process.cwd();

  it('compiles every deploy/laya Python module', () => {
    const dir = join(root, 'deploy', 'laya');
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.py'))
      .map((name) => join(dir, name));
    expect(files.length).toBeGreaterThanOrEqual(3);
    expect(() => execFileSync(python, ['-m', 'py_compile', ...files], { cwd: root, stdio: 'pipe', timeout: 30_000 })).not.toThrow();
  });

  it('serves /health and fails closed with 503 model_not_loaded on the default unavailable backend', () => {
    const smokeScript = `
import json, os, sys, threading, urllib.error, urllib.request
sys.path.insert(0, os.path.join(os.getcwd(), "deploy", "laya"))
import app
from backend import ConfigError, create_backend, load_config

for bad in ({"LAYA_BACKEND": "laya"}, {"LAYA_BACKEND": "laya", "LAYA_MODEL_REVISION": "main", "LAYA_PACKAGE_VERSION": "1.2.3"}, {"LAYA_BACKEND": "bogus"}):
    try:
        load_config(bad)
        raise SystemExit("expected ConfigError for " + repr(bad))
    except ConfigError:
        pass
cfg = load_config({"LAYA_BACKEND": "laya", "LAYA_MODEL_REVISION": "a" * 40, "LAYA_PACKAGE_VERSION": "1.2.3"})
assert cfg.model_id == "convaiinnovations/laya", cfg
assert cfg.model_revision == "a" * 40
try:
    create_backend(cfg)
    raise SystemExit("expected ConfigError for missing pinned package")
except ConfigError as exc:
    assert "not installed" in str(exc), str(exc)

server = app.create_server("127.0.0.1", 0, env={"LAYA_BACKEND": "unavailable", "LAYA_QUIET": "1"})
port = server.server_address[1]
thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
thread.start()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
base = "http://127.0.0.1:%d" % port

def call(method, path, body=None, raw=None):
    data = raw if raw is not None else (json.dumps(body).encode("utf-8") if body is not None else None)
    req = urllib.request.Request(base + path, data=data, method=method, headers={"content-type": "application/json", "x-laya-trace-id": "smoke-trace"})
    try:
        with opener.open(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))

status, health = call("GET", "/health")
assert status == 200 and health["backend"] == "unavailable" and health["modelLoaded"] is False and health["status"] == "model_not_loaded", (status, health)
status, error = call("POST", "/decide", {"requestId": "req-1", "taskId": "task-1", "schemaName": "task_classification", "schemaVersion": "1.0.0", "text": "Fix the login bug", "traceId": "smoke-trace"})
assert status == 503 and error["error"]["code"] == "model_not_loaded", (status, error)
status, prebus = call("POST", "/classify", {"requestId": "req-2", "taskId": "task-2", "schemaName": "prebus_event_screening", "schemaVersion": "1.0.0", "text": "event text", "traceId": "smoke-trace"})
assert status == 503 and prebus["error"]["code"] == "model_not_loaded", (status, prebus)
status, legacy = call("POST", "/classify", {"aggregateType": "task", "aggregateId": "T-1", "eventType": "task.x", "correlationId": "c1", "text": "payload", "payload": {}})
assert status == 503 and legacy["error"]["code"] == "model_not_loaded", (status, legacy)
status, malformed = call("POST", "/decide", raw=b"{invalid")
assert status == 400 and malformed["error"]["code"] == "malformed_request", (status, malformed)
status, unknown = call("POST", "/decide", {"requestId": "req-3", "taskId": "task-1", "schemaName": "nope", "schemaVersion": "1.0.0", "text": "x"})
assert status == 400 and unknown["error"]["code"] == "invalid_schema", (status, unknown)
status, wrong_version = call("POST", "/decide", {"requestId": "req-4", "taskId": "task-1", "schemaName": "task_classification", "schemaVersion": "9.0.0", "text": "x"})
assert status == 400 and wrong_version["error"]["code"] == "invalid_schema", (status, wrong_version)
status, empty = call("POST", "/decide", {"requestId": "req-5", "taskId": "task-1", "schemaName": "task_classification", "schemaVersion": "1.0.0", "text": "   "})
assert status == 400 and empty["error"]["code"] == "unsupported_input", (status, empty)
status, missing = call("GET", "/nope")
assert status == 404, (status, missing)
server.shutdown()
thread.join(3)
server.server_close()
server.state.close()
assert not thread.is_alive()
print("PY_SMOKE_OK")
`;
    const output = execFileSync(python, ['-c', smokeScript], {
      cwd: root,
      env: { ...process.env, LAYA_BACKEND: 'unavailable', LAYA_QUIET: '1' },
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(output).toContain('PY_SMOKE_OK');
  });
});
