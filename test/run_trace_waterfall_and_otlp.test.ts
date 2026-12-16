import { describe, it, expect, vi } from 'vitest';
import { RunTraceCollector, toOtlpPayload, exportOtlpTrace } from '../src/core/telemetry/trace_store.js';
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
});
