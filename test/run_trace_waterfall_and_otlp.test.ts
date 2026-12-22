import { describe, it, expect, vi } from 'vitest';
import { RunTraceCollector, computeUnexplainedGapMs, currentTraceId, diagnoseTraceSignature, newOtlpTraceId, runWithTraceId, toOtlpPayload, exportOtlpTrace } from '../src/core/telemetry/trace_store.js';
import { estimateDetailedCost } from '../src/core/config/model_pricing.js';

describe('run_trace_waterfall and OTLP export', () => {
  it('captures stage, agent, tool, routing, and approval spans with deterministic timestamps', () => {
    let clockMs = 1_000_000;
    const collector = new RunTraceCollector(() => clockMs);

    collector.startTrace('init-trace-1', 'software_engineering');
    clockMs += 100;
    collector.recordServerEvent('init-trace-1', { type: 'log', level: 'info', component: 'IntentRouter', message: 'bugfix route' });
    clockMs += 50;
    collector.recordServerEvent('init-trace-1', { type: 'node', kind: 'stage', name: 'implementation', status: 'started' });
    clockMs += 20;
    collector.recordServerEvent('init-trace-1', { type: 'node', kind: 'agent', name: 'engineer', status: 'started' });
    clockMs += 10;
    collector.recordServerEvent('init-trace-1', { type: 'tool', agent: 'engineer', tool: 'read_workspace_file', args: 'src/a.ts' });
    clockMs += 40;
    collector.recordServerEvent('init-trace-1', { type: 'tool_result', agent: 'engineer', tool: 'read_workspace_file', ok: true, ms: 40 });
    clockMs += 30;
    collector.recordServerEvent('init-trace-1', { type: 'node', kind: 'agent', name: 'engineer', status: 'completed' });
    clockMs += 50;
    collector.recordServerEvent('init-trace-1', { type: 'node', kind: 'stage', name: 'implementation', status: 'completed' });

    const cost = estimateDetailedCost(
      {
        promptTokens: 500_000,
        completionTokens: 100_000,
        totalTokens: 600_000,
        calls: 2,
        estimatedCalls: 0,
        byModel: {
          local: { promptTokens: 500_000, completionTokens: 100_000, totalTokens: 600_000, calls: 2 },
        },
      },
      { env: {} as NodeJS.ProcessEnv, referenceFrontierModel: 'gemini-2.5-flash' },
    );

    const trace = collector.finishTrace('init-trace-1', 'EXECUTED_SUCCESSFULLY', cost)!;
    expect(trace).toBeDefined();
    expect(trace.durationMs).toBe(300);
    expect(trace.spans.map((s) => s.kind)).toEqual(['run', 'routing', 'stage', 'agent', 'tool']);
    expect(trace.spans[4]?.durationMs).toBe(40);

    const savings = collector.savingsSummary();
    expect(savings.runsTracked).toBe(1);
    expect(savings.totalLocalTokens).toBe(600_000);
    expect(savings.totalSlmSavingsUsd).toBeGreaterThan(0);
  });

  it('converts traces to OTLP resourceSpans and posts to configured collector endpoint', async () => {
    let t = 5_000;
    const collector = new RunTraceCollector(() => t);
    collector.startTrace('init-otlp', 'assistant');
    t += 250;
    const trace = collector.finishTrace('init-otlp', 'COMPLETED')!;

    const otlp = toOtlpPayload(trace);
    expect(otlp.resourceSpans).toHaveLength(1);
    expect(otlp.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.traceId).toBe(trace.traceId);

    const mockFetch = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch;
    const ok = await exportOtlpTrace(trace, { endpoint: 'http://localhost:4318/v1/traces', fetch: mockFetch });
    expect(ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const skipped = await exportOtlpTrace(trace, { endpoint: '' });
    expect(skipped).toBe(false);
  });

  it('unifies traceId across voice STT, intent, lane queue wait, TTFT, and TTS first-chunk spans with queue/compute OTLP attributes', () => {
    let t = 10_000;
    const collector = new RunTraceCollector(() => t);
    const traceId = newOtlpTraceId();
    collector.startTrace('resp_1_10000', 'voice', traceId);

    runWithTraceId(traceId, () => {
      expect(currentTraceId()).toBe(traceId);
      collector.recordSpan(currentTraceId(), { name: 'voice:stt', kind: 'voice', startMs: t, endMs: t + 120, durationMs: 120, computeMs: 120, status: 'completed' });
      t += 120;
      collector.recordSpan(currentTraceId(), { name: 'intent:classify', kind: 'routing', startMs: t, endMs: t + 35, durationMs: 35, computeMs: 35, status: 'completed' });
      t += 35;
      collector.recordSpan(currentTraceId(), { name: 'lane:secondary:decision', kind: 'queue', startMs: t, endMs: t + 80, durationMs: 80, queueWaitMs: 80, computeMs: 0, status: 'completed', attributes: { lane: 'decision' } });
      t += 80;
      collector.recordSpan(currentTraceId(), { name: 'slm:secondary:ttft', kind: 'agent', startMs: t, endMs: t + 210, durationMs: 210, queueWaitMs: 80, computeMs: 210, status: 'completed' });
      t += 210;
      collector.recordSpan(currentTraceId(), { name: 'voice:tts_first_chunk', kind: 'voice', startMs: t, endMs: t + 95, durationMs: 95, computeMs: 95, status: 'completed' });
      t += 95;
    });

    const trace = collector.finishTrace('resp_1_10000', 'COMPLETED')!;
    expect(trace.traceId).toBe(traceId);
    expect(collector.getTrace(traceId)?.initiativeId).toBe('resp_1_10000');
    expect(trace.spans.map((s) => s.name)).toEqual([
      'run:resp_1_10000',
      'voice:stt',
      'intent:classify',
      'lane:secondary:decision',
      'slm:secondary:ttft',
      'voice:tts_first_chunk',
    ]);

    const otlp = toOtlpPayload(trace);
    const spans = otlp.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans.every((s) => s.traceId === traceId)).toBe(true);
    const ttftSpan = spans.find((s) => s.name === 'slm:secondary:ttft')!;
    expect(ttftSpan.attributes.find((a) => a.key === 'queue_wait_ms')?.value.intValue).toBe('80');
    expect(ttftSpan.attributes.find((a) => a.key === 'compute_ms')?.value.intValue).toBe('210');
  });

  it('classifies scheduler_stall, prefix_cache_miss, and model_reload_or_vram_thrash signatures', () => {
    const makeTrace = (spans: Array<Record<string, unknown>>) => ({
      traceId: newOtlpTraceId(),
      initiativeId: 'diag',
      profile: 'voice',
      status: 'COMPLETED',
      startedAt: 0,
      spans: spans.map((s, i) => ({ spanId: `s${i}`, status: 'completed' as const, startMs: 0, ...s })) as any,
    });

    const stall = diagnoseTraceSignature(
      makeTrace([{ name: 'lane:primary:decision', kind: 'queue', durationMs: 900, queueWaitMs: 900 }]),
      { gpuUtilPct: 15 }
    );
    expect(stall.signature).toBe('scheduler_stall');

    const miss = diagnoseTraceSignature(
      makeTrace([
        { name: 'lane:primary:decision', kind: 'queue', durationMs: 20, queueWaitMs: 20 },
        { name: 'slm:primary:ttft', kind: 'agent', durationMs: 4200, computeMs: 4200, attributes: { ttftMs: 4200, promptFingerprint: 'system bbbbbbbb' } },
      ]),
      { previousPromptFingerprint: 'system aaaaaaaa' }
    );
    expect(miss.signature).toBe('prefix_cache_miss');

    const reload = diagnoseTraceSignature(
      makeTrace([
        { name: 'lane:primary:decision', kind: 'queue', durationMs: 20, queueWaitMs: 20 },
        { name: 'slm:primary:ttft', kind: 'agent', durationMs: 4200, computeMs: 4200, attributes: { ttftMs: 4200, promptFingerprint: 'system aaaaaaaa' } },
      ]),
      { previousPromptFingerprint: 'system aaaaaaaa' }
    );
    expect(reload.signature).toBe('model_reload_or_vram_thrash');

    const ok = diagnoseTraceSignature(
      makeTrace([
        { name: 'lane:secondary:decision', kind: 'queue', durationMs: 5, queueWaitMs: 5 },
        { name: 'slm:secondary:ttft', kind: 'agent', durationMs: 400, computeMs: 400, attributes: { ttftMs: 400, promptFingerprint: 'system aaaaaaaa' } },
      ]),
      { previousPromptFingerprint: 'system aaaaaaaa' }
    );
    expect(ok.signature).toBe('ok');
  });

  it('computes unexplained gap using merged span union so parallel spans do not double-count', () => {
    const gap = computeUnexplainedGapMs({
      traceId: newOtlpTraceId(),
      initiativeId: 'gap-test',
      profile: 'voice',
      status: 'COMPLETED',
      startedAt: 0,
      finishedAt: 1000,
      durationMs: 1000,
      spans: [
        { spanId: 'r', name: 'run', kind: 'run', startMs: 0, endMs: 1000, durationMs: 1000, status: 'completed' },
        { spanId: 'a', name: 'a', kind: 'voice', startMs: 0, endMs: 300, durationMs: 300, status: 'completed' },
        // Overlaps [100, 300] so merged union is [0, 500] = 500ms, leaving 500ms unexplained
        { spanId: 'b', name: 'b', kind: 'routing', startMs: 100, endMs: 500, durationMs: 400, status: 'completed' },
        { spanId: 'c', name: 'c', kind: 'agent', startMs: 800, endMs: 950, durationMs: 150, status: 'completed' },
      ],
    });
    expect(gap).toBe(350);
  });

  it('marks incomplete traces and unended spans honestly in OTLP instead of synthesizing Date.now()', () => {
    const collector = new RunTraceCollector(() => 10_000);
    collector.startTrace('init-open', 'voice');
    const trace = collector.getTrace('init-open')!;
    expect(trace.finishedAt).toBeUndefined();

    const otlp = toOtlpPayload(trace);
    const resAttrs = otlp.resourceSpans[0]!.resource.attributes;
    expect(resAttrs.find((a) => a.key === 'agent_pipline.trace_incomplete')?.value.boolValue).toBe(true);

    const rootSpan = otlp.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    expect(rootSpan.endTimeUnixNano).toBe('0');
    expect(rootSpan.attributes.find((a) => a.key === 'agent_pipline.span_ended')?.value.boolValue).toBe(false);
    expect(rootSpan.attributes.find((a) => a.key === 'agent_pipline.span_incomplete')?.value.boolValue).toBe(true);
    expect(rootSpan.attributes.find((a) => a.key === 'agent_pipline.span_status')?.value.stringValue).toBe('running');
  });
});
