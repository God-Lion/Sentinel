/** Observability API: run execution trace waterfalls, OTLP export, SLM savings, and shadow A/B evals. */
import { NEXT, type ApiHandler } from './types.js';
import { diagnoseTraceSignature, runTraceCollector, toOtlpPayload } from '../../telemetry/trace_store.js';
import { queryA2AEvidence } from '../../telemetry/evidence_query.js';
import { buildHardwarePerformanceProfile, buildPerformanceBreakdown } from '../../telemetry/performance_model.js';
import { generateOptimizationRecommendations } from '../../telemetry/optimization_advisor.js';
import { chooseExecutionRoute, type TaskComplexity } from '../../telemetry/adaptive_orchestrator.js';
import {
  buildImprovementDrafts,
  DEFAULT_OPTIMIZATION_TARGET_HINTS,
  persistImprovementDraftsToStore,
} from '../../telemetry/controlled_improvement.js';
import type { AuditEventKind } from '../../a2a/audit.js';
import { refreshVramSample } from '../../models/vram_policy.js';
import { getSlmScheduler } from '../../models/slm_lanes.js';
import { getDecisionReceiptStore } from '../../telemetry/decision_receipts.js';
import { computeRunScorecard } from '../../telemetry/scorecard.js';
import { getResourceSnapshot, refreshResourceSnapshot } from '../../telemetry/resource_snapshot.js';
import { getReadinessRegistry } from '../../telemetry/readiness_registry.js';
import { getAdmissionController, type AdmissionLane } from '../../telemetry/admission_controller.js';
import { getBoundedLearningStore } from '../../telemetry/bounded_learning.js';
import { estimateWorkload, type WorkloadArchetype } from '../../telemetry/workload_estimator.js';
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

async function handleResourcesRoute(
  req: Parameters<ApiHandler>[0]['req'],
  res: Parameters<ApiHandler>[0]['res'],
  url: URL,
  sendJson: Parameters<ApiHandler>[0]['sendJson'],
  sendJsonUnredacted: Parameters<ApiHandler>[0]['sendJsonUnredacted']
) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
  const force = /^(1|true|yes)$/i.test(url.searchParams.get('refresh') ?? '');
  if (force) {
    const snapshot = await refreshResourceSnapshot({ force: true, waitForMs: 500 });
    return sendJsonUnredacted(res, 200, snapshot);
  }
  const snapshot = getResourceSnapshot();
  if (snapshot.stale || snapshot.snapshotAgeMs < 0) {
    void refreshResourceSnapshot().catch(() => undefined);
  }
  return sendJsonUnredacted(res, 200, snapshot);
}

async function handleReadinessRoute(
  req: Parameters<ApiHandler>[0]['req'],
  res: Parameters<ApiHandler>[0]['res'],
  sendJson: Parameters<ApiHandler>[0]['sendJson'],
  sendJsonUnredacted: Parameters<ApiHandler>[0]['sendJsonUnredacted']
) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
  const registry = getReadinessRegistry();
  registry.syncFromSlmTelemetry(Object.values(getSlmScheduler().modelTelemetry().models));
  return sendJsonUnredacted(res, 200, registry.snapshot());
}

async function handleAdmissionRoute(
  req: Parameters<ApiHandler>[0]['req'],
  res: Parameters<ApiHandler>[0]['res'],
  url: URL,
  sendJson: Parameters<ApiHandler>[0]['sendJson'],
  sendJsonUnredacted: Parameters<ApiHandler>[0]['sendJsonUnredacted']
) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
  const rawLane = (url.searchParams.get('lane') ?? 'interactive').trim().toLowerCase();
  const lane: AdmissionLane =
    rawLane === 'voice' || rawLane === 'autopilot' || rawLane === 'idle_work' ? rawLane : 'interactive';
  const targetBackendId = url.searchParams.get('backend')?.trim() || undefined;
  const localOnly = /^(1|true|yes)$/i.test(url.searchParams.get('localOnly') ?? '');
  const baseCharsParam = Number(url.searchParams.get('baseContextChars'));
  const baseContextChars = Number.isFinite(baseCharsParam) && baseCharsParam > 0 ? baseCharsParam : undefined;
  const registry = getReadinessRegistry();
  registry.syncFromSlmTelemetry(Object.values(getSlmScheduler().modelTelemetry().models));
  const controller = getAdmissionController();
  const decision = controller.decide(
    { lane, targetBackendId, localOnly, baseContextChars },
    getResourceSnapshot(),
    registry.snapshot()
  );
  return sendJsonUnredacted(res, 200, { ...controller.getBandState(), decision });
}

const VALID_ARCHETYPES = new Set<WorkloadArchetype>([
  'voice_turn',
  'chat_reply',
  'intent_classify',
  'tool_call',
  'agent_step',
  'background_digest',
]);

async function handleLearningRoute(
  req: Parameters<ApiHandler>[0]['req'],
  res: Parameters<ApiHandler>[0]['res'],
  sendJson: Parameters<ApiHandler>[0]['sendJson'],
  sendJsonUnredacted: Parameters<ApiHandler>[0]['sendJsonUnredacted']
) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
  return sendJsonUnredacted(res, 200, getBoundedLearningStore().snapshot());
}

