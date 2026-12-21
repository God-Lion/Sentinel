import { describe, expect, it } from 'vitest';
import { A2AAuditLog } from '../src/core/a2a/audit.js';
import type { SlmModelTelemetry } from '../src/core/models/slm_lanes.js';
import type { VramSnapshot } from '../src/core/models/vram_policy.js';
import {
  chooseExecutionRoute,
  recordAdaptiveRouteDecision,
} from '../src/core/telemetry/adaptive_orchestrator.js';
import { classifySpanBucket, type HardwarePerformanceProfile } from '../src/core/telemetry/performance_model.js';
import { RunTraceCollector } from '../src/core/telemetry/trace_store.js';

const lane = (overrides: Partial<SlmModelTelemetry>): SlmModelTelemetry => ({
  id: 'primary',
  model: 'gemma4:12b',
  baseUrl: 'http://127.0.0.1:11434',
  state: 'idle',
  inflight: 0,
  slots: 1,
  queueDepth: 0,
  activeLanes: [],
  reachable: true,
  loadedInVram: true,
  seq: 1,
  updatedAt: 1000,
  ...overrides,
});

const vram = (overrides: Partial<VramSnapshot> = {}): VramSnapshot => ({
  pressure: 'normal',
  models: [],
  totalVramMb: 12_000,
  budgetMb: 24_000,
  partialOffload: false,
  activeVoiceSessions: 0,
  sampledAt: 1000,
  ...overrides,
});

describe('Milestone 4: adaptive orchestrator', () => {
  it('routes simple tasks to the decision lane and healthy secondary engine', () => {
    const decision = chooseExecutionRoute({
      taskComplexity: 'simple',
      vram: vram(),
      slmLanes: [
        lane({ id: 'primary', model: 'gemma4:12b' }),
        lane({ id: 'secondary', model: 'qwen3:8b' }),
      ],
    });

    expect(decision.selectedEngine).toBe('secondary');
    expect(decision.selectedLane).toBe('decision');
    expect(decision.multiAgentRecommended).toBe(false);
    expect(decision.degraded).toBe(false);
    expect(decision.governanceRespected).toBe(true);
    expect(decision.reasons.length).toBeGreaterThanOrEqual(2);
  });

  it('spills complex tasks to frontier when VRAM is hot and keeps multi-agent enabled', () => {
    const decision = chooseExecutionRoute({
      taskComplexity: 'complex',
      frontierAvailable: true,
      vram: vram({ pressure: 'high', partialOffload: true, totalVramMb: 23_500 }),
      slmLanes: [lane({ id: 'primary', model: 'gemma4:12b' })],
    });

    expect(decision.selectedEngine).toBe('frontier');
    expect(decision.multiAgentRecommended).toBe(true);
    expect(decision.governanceRespected).toBe(true);
    expect(decision.reasons.some((r) => /frontier/i.test(r))).toBe(true);
  });

  it('serializes voice before LLM when historical overlap p95 delta is high', () => {
    const profile: HardwarePerformanceProfile = {
      sampleCount: 10,
      totalDuration: { count: 10, p50Ms: 2_000, p95Ms: 5_000, maxMs: 6_000 },
      ttft: { count: 10, p50Ms: 600, p95Ms: 1_800, maxMs: 2_200 },
      byBucket: {},
      byComponent: {},
      contentionCount: 3,
      contentionRatePct: 30,
      diagnosticCounts: { scheduler_stall: 3 },
      overlap: {
        overlappedTraces: 3,
        nonOverlappedTraces: 7,
        overlappedP50Ms: 3_500,
        overlappedP95Ms: 6_000,
        nonOverlappedP50Ms: 1_800,
        nonOverlappedP95Ms: 4_000,
        p95DeltaPct: 50,
      },
      missingSignals: [],
    };

    const decision = chooseExecutionRoute({
      taskComplexity: 'moderate',
      requiresVoice: true,
      sensitive: true,
      vram: vram(),
      profile,
    });

    expect(decision.serializeVoiceBeforeLlm).toBe(true);
    expect(decision.multiAgentRecommended).toBe(true);
    expect(decision.governanceRespected).toBe(true);
    expect(decision.reasons.some((r) => /\+50%/.test(r))).toBe(true);
    expect(decision.reasons.some((r) => /Governance restriction/i.test(r))).toBe(true);
  });

  it('records routing decision to both RunTraceCollector and A2AAuditLog', () => {
    const collector = new RunTraceCollector(() => 50_000);
    const audit = new A2AAuditLog(':memory:', () => 50_000);
    const traceId = collector.startTrace('init-m4-route', 'assistant');

    const decision = chooseExecutionRoute({
      taskComplexity: 'moderate',
      vram: vram({ pressure: 'high' }),
      slmLanes: [
        lane({ id: 'primary', model: 'gemma4:12b' }),
        lane({ id: 'secondary', model: 'qwen3:8b' }),
      ],
      now: 50_000,
    });

    recordAdaptiveRouteDecision(traceId, decision, { collector, audit });

    const trace = collector.getTrace(traceId)!;
    const routingSpan = trace.spans.find((s) => s.name === 'AdaptiveOrchestrator');
    expect(routingSpan).toBeDefined();
    expect(routingSpan!.kind).toBe('routing');
    expect(routingSpan!.attributes?.selectedEngine).toBe('secondary');

    const events = audit.trace(traceId);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('routing_decision');
    expect(events[0]!.target).toBe('secondary');
    expect(events[0]!.detail?.governanceRespected).toBe(true);

    audit.close();
  });

  it('records shadow vs actual divergence fields and excludes shadow spans from latency buckets', () => {
    const collector = new RunTraceCollector(() => 60_000);
    const traceId = collector.startTrace('init-m4-shadow', 'assistant');
    const decision = chooseExecutionRoute({
      taskComplexity: 'simple',
      requiresVoice: true,
      slmLanes: [
        lane({ id: 'primary', model: 'gemma4:12b' }),
        lane({ id: 'secondary', model: 'qwen3:8b' }),
      ],
      now: 60_000,
    });

    recordAdaptiveRouteDecision(traceId, decision, {
      collector,
      shadow: true,
      taskComplexity: 'simple',
      requiresVoice: true,
      actualEngine: 'primary',
      actualLane: 'decision',
    });

    const span = collector.getTrace(traceId)!.spans.find((s) => s.name === 'AdaptiveOrchestrator:shadow')!;
    expect(span).toBeDefined();
    expect(span.attributes).toMatchObject({
      shadow: true,
      shadowEngine: 'secondary',
      shadowLane: 'decision',
      actualEngine: 'primary',
      actualLane: 'decision',
      taskComplexity: 'simple',
      requiresVoice: true,
      disagreed: true,
    });
    expect(classifySpanBucket(span)).toBeUndefined();
  });
});
