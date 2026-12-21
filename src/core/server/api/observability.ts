/** Observability API: run execution trace waterfalls, OTLP export, SLM savings, and shadow A/B evals. */
import { NEXT, type ApiHandler } from './types.js';
import { diagnoseTraceSignature, runTraceCollector, toOtlpPayload } from '../../telemetry/trace_store.js';
import { queryA2AEvidence } from '../../telemetry/evidence_query.js';
import type { AuditEventKind } from '../../a2a/audit.js';
import { getVramSnapshot } from '../../models/vram_policy.js';
import { getSlmScheduler } from '../../models/slm_lanes.js';
import { getDecisionReceiptStore } from '../../telemetry/decision_receipts.js';
import { computeRunScorecard } from '../../telemetry/scorecard.js';
import { getImprovementStore } from '../../improvement/store.js';
import { getCachedShadowReport, runShadowReplay } from '../../improvement/shadow_eval.js';

function handleReceiptsRoute(
  req: Parameters<ApiHandler>[0]['req'],
  res: Parameters<ApiHandler>[0]['res'],
  url: URL,
  sendJson: Parameters<ApiHandler>[0]['sendJson'],
  sendJsonUnredacted: Parameters<ApiHandler>[0]['sendJsonUnredacted']
) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
  const store = getDecisionReceiptStore();
  if (!store) return sendJsonUnredacted(res, 200, { receipts: [] });
  const runId = url.searchParams.get('runId')?.trim() || undefined;
  const profile = url.searchParams.get('profile')?.trim() || undefined;
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 500));
  return sendJsonUnredacted(res, 200, { receipts: store.recent({ runId, profile, limit }) });
}

export const observabilityRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, sendJson, sendJsonUnredacted, readJson } = rq;

  if (url.pathname === '/api/observability/receipts') {
    return handleReceiptsRoute(req, res, url, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/a2a') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const traceId = url.searchParams.get('traceId')?.trim() || undefined;
    const actor = url.searchParams.get('actor')?.trim() || undefined;
    const target = url.searchParams.get('target')?.trim() || undefined;
    const kind = (url.searchParams.get('kind')?.trim() || undefined) as AuditEventKind | undefined;
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam !== null && sinceParam.trim() !== '' && Number.isFinite(Number(sinceParam)) ? Number(sinceParam) : undefined;
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 200));
    const evidence = queryA2AEvidence({ traceId, actor, target, kind, since, limit });
    return sendJsonUnredacted(res, 200, evidence);
  }

  if (url.pathname === '/api/observability/snapshot') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 12, 50));
    const traces = runTraceCollector.listTraces(limit);
    const diagnostics = traces.map((t) => ({ traceId: t.traceId, initiativeId: t.initiativeId, ...diagnoseTraceSignature(t) }));
    const vram = getVramSnapshot();
    const scheduler = getSlmScheduler();
    const lanes = scheduler.modelTelemetry();
    return sendJsonUnredacted(res, 200, {
      timestamp: Date.now(),
      kvCacheType: process.env.OLLAMA_KV_CACHE_TYPE?.trim() || 'default',
      vram,
      slmLanes: lanes,
      traces,
      diagnostics,
    });
  }

  if (url.pathname === '/api/observability/traces') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 25, 100));
    return sendJsonUnredacted(res, 200, { traces: runTraceCollector.listTraces(limit) });
  }

  if (url.pathname === '/api/observability/savings') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    return sendJsonUnredacted(res, 200, { summary: runTraceCollector.savingsSummary() });
  }

  if (url.pathname === '/api/observability/scorecard') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const window = Math.max(1, Math.min(Number(url.searchParams.get('window')) || 20, 100));
    const traces = runTraceCollector.listTraces(window);
    const runs = getImprovementStore().recentRunsAll(window, { excludeSelfMaintenance: true });
    return sendJsonUnredacted(res, 200, { scorecard: computeRunScorecard(traces, runs, window) });
  }

  const traceOtlpMatch = /^\/api\/observability\/traces\/([^/]+)\/otlp$/.exec(url.pathname);
  if (traceOtlpMatch) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const id = decodeURIComponent(traceOtlpMatch[1]!);
    const trace = runTraceCollector.getTrace(id);
    if (!trace) return sendJson(res, 404, { error: `Trace not found for '${id}'` });
    return sendJsonUnredacted(res, 200, toOtlpPayload(trace));
  }

  const traceMatch = /^\/api\/observability\/traces\/([^/]+)$/.exec(url.pathname);
  if (traceMatch) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const id = decodeURIComponent(traceMatch[1]!);
    const trace = runTraceCollector.getTrace(id);
    if (!trace) return sendJson(res, 404, { error: `Trace not found for '${id}'` });
    return sendJsonUnredacted(res, 200, { trace, diagnostic: diagnoseTraceSignature(trace) });
  }

  const shadowMatch = /^\/api\/improvements\/(\d+)\/shadow-eval$/.exec(url.pathname);
  if (shadowMatch) {
    const improvements = deps.needImprovements();
    const id = Number(shadowMatch[1]);
    if (req.method === "GET") {
      const proposal = improvements.get(id);
      return sendJsonUnredacted(res, 200, { report: proposal ? getCachedShadowReport(id, proposal.target, proposal.level, proposal.profile) : null });
    }
    if (req.method === 'POST') {
      const body = ((await readJson(req)) ?? {}) as { limit?: unknown };
      const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : 10;
      const proposal = improvements.get(id);
      const diff = improvements.diff(id);
      const runs = getImprovementStore().recentRuns({ profile: proposal.profile, limit: 100 });
      const report = await runShadowReplay({
        proposal,
        baselineContent: diff.current,
        runs,
        limit,
      });
      return sendJsonUnredacted(res, 200, { report });
    }
    return sendJson(res, 405, { error: 'Use GET or POST' });
  }

  return NEXT;
};
