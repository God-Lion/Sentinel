import { describe, expect, it } from 'vitest';
import type { RunTrace, TraceDiagnostic } from '../src/core/telemetry/trace_store.js';
import {
  buildTraceCsv,
  buildTraceJsonBundle,
  buildTraceMarkdownReport,
  buildTraceSvg,
} from '../src/ui/services/traceExport.js';

const sampleTrace: RunTrace = {
  traceId: '0123456789abcdef0123456789abcdef',
  initiativeId: 'resp_1_100',
  profile: 'voice',
  status: 'COMPLETED',
  startedAt: 1_000,
  finishedAt: 1_800,
  durationMs: 800,
  spans: [
    { spanId: 's0', name: 'run:resp_1_100', kind: 'run', startMs: 1_000, endMs: 1_800, durationMs: 800, status: 'completed' },
    {
      spanId: 's1',
      parentSpanId: 's0',
      name: 'lane:secondary:decision',
      kind: 'queue',
      startMs: 1_100,
      endMs: 1_220,
      durationMs: 120,
      queueWaitMs: 120,
      computeMs: 0,
      status: 'completed',
      attributes: { lane: 'decision', engine: 'secondary' },
    },
    {
      spanId: 's2',
      parentSpanId: 's0',
      name: 'slm:secondary:ttft, "warm"',
      kind: 'agent',
      startMs: 1_220,
      endMs: 1_620,
      durationMs: 400,
      queueWaitMs: 120,
      computeMs: 400,
      status: 'completed',
      attributes: { lane: 'decision', engine: 'secondary', ttftMs: 400, promptFingerprint: 'system aaaaaaaa' },
    },
  ],
};

const sampleDiagnostic: TraceDiagnostic = {
  signature: 'ok',
  reason: 'Within budget (lane wait 120ms, max TTFT 400ms).',
  laneWaitMs: 120,
  maxTtftMs: 400,
  unexplainedMs: 0,
  promptFingerprintChanged: false,
};

describe('traceExport serializers', () => {
  it('builds a deterministic JSON trace bundle with diagnostic and split timing', () => {
    const parsed = JSON.parse(buildTraceJsonBundle(sampleTrace, sampleDiagnostic));
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.traceId).toBe(sampleTrace.traceId);
    expect(parsed.diagnostic.signature).toBe('ok');
    expect(parsed.spans[2].queueWaitMs).toBe(120);
    expect(parsed.spans[2].computeMs).toBe(400);
  });

  it('escapes commas and quotes per RFC-4180 in CSV export', () => {
    const csv = buildTraceCsv(sampleTrace);
    const lines = csv.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('queueWaitMs,computeMs');
    expect(lines[3]).toContain('"slm:secondary:ttft, ""warm"""');
    expect(lines[3]).toContain('system aaaaaaaa');
  });

  it('generates a Markdown report with queue-wait share, unexplained gap, and span table', () => {
    const md = buildTraceMarkdownReport(sampleTrace, { ...sampleDiagnostic, unexplainedMs: 42 });
    expect(md).toContain('# Trace Report: `resp_1_100`');
    expect(md).toContain('**Queue Wait:** 120 ms (15.0%)');
    expect(md).toContain('**Unexplained Gap:** 42 ms');
    expect(md).toContain('**Diagnostic Signal:** `ok`');
  });

  it('generates a well-formed standalone SVG waterfall escaping XML chars', () => {
    const svg = buildTraceSvg(sampleTrace, sampleDiagnostic);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('q:120/c:400');
    expect(svg).toContain('&quot;warm&quot;');
  });
});