async function handleEstimateRoute(
  req: Parameters<ApiHandler>[0]['req'],
  res: Parameters<ApiHandler>[0]['res'],
  url: URL,
  sendJson: Parameters<ApiHandler>[0]['sendJson'],
  sendJsonUnredacted: Parameters<ApiHandler>[0]['sendJsonUnredacted']
) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
  const rawArch = (url.searchParams.get('archetype') ?? 'chat_reply').trim().toLowerCase() as WorkloadArchetype;
  const archetype: WorkloadArchetype = VALID_ARCHETYPES.has(rawArch) ? rawArch : 'chat_reply';
  const promptCharsParam = Number(url.searchParams.get('promptChars'));
  const contextTokensParam = Number(url.searchParams.get('contextTokens'));
  const requiresTools = /^(1|true|yes)$/i.test(url.searchParams.get('requiresTools') ?? '');
  const localOnly = /^(1|true|yes)$/i.test(url.searchParams.get('localOnly') ?? '');
  const targetBackendId = url.searchParams.get('backend')?.trim() || undefined;
  const registry = getReadinessRegistry();
  registry.syncFromSlmTelemetry(Object.values(getSlmScheduler().modelTelemetry().models));
  const estimate = estimateWorkload(
    {
      archetype,
      ...(Number.isFinite(promptCharsParam) && promptCharsParam >= 0 && { promptChars: promptCharsParam }),
      ...(Number.isFinite(contextTokensParam) && contextTokensParam >= 0 && { contextTokens: contextTokensParam }),
      requiresTools,
      localOnly,
      ...(targetBackendId && { targetBackendId }),
    },
    { learning: getBoundedLearningStore(), readiness: registry.snapshot() }
  );
  return sendJsonUnredacted(res, 200, estimate);
}

async function handleImprovementDraftsRoute(
  req: Parameters<ApiHandler>[0]['req'],
  res: Parameters<ApiHandler>[0]['res'],
  url: URL,
  sendJson: Parameters<ApiHandler>[0]['sendJson'],
  sendJsonUnredacted: Parameters<ApiHandler>[0]['sendJsonUnredacted']
) {
  if (req.method !== 'GET' && req.method !== 'POST') return sendJson(res, 405, { error: 'Use GET or POST' });
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 100));
  const traces = runTraceCollector.listTraces(limit);
  const vram = await refreshVramSample();
  const profile = buildHardwarePerformanceProfile(traces, { vram });
  const advice = generateOptimizationRecommendations(profile);
  const drafts = buildImprovementDrafts({
    traces,
    recommendations: advice.recommendations,
    profile,
    targetHints: DEFAULT_OPTIMIZATION_TARGET_HINTS,
  });
  if (req.method === 'POST') {
    const targetProfile = url.searchParams.get('profile')?.trim() || 'assistant';
    const persisted = persistImprovementDraftsToStore(drafts.drafts, getImprovementStore(), targetProfile);
    return sendJsonUnredacted(res, 200, { timestamp: Date.now(), ...drafts, persisted });
  }
  return sendJsonUnredacted(res, 200, { timestamp: Date.now(), ...drafts });
}

export const observabilityRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, sendJson, sendJsonUnredacted, readJson } = rq;

  if (url.pathname === '/api/observability/receipts') {
    return handleReceiptsRoute(req, res, url, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/resources') {
    return handleResourcesRoute(req, res, url, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/readiness') {
    return handleReadinessRoute(req, res, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/admission') {
    return handleAdmissionRoute(req, res, url, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/learning') {
    return handleLearningRoute(req, res, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/estimate') {
    return handleEstimateRoute(req, res, url, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/performance') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 100));
    const traces = runTraceCollector.listTraces(limit);
    const vram = await refreshVramSample();
    const slmLanes = Object.values(getSlmScheduler().modelTelemetry().models);
    const profile = buildHardwarePerformanceProfile(traces, { vram });
    const latest = traces[0] ? buildPerformanceBreakdown(traces[0], { vram, slmLanes }) : null;
    return sendJsonUnredacted(res, 200, { timestamp: Date.now(), profile, latest });
  }

  if (url.pathname === '/api/observability/optimizations') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 100));
    const traces = runTraceCollector.listTraces(limit);
    const vram = await refreshVramSample();
    const profile = buildHardwarePerformanceProfile(traces, { vram });
    const advice = generateOptimizationRecommendations(profile);
    return sendJsonUnredacted(res, 200, { timestamp: Date.now(), profile, advice });
  }

  if (url.pathname === '/api/observability/improvement-drafts') {
    return handleImprovementDraftsRoute(req, res, url, sendJson, sendJsonUnredacted);
  }

  if (url.pathname === '/api/observability/routing') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const rawComplexity = (url.searchParams.get('complexity') ?? 'moderate').trim().toLowerCase();
    const taskComplexity: TaskComplexity =
      rawComplexity === 'simple' || rawComplexity === 'complex' ? rawComplexity : 'moderate';
    const requiresVoice = /^(1|true|yes)$/i.test(url.searchParams.get('voice') ?? '');
    const sensitive = /^(1|true|yes)$/i.test(url.searchParams.get('sensitive') ?? '');
    const vram = await refreshVramSample();
    const slmLanes = Object.values(getSlmScheduler().modelTelemetry().models);
    const profile = buildHardwarePerformanceProfile(runTraceCollector.listTraces(50), { vram });
    const decision = chooseExecutionRoute({ taskComplexity, requiresVoice, sensitive, vram, slmLanes, profile });
    return sendJsonUnredacted(res, 200, { timestamp: Date.now(), decision, vram, slmLanes });
  }

  const perfTraceMatch = /^\/api\/observability\/performance\/([^/]+)$/.exec(url.pathname);
  if (perfTraceMatch) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' });
    const id = decodeURIComponent(perfTraceMatch[1]!);
    const trace = runTraceCollector.getTrace(id);
    if (!trace) return sendJson(res, 404, { error: `Trace not found for '${id}'` });
    const breakdown = buildPerformanceBreakdown(trace, {
      vram: await refreshVramSample(),
      slmLanes: Object.values(getSlmScheduler().modelTelemetry().models),
    });
    return sendJsonUnredacted(res, 200, { breakdown });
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
    const vram = await refreshVramSample();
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
