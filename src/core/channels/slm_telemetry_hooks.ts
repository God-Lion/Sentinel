/**
 * Shared SLM telemetry hooks closing M4, M7, M9, and M10 feedback loops
 * without bloating `slm_dispatcher.ts` or altering inference control flow.
 */
import { getSlmScheduler, type SlmEngine, type SlmLane } from '../models/slm_lanes.js';
import { getVramSnapshot, type VramSnapshot } from '../models/vram_policy.js';
import { getAdmissionController, type AdmissionDecision, type AdmissionLane } from '../telemetry/admission_controller.js';
import { getBoundedLearningStore, type SampleOutcome } from '../telemetry/bounded_learning.js';
import { buildHardwarePerformanceProfile, type HardwarePerformanceProfile } from '../telemetry/performance_model.js';
import { getReadinessRegistry } from '../telemetry/readiness_registry.js';
import { getResourceSnapshot } from '../telemetry/resource_snapshot.js';
import { runTraceCollector } from '../telemetry/trace_store.js';

const ADAPTIVE_CACHE_TTL_MS = 10_000;
let adaptiveCache: { at: number; profile: HardwarePerformanceProfile } | undefined;

export function resetShadowAdaptiveCacheForTesting(): void {
  adaptiveCache = undefined;
}

export function buildShadowAdaptiveContext(
  vram: VramSnapshot,
  now = Date.now()
): { profile: HardwarePerformanceProfile; frontierAvailable: boolean } {
  if (!adaptiveCache || now - adaptiveCache.at >= ADAPTIVE_CACHE_TTL_MS) {
    adaptiveCache = {
      at: now,
      profile: buildHardwarePerformanceProfile(runTraceCollector.listTraces(50), { vram }),
    };
  }
  const frontierAvailable = Boolean(
    process.env.GEMINI_API_KEY?.trim() ||
      process.env.DEEPSEEK_API_KEY?.trim() ||
      process.env.ANTHROPIC_API_KEY?.trim() ||
      process.env.OPENAI_API_KEY?.trim()
  );
  return { profile: adaptiveCache.profile, frontierAvailable };
}

export function classifyExecutionOutcome(ok: boolean, error?: unknown): SampleOutcome {
  if (ok) return 'ok';
  const name = (error as Error)?.name ?? '';
  const msg = String((error as Error)?.message ?? error ?? '').toLowerCase();
  if (/out of memory|\boom\b|cuda/.test(msg)) return 'oom';
  if (name === 'AbortError' || /aborted/.test(msg)) return 'aborted';
  return 'timeout';
}

export function recordSlmExecutionTelemetry(opts: {
  engine: SlmEngine;
  lane: SlmLane;
  voice?: boolean;
  durationMs: number;
  ok: boolean;
  error?: unknown;
}): void {
  try {
    const archetype = opts.voice ? 'voice_turn' : opts.lane === 'decision' ? 'intent_classify' : 'chat_reply';
    const outcome = classifyExecutionOutcome(opts.ok, opts.error);
    getBoundedLearningStore().record({
      key: `${archetype}:slm:${opts.engine}`,
      durationMs: Math.max(0, Math.round(opts.durationMs)),
      outcome,
    });
    const backendId = opts.engine === 'primary' ? 'slm:primary' : 'slm:secondary';
    getReadinessRegistry().recordOutcome(backendId, {
      ok: opts.ok,
      latencyMs: Math.max(0, Math.round(opts.durationMs)),
      ...(opts.ok ? {} : { error: opts.error instanceof Error ? opts.error.message : String(opts.error ?? 'error') }),
    });
  } catch {
    // Telemetry hooks must never affect inference.
  }
}

export function evaluateShadowAdmission(opts: {
  traceId?: string;
  lane: SlmLane;
  voice?: boolean;
  targetBackendId: string;
  localOnly?: boolean;
}): AdmissionDecision | undefined {
  try {
    const admissionLane: AdmissionLane = opts.voice ? 'voice' : opts.lane === 'background' ? 'idle_work' : 'interactive';
    const registry = getReadinessRegistry();
    registry.syncFromSlmTelemetry(Object.values(getSlmScheduler().modelTelemetry().models));
    const decision = getAdmissionController().decide(
      { lane: admissionLane, targetBackendId: opts.targetBackendId, localOnly: opts.localOnly },
      getResourceSnapshot(),
      registry.snapshot()
    );
    if (opts.traceId) {
      runTraceCollector.recordSpan(opts.traceId, {
        name: 'AdmissionController:shadow',
        kind: 'routing',
        startMs: decision.decidedAt,
        endMs: decision.decidedAt,
        durationMs: 0,
        status: 'completed',
        attributes: {
          shadow: true,
          band: decision.band,
          rawBand: decision.rawBand,
          strategy: decision.strategy,
          enforced: decision.enforced,
          admitted: decision.admitted,
          lane: admissionLane,
          targetBackendId: opts.targetBackendId,
        },
      });
    }
    return decision;
  } catch {
    return undefined;
  }
}

export function recordSlmSpanAndTelemetry(opts: {
  traceId?: string;
  engine: SlmEngine;
  model: string;
  lane: SlmLane;
  voice?: boolean;
  startedAt: number;
  finishedAt: number;
  ttftMs?: number;
  queueWaitMs?: number;
  fingerprint: string;
  ok: boolean;
  error?: unknown;
}): void {
  const totalMs = Math.max(0, opts.finishedAt - opts.startedAt);
  recordSlmExecutionTelemetry({
    engine: opts.engine,
    lane: opts.lane,
    voice: opts.voice,
    durationMs: totalMs,
    ok: opts.ok,
    error: opts.error,
  });
  if (!opts.traceId) return;
  try {
    const computeMs = opts.ttftMs ?? totalMs;
    const generationMs = opts.ttftMs !== undefined ? Math.max(0, totalMs - opts.ttftMs) : undefined;
    const vram = getVramSnapshot();
    const queueWaitMs = opts.queueWaitMs !== undefined ? Math.max(0, opts.queueWaitMs) : undefined;
    runTraceCollector.recordSpan(opts.traceId, {
      name: `slm:${opts.engine}:ttft`,
      kind: 'agent',
      startMs: opts.startedAt,
      endMs: opts.startedAt + totalMs,
      durationMs: totalMs,
      ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
      computeMs,
      status: opts.ok ? 'completed' : 'failed',
      attributes: {
        engine: opts.engine,
        model: opts.model,
        lane: opts.lane,
        ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
        promptFingerprint: opts.fingerprint,
        totalMs,
        ...(opts.ttftMs !== undefined ? { ttftMs: opts.ttftMs } : {}),
        ...(generationMs !== undefined ? { generationMs } : {}),
        ...(vram.sampledAt > 0 ? { vramMb: Math.round(vram.totalVramMb), vramPressure: vram.pressure } : {}),
      },
    });
  } catch {
    // Trace recording must never affect inference.
  }
}
