import { describe, expect, it } from 'vitest';
import {
  buildHardwarePerformanceProfile,
  buildPerformanceBreakdown,
} from '../src/core/telemetry/performance_model.js';
import { runTraceCollector, type RunTrace } from '../src/core/telemetry/trace_store.js';
import { buildSystemSnapshot } from '../src/core/channels/system_snapshot.js';
import type { VramSnapshot } from '../src/core/models/vram_policy.js';

const sampledVram = (overrides: Partial<VramSnapshot> = {}): VramSnapshot => ({
  pressure: 'normal',
  models: [{ name: 'gemma4:12b', sizeBytes: 8_000_000_000, sizeVramBytes: 8_000_000_000 }],
  totalVramMb: 12_000,
  budgetMb: 24_000,
  partialOffload: false,
  activeVoiceSessions: 1,
  sampledAt: 1_000_000,
  ...overrides,
});

function makeVoiceTrace(opts: {
  id: string;
  sttMs: number;
  queueMs: number;
  llmMs: number;
  ttftMs: number;
  ttsMs: number;
  overlap?: boolean;
}): RunTrace {
  const start = 100_000;
  const sttStart = start;
  const sttEnd = sttStart + opts.sttMs;
  const qStart = opts.overlap ? start + 100 : sttEnd;
  const qEnd = qStart + opts.queueMs;
  const llmStart = qEnd;
  const llmEnd = llmStart + opts.llmMs;
  const ttsStart = llmEnd;
  const ttsEnd = ttsStart + opts.ttsMs;
  const total = ttsEnd - start;

  return {
    traceId: opts.id,
    initiativeId: `init-${opts.id}`,
    profile: 'assistant',
    status: 'COMPLETED',
    startedAt: start,
    finishedAt: ttsEnd,
    durationMs: total,
    spans: [
      { spanId: 'root', name: `run:init-${opts.id}`, kind: 'run', startMs: start, endMs: ttsEnd, durationMs: total, status: 'completed' },
      { spanId: 'stt', parentSpanId: 'root', name: 'nemotron:stt', kind: 'voice', startMs: sttStart, endMs: sttEnd, durationMs: opts.sttMs, status: 'completed' },
      { spanId: 'q', parentSpanId: 'root', name: 'lane.wait', kind: 'queue', startMs: qStart, endMs: qEnd, durationMs: opts.queueMs, queueWaitMs: opts.queueMs, status: 'completed' },
      {
        spanId: 'llm',
        parentSpanId: 'root',
        name: 'llm.call',
        kind: 'agent',
        startMs: llmStart,
        endMs: llmEnd,
        durationMs: opts.llmMs,
        computeMs: opts.llmMs,
        status: 'completed',
        attributes: { model: 'gemma4:12b', ttftMs: opts.ttftMs },
      },
      { spanId: 'tts', parentSpanId: 'root', name: 'piper:tts', kind: 'voice', startMs: ttsStart, endMs: ttsEnd, durationMs: opts.ttsMs, status: 'completed' },
    ],
  };
}

