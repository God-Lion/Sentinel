#!/usr/bin/env node
/**
 * M6 Step 4 — Colab L4 Validation & Baseline Comparison Script.
 *
 * Usage:
 *   node scripts/m6_canary_validate.mjs --url http://127.0.0.1:8787 --out .pipeline/evals/m6_baseline.json
 *   node scripts/m6_canary_validate.mjs --url http://127.0.0.1:8787 --baseline .pipeline/evals/m6_baseline.json --out .pipeline/evals/m6_candidate.json
 *
 * Captures:
 *   - nvidia-smi hardware ground truth (if available on host)
 *   - /api/observability/performance, /optimizations, /improvement-drafts, /traces
 *   - Presence of live slm:primary:ttft, slm:secondary:ttft, voice:stt, voice:tts_first_chunk spans
 *   - Shadow vs. actual AdaptiveOrchestrator disagreement rate
 *   - Optional baseline vs. candidate comparison matching compareAgainstBaseline()
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function parseArgs(argv) {
  const args = { url: 'http://127.0.0.1:8787', out: '.pipeline/evals/m6_report.json', baseline: undefined, limit: 50 };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--url' && argv[i + 1]) args.url = argv[++i].replace(/\/+$/, '');
    else if (k === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (k === '--baseline' && argv[i + 1]) args.baseline = argv[++i];
    else if (k === '--limit' && argv[i + 1]) args.limit = Math.max(1, Math.min(Number(argv[++i]) || 50, 100));
  }
  return args;
}

function sampleNvidiaSmi() {
  try {
    const raw = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (!raw) return null;
    const [name, gpuUtilPct, vramUsedMb, vramTotalMb, tempC, powerW] = raw.split('\n')[0].split(',').map((s) => s.trim());
    return {
      sampledAt: Date.now(),
      name,
      gpuUtilPct: Number(gpuUtilPct),
      vramUsedMb: Number(vramUsedMb),
      vramTotalMb: Number(vramTotalMb),
      tempC: Number(tempC),
      powerW: Number(powerW),
    };
  } catch {
    return null;
  }
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function summarizeTraces(traces) {
  const spanChecks = {
    primarySlmCount: 0,
    primaryHasModel: 0,
    primaryHasTtft: 0,
    primaryHasGeneration: 0,
    primaryHasVram: 0,
    secondarySlmCount: 0,
    secondaryHasModel: 0,
    secondaryHasTtft: 0,
    secondaryHasGeneration: 0,
    secondaryHasVram: 0,
    voiceSttCount: 0,
    voiceTtsCount: 0,
  };
  const shadow = { total: 0, disagreed: 0, engineDisagreed: 0, laneDisagreed: 0, byPair: {} };
  let failedRuns = 0;

  for (const t of traces) {
    if (/FAIL|ERROR|REJECT/i.test(String(t.status ?? ''))) failedRuns += 1;
    for (const s of t.spans ?? []) {
      const a = s.attributes ?? {};
      if (s.name === 'slm:primary:ttft') {
        spanChecks.primarySlmCount++;
        if (a.model) spanChecks.primaryHasModel++;
        if (typeof a.ttftMs === 'number') spanChecks.primaryHasTtft++;
        if (typeof a.generationMs === 'number') spanChecks.primaryHasGeneration++;
        if (typeof a.vramMb === 'number') spanChecks.primaryHasVram++;
      } else if (s.name === 'slm:secondary:ttft') {
        spanChecks.secondarySlmCount++;
        if (a.model) spanChecks.secondaryHasModel++;
        if (typeof a.ttftMs === 'number') spanChecks.secondaryHasTtft++;
        if (typeof a.generationMs === 'number') spanChecks.secondaryHasGeneration++;
        if (typeof a.vramMb === 'number') spanChecks.secondaryHasVram++;
      } else if (s.name === 'voice:stt') {
        spanChecks.voiceSttCount++;
      } else if (s.name === 'voice:tts_first_chunk') {
        spanChecks.voiceTtsCount++;
      } else if (s.name === 'AdaptiveOrchestrator:shadow' || a.shadow === true) {
        shadow.total++;
        if (a.disagreed === true) shadow.disagreed++;
        if (a.shadowEngine && a.actualEngine && a.shadowEngine !== a.actualEngine) shadow.engineDisagreed++;
        if (a.shadowLane && a.actualLane && a.shadowLane !== a.actualLane) shadow.laneDisagreed++;
        const pair = `${a.shadowEngine ?? '?'}:${a.shadowLane ?? '?'} -> ${a.actualEngine ?? '?'}:${a.actualLane ?? '?'}`;
        shadow.byPair[pair] = (shadow.byPair[pair] ?? 0) + 1;
      }
    }
  }

  return {
    traceCount: traces.length,
    failedRuns,
    failureRatePct: traces.length > 0 ? Math.round((failedRuns / traces.length) * 1000) / 10 : 0,
    spanChecks,
    shadow: {
      ...shadow,
      disagreementRatePct: shadow.total > 0 ? Math.round((shadow.disagreed / shadow.total) * 1000) / 10 : 0,
    },
  };
}

function pctDelta(baseline, candidate) {
  if (baseline <= 0) return candidate <= 0 ? 0 : 100;
  return Math.round(((candidate - baseline) / baseline) * 1000) / 10;
}

function compareBaselines(baselineMetrics, candidateMetrics) {
  const p50DeltaPct = pctDelta(baselineMetrics.p50Ms, candidateMetrics.p50Ms);
  const p95DeltaPct = pctDelta(baselineMetrics.p95Ms, candidateMetrics.p95Ms);
  const failureRateDeltaPct = Math.round((candidateMetrics.failureRatePct - baselineMetrics.failureRatePct) * 10) / 10;
  if (baselineMetrics.sampleCount < 3 || candidateMetrics.sampleCount < 3) {
    return { verdict: 'inconclusive', p50DeltaPct, p95DeltaPct, failureRateDeltaPct, reason: 'Insufficient samples (<3).' };
  }
  if (failureRateDeltaPct > 0.5 || p95DeltaPct > 10) {
    return { verdict: 'reject_regression', p50DeltaPct, p95DeltaPct, failureRateDeltaPct, reason: 'Regression in failure rate or p95 latency.' };
  }
  if (p95DeltaPct <= -5 || p50DeltaPct <= -5 || failureRateDeltaPct <= -1) {
    return { verdict: 'promote_for_approval', p50DeltaPct, p95DeltaPct, failureRateDeltaPct, reason: 'Improved vs baseline; ready for owner approval.' };
  }
  return { verdict: 'inconclusive', p50DeltaPct, p95DeltaPct, failureRateDeltaPct, reason: 'No material delta vs baseline.' };
}

async function main() {
  const args = parseArgs(process.argv);
  const gpuStart = sampleNvidiaSmi();

  const [perf, optimizations, drafts, traceRes] = await Promise.all([
    fetchJson(`${args.url}/api/observability/performance?limit=${args.limit}`),
    fetchJson(`${args.url}/api/observability/optimizations?limit=${args.limit}`),
    fetchJson(`${args.url}/api/observability/improvement-drafts?limit=${args.limit}`),
    fetchJson(`${args.url}/api/observability/traces?limit=${args.limit}`),
  ]);
  const gpuEnd = sampleNvidiaSmi();

  const summary = summarizeTraces(traceRes.traces ?? []);
  const metrics = {
    sampleCount: perf.profile?.sampleCount ?? summary.traceCount,
    p50Ms: perf.profile?.totalDuration?.p50Ms ?? 0,
    p95Ms: perf.profile?.totalDuration?.p95Ms ?? 0,
    failureRatePct: summary.failureRatePct,
  };

  let comparison = null;
  if (args.baseline) {
    const baselineReport = JSON.parse(readFileSync(args.baseline, 'utf8'));
    comparison = compareBaselines(baselineReport.metrics, metrics);
  }

  const report = {
    capturedAt: new Date().toISOString(),
    url: args.url,
    gpu: { start: gpuStart, end: gpuEnd },
    metrics,
    telemetrySummary: summary,
    performance: perf.profile,
    latestBreakdown: perf.latest,
    optimizations: optimizations.advice,
    improvementDrafts: drafts,
    ...(comparison ? { comparison } : {}),
  };

  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(report, null, 2));

  console.log(`M6 validation report saved to ${args.out}`);
  console.log(`Traces: ${summary.traceCount} (failures: ${summary.failedRuns}, ${summary.failureRatePct}%)`);
  console.log(`Primary SLM spans: ${summary.spanChecks.primarySlmCount} (ttft=${summary.spanChecks.primaryHasTtft}, gen=${summary.spanChecks.primaryHasGeneration}, vram=${summary.spanChecks.primaryHasVram})`);
  console.log(`Secondary SLM spans: ${summary.spanChecks.secondarySlmCount} (ttft=${summary.spanChecks.secondaryHasTtft}, gen=${summary.spanChecks.secondaryHasGeneration}, vram=${summary.spanChecks.secondaryHasVram})`);
  console.log(`Voice spans: stt=${summary.spanChecks.voiceSttCount}, tts=${summary.spanChecks.voiceTtsCount}`);
  console.log(`Shadow routing: total=${summary.shadow.total}, disagreed=${summary.shadow.disagreed} (${summary.shadow.disagreementRatePct}%)`);
  if (comparison) console.log(`Baseline comparison: ${comparison.verdict} (${comparison.reason})`);
}

main().catch((err) => {
  console.error(`[m6_canary_validate] ${err.message}`);
  process.exit(1);
});
