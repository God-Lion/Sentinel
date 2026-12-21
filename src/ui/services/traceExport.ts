/**
 * Client-side trace export serializers (zero server round-trip):
 * JSON Trace Bundle, RFC-4180 CSV Metrics, Markdown Incident Report, and crisp SVG waterfall.
 * Respects UI boundary rules: uses `import type` only from `src/core/`.
 */
import type { RunTrace, TraceDiagnostic, TraceSpan } from '../../core/telemetry/trace_store.js';

function csvCell(value: unknown): string {
  const s = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function serializeSpanTiming(span: TraceSpan): { dur: number; queueWaitMs: number; computeMs: number } {
  const dur = Math.max(0, span.durationMs ?? ((span.endMs ?? span.startMs) - span.startMs));
  const rawQueue = span.queueWaitMs ?? (typeof span.attributes?.queueWaitMs === 'number' ? span.attributes.queueWaitMs : 0);
  const queueWaitMs = Math.max(0, rawQueue);
  const rawCompute = span.computeMs ?? (typeof span.attributes?.computeMs === 'number' ? span.attributes.computeMs : undefined);
  const computeMs = rawCompute !== undefined ? Math.max(0, rawCompute) : span.kind === 'queue' ? 0 : Math.max(0, dur - queueWaitMs);
  return { dur, queueWaitMs, computeMs };
}

/** Deterministic JSON Trace Bundle including spans, timing breakdown, and optional diagnostic. */
export function buildTraceJsonBundle(trace: RunTrace, diagnostic?: TraceDiagnostic | null): string {
  const spans = trace.spans.map((s) => ({ ...s, ...serializeSpanTiming(s) }));
  return JSON.stringify(
    {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      traceId: trace.traceId,
      initiativeId: trace.initiativeId,
      profile: trace.profile,
      status: trace.status,
      durationMs: trace.durationMs,
      ...(diagnostic ? { diagnostic } : {}),
      ...(trace.cost ? { cost: trace.cost } : {}),
      spans,
    },
    null,
    2
  );
}

/** RFC-4180 escaped flat CSV table of spans for Excel / Pandas / Colab analysis. */
export function buildTraceCsv(trace: RunTrace): string {
  const header = [
    'traceId',
    'initiativeId',
    'spanId',
    'parentSpanId',
    'kind',
    'name',
    'status',
    'startMs',
    'endMs',
    'durationMs',
    'queueWaitMs',
    'computeMs',
    'lane',
    'engine',
    'ttftMs',
    'promptFingerprint',
    'snapshotChars',
  ];
  const rows = trace.spans.map((span) => {
    const { dur, queueWaitMs, computeMs } = serializeSpanTiming(span);
    const attrs = span.attributes ?? {};
    return [
      trace.traceId,
      trace.initiativeId,
      span.spanId,
      span.parentSpanId ?? '',
      span.kind,
      span.name,
      span.status,
      span.startMs,
      span.endMs ?? '',
      dur,
      queueWaitMs,
      computeMs,
      attrs.lane ?? '',
      attrs.engine ?? '',
      attrs.ttftMs ?? '',
      attrs.promptFingerprint ?? attrs.fingerprint ?? '',
      attrs.snapshotChars ?? '',
    ].map(csvCell).join(',');
  });
  return [header.join(','), ...rows].join('\n');
}

/** One-click Markdown incident report summarizing queue wait, TTFT, diagnostic signal, and spans. */
export function buildTraceMarkdownReport(trace: RunTrace, diagnostic?: TraceDiagnostic | null): string {
  const timings = trace.spans.map((s) => ({ s, ...serializeSpanTiming(s) }));
  const totalMs = Math.max(1, trace.durationMs ?? 0);
  const totalQueueMs = timings.reduce((sum, t) => sum + (t.s.kind === 'queue' ? t.queueWaitMs : 0), 0);
  const totalComputeMs = timings.reduce((sum, t) => sum + (t.s.kind === 'run' || t.s.kind === 'queue' ? 0 : t.computeMs), 0);
  const queueShare = ((totalQueueMs / totalMs) * 100).toFixed(1);

  const lines = [
    `# Trace Report: \`${trace.initiativeId}\``,
    '',
    `- **Trace ID:** \`${trace.traceId}\``,
    `- **Profile:** \`${trace.profile}\``,
    `- **Status:** \`${trace.status}\``,
    `- **Total Duration:** ${totalMs} ms`,
    `- **Queue Wait:** ${totalQueueMs} ms (${queueShare}%)`,
    `- **Compute Time:** ${totalComputeMs} ms`,
    ...(diagnostic
      ? [
          `- **Unexplained Gap:** ${diagnostic.unexplainedMs} ms`,
          `- **Diagnostic Signal:** \`${diagnostic.signature}\` — ${diagnostic.reason}`,
        ]
      : []),
    '',
    '| Kind | Span | Status | Duration (ms) | Queue (ms) | Compute (ms) |',
    '|---|---|---|---:|---:|---:|',
    ...timings.map(
      ({ s, dur, queueWaitMs, computeMs }) =>
        `| ${s.kind} | ${s.name} | ${s.status} | ${dur} | ${queueWaitMs} | ${computeMs} |`
    ),
  ];
  return lines.join('\n');
}

const SVG_KIND_COLOR: Record<string, string> = {
  run: '#64748b',
  routing: '#a855f7',
  stage: '#38bdf8',
  agent: '#22c55e',
  tool: '#f59e0b',
  approval: '#ec4899',
  queue: '#fb923c',
  voice: '#06b6d4',
};

/** Standalone vector SVG waterfall suitable for crisp reports and dark/light printing. */
export function buildTraceSvg(trace: RunTrace, diagnostic?: TraceDiagnostic | null): string {
  const width = 820;
  const labelW = 240;
  const trackW = width - labelW - 90;
  const rowH = 22;
  const topPad = 44;
  const spans = trace.spans.slice(0, 40);
  const height = topPad + spans.length * rowH + 20;
  const base = trace.startedAt;
  const total = Math.max(1, trace.durationMs ?? 1);

  const bars = spans
    .map((span, i) => {
      const y = topPad + i * rowH;
      const { dur, queueWaitMs, computeMs } = serializeSpanTiming(span);
      const spanTotal = span.kind !== 'queue' && queueWaitMs > 0 ? queueWaitMs + computeMs : Math.max(1, dur);
      const x = labelW + Math.max(0, Math.min(trackW - 4, ((span.startMs - base) / total) * trackW));
      const barW = Math.max(3, Math.min(labelW + trackW - x, (spanTotal / total) * trackW));
      const qW = span.kind !== 'queue' && queueWaitMs > 0 ? (queueWaitMs / Math.max(1, spanTotal)) * barW : 0;
      const color = span.status === 'failed' ? '#ef4444' : (SVG_KIND_COLOR[span.kind] ?? '#64748b');
      const label = `[${span.kind}] ${span.name}`.slice(0, 34);
      const timeTxt = span.kind === 'queue' ? `w:${queueWaitMs}ms` : queueWaitMs > 0 ? `q:${queueWaitMs}/c:${computeMs}` : `${dur}ms`;
      return [
        `<text x="12" y="${y + 13}" font-family="monospace" font-size="11" fill="#1e293b">${escapeXml(label)}</text>`,
        `<rect x="${labelW}" y="${y + 4}" width="${trackW}" height="10" rx="3" fill="#e2e8f0"/>`,
        qW > 0 ? `<rect x="${x.toFixed(1)}" y="${y + 4}" width="${qW.toFixed(1)}" height="10" rx="2" fill="#fb923c"/>` : '',
        `<rect x="${(x + qW).toFixed(1)}" y="${y + 4}" width="${Math.max(1, barW - qW).toFixed(1)}" height="10" rx="2" fill="${color}"/>`,
        `<text x="${labelW + trackW + 8}" y="${y + 13}" font-family="monospace" font-size="10" fill="#475569">${escapeXml(timeTxt)}</text>`,
      ].join('');
    })
    .join('\n');

  const subtitle = diagnostic ? ` | signal: ${diagnostic.signature}` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="100%" height="100%" fill="#ffffff"/>
<text x="12" y="20" font-family="sans-serif" font-size="13" font-weight="700" fill="#0f172a">Trace ${escapeXml(trace.initiativeId)} (${total}ms${escapeXml(subtitle)})</text>
<text x="12" y="34" font-family="monospace" font-size="10" fill="#64748b">traceId: ${escapeXml(trace.traceId)} | spans: ${spans.length}</text>
${bars}
</svg>`;
}

export function downloadTraceJson(trace: RunTrace, diagnostic?: TraceDiagnostic | null): void {
  triggerDownload(new Blob([buildTraceJsonBundle(trace, diagnostic)], { type: 'application/json' }), `trace-${trace.initiativeId}.bundle.json`);
}

export function downloadTraceCsv(trace: RunTrace): void {
  triggerDownload(new Blob([buildTraceCsv(trace)], { type: 'text/csv;charset=utf-8' }), `trace-${trace.initiativeId}.csv`);
}

export function downloadTraceMarkdown(trace: RunTrace, diagnostic?: TraceDiagnostic | null): void {
  triggerDownload(new Blob([buildTraceMarkdownReport(trace, diagnostic)], { type: 'text/markdown;charset=utf-8' }), `trace-${trace.initiativeId}.md`);
}

export function downloadTraceSvg(trace: RunTrace, diagnostic?: TraceDiagnostic | null): void {
  triggerDownload(new Blob([buildTraceSvg(trace, diagnostic)], { type: 'image/svg+xml;charset=utf-8' }), `trace-${trace.initiativeId}.svg`);
}