describe('Milestone 2: performance intelligence model', () => {
  it('attributes scheduler_stall with high confidence when all telemetry signals are present', () => {
    const trace = makeVoiceTrace({
      id: 'aaaa1111bbbb2222cccc3333dddd4444',
      sttMs: 600,
      queueMs: 1_200,
      llmMs: 2_000,
      ttftMs: 900,
      ttsMs: 250,
    });
    const b = buildPerformanceBreakdown(trace, { vram: sampledVram() });

    expect(b.primaryBottleneck).toBe('scheduler_stall');
    expect(b.missingSignals).toEqual([]);
    expect(b.confidence).toBeGreaterThanOrEqual(0.85);
    expect(b.buckets.map((x) => x.bucket)).toContain('voice_stt');
    expect(b.buckets.map((x) => x.bucket)).toContain('voice_tts');
    expect(b.buckets.map((x) => x.bucket)).toContain('queue_wait');
    expect(b.buckets.map((x) => x.bucket)).toContain('llm_inference');
    expect(b.summary).toContain('scheduler_stall');
  });

  it('reports missingSignals honestly and lowers confidence when telemetry is absent', () => {
    const bareTrace: RunTrace = {
      traceId: 'bare1111bbbb2222cccc3333dddd4444',
      initiativeId: 'init-bare',
      profile: 'assistant',
      status: 'COMPLETED',
      startedAt: 1000,
      finishedAt: 5000,
      durationMs: 4000,
      spans: [{ spanId: 'r', name: 'run:init-bare', kind: 'run', startMs: 1000, endMs: 5000, durationMs: 4000, status: 'completed' }],
    };
    const b = buildPerformanceBreakdown(bareTrace);

    expect(b.missingSignals).toContain('vram_not_sampled');
    expect(b.missingSignals).toContain('ttft_not_recorded');
    expect(b.missingSignals).toContain('no_child_spans');
    expect(b.confidence).toBeLessThanOrEqual(0.25);
  });

  it('flags gpu_vram_pressure when VRAM is high or partially offloaded', () => {
    const trace = makeVoiceTrace({
      id: 'vram1111bbbb2222cccc3333dddd4444',
      sttMs: 400,
      queueMs: 100,
      llmMs: 3_000,
      ttftMs: 1_200,
      ttsMs: 200,
    });
    const b = buildPerformanceBreakdown(trace, {
      vram: sampledVram({ pressure: 'high', totalVramMb: 23_100, partialOffload: true }),
    });
    expect(b.primaryBottleneck).toBe('gpu_vram_pressure');
    expect(b.bottleneckDetail).toContain('partial CPU offload');
  });

  it('aggregates hardware profile percentiles and voice-LLM overlap delta', () => {
    const traces: RunTrace[] = [
      makeVoiceTrace({ id: 't1', sttMs: 500, queueMs: 100, llmMs: 1_000, ttftMs: 400, ttsMs: 200, overlap: false }),
      makeVoiceTrace({ id: 't2', sttMs: 600, queueMs: 100, llmMs: 1_200, ttftMs: 500, ttsMs: 200, overlap: false }),
      makeVoiceTrace({ id: 't3', sttMs: 1_200, queueMs: 900, llmMs: 2_800, ttftMs: 1_500, ttsMs: 300, overlap: true }),
      makeVoiceTrace({ id: 't4', sttMs: 1_100, queueMs: 800, llmMs: 2_500, ttftMs: 1_400, ttsMs: 300, overlap: true }),
      makeVoiceTrace({ id: 't5', sttMs: 550, queueMs: 150, llmMs: 1_100, ttftMs: 450, ttsMs: 200, overlap: false }),
    ];

    const profile = buildHardwarePerformanceProfile(traces, { vram: sampledVram() });
    expect(profile.sampleCount).toBe(5);
    expect(profile.ttft.count).toBe(5);
    expect(profile.ttft.p50Ms).toBe(500);
    expect(profile.byComponent['gemma4:12b']?.count).toBe(5);
    expect(profile.contentionCount).toBe(2);
    expect(profile.overlap.overlappedTraces).toBe(2);
    expect(profile.overlap.nonOverlappedTraces).toBe(3);
    expect(profile.overlap.p95DeltaPct).toBeGreaterThan(0);
    expect(profile.missingSignals).toEqual([]);
  });

  it('includes performance breakdown and profile summary in buildSystemSnapshot', () => {
    const id1 = runTraceCollector.startTrace('init-m2-snap-1', 'assistant');
    runTraceCollector.recordSpan(id1, {
      name: 'lane.wait',
      kind: 'queue',
      startMs: Date.now() - 2_000,
      endMs: Date.now() - 800,
      durationMs: 1_200,
      queueWaitMs: 1_200,
      status: 'completed',
    });
    runTraceCollector.finishTrace('init-m2-snap-1', 'COMPLETED');

    const id2 = runTraceCollector.startTrace('init-m2-snap-2', 'assistant');
    runTraceCollector.recordSpan(id2, {
      name: 'llm.call',
      kind: 'agent',
      startMs: Date.now() - 1_500,
      endMs: Date.now() - 500,
      durationMs: 1_000,
      status: 'completed',
      attributes: { model: 'gemma4:12b', ttftMs: 420 },
    });
    runTraceCollector.finishTrace('init-m2-snap-2', 'COMPLETED');

    const snapshot = buildSystemSnapshot({
      text: 'Why was my last response so slow? Give me latency diagnostics.',
      budgetChars: 12_000,
      toon: false,
    });

    expect(snapshot.topics).toContain('traces');
    expect(snapshot.text).toContain('primary=');
    expect(snapshot.text).toContain('Perf profile (n=');
  });
});
