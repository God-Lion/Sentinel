/**
 * VRAM-aware scheduling policy and warm-slot pinning for local SLM inference.
 *
 * When a live voice session is open, or when the local GPU is under VRAM pressure (multiple
 * large models competing for KV cache or partially offloaded to CPU), this policy:
 *   1. Pins the active conversational engine (`primary` or `secondary`) so background work
 *      cannot evict or contend with its KV cache slots.
 *   2. Defers non-urgent background jobs (`IdleWorkController`, `Autopilot` planning/background runs).
 *   3. Clamps local chat/voice snapshot character budgets so prefill stays fast and never hits
 *      context-length or timeout limits.
 *
 * Settings (optional, documented in `.env.example`):
 *   PIPELINE_VRAM_POLICY=0       disables voice-pin deferral and VRAM budget clamping
 *   PIPELINE_VRAM_BUDGET_MB      optional GPU VRAM budget in MiB (e.g. 22000 for an NVIDIA L4)
 */
import type { ActivitySource } from '../channels/activity.js';
import type { SlmEngine } from './slm_lanes.js';

export const DEFAULT_CHANNEL_IDLE_QUIET_MS = 60_000;

export type VramPressure = 'normal' | 'elevated' | 'high';

export interface OllamaLoadedModel {
  name: string;
  sizeBytes: number;
  sizeVramBytes: number;
}

export interface VramSnapshot {
  pressure: VramPressure;
  models: OllamaLoadedModel[];
  totalVramMb: number;
  budgetMb?: number;
  partialOffload: boolean;
  voicePinnedEngine?: SlmEngine;
  activeVoiceSessions: number;
  sampledAt: number;
}

export type VramProbe = () => Promise<OllamaLoadedModel[]>;

export type OllamaProbeStatus = 'ok' | 'empty' | 'timeout' | 'http_error' | 'unreachable';

export interface OllamaPsProbeResult {
  status: OllamaProbeStatus;
  models: OllamaLoadedModel[];
  latencyMs: number;
  httpStatus?: number;
  error?: string;
}

const MB = 1024 * 1024;
const PROBE_TTL_MS = 5_000;
const PROBE_TIMEOUT_MS = 1_200;

const isPolicyDisabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  /^(0|off|false|no|disabled?)$/i.test(env.PIPELINE_VRAM_POLICY?.trim() ?? '');

const parseBudgetMb = (env: NodeJS.ProcessEnv = process.env): number | undefined => {
  const n = Number(env.PIPELINE_VRAM_BUDGET_MB);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

const parseIdleQuietMs = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.SLM_IDLE_QUIET_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_CHANNEL_IDLE_QUIET_MS;
};

/** Evaluates VRAM pressure from currently loaded Ollama models and optional GPU budget. */
export function evaluateVramPressure(
  models: readonly OllamaLoadedModel[],
  options: { budgetMb?: number; voicePinned?: boolean } = {}
): { pressure: VramPressure; totalVramMb: number; partialOffload: boolean } {
  const totalVramBytes = models.reduce((sum, m) => sum + Math.max(0, m.sizeVramBytes), 0);
  const totalVramMb = Math.round(totalVramBytes / MB);
  const partialOffload = models.some((m) => m.sizeBytes > 0 && m.sizeVramBytes > 0 && m.sizeVramBytes < m.sizeBytes * 0.92);

  if (options.budgetMb && options.budgetMb > 0) {
    const ratio = totalVramMb / options.budgetMb;
    if (ratio >= 0.85 || (partialOffload && ratio >= 0.7)) {
      return { pressure: 'high', totalVramMb, partialOffload };
    }
    if (ratio >= 0.7 || (options.voicePinned && models.length >= 2 && ratio >= 0.55)) {
      return { pressure: 'elevated', totalVramMb, partialOffload };
    }
    return { pressure: 'normal', totalVramMb, partialOffload };
  }

  if (partialOffload && models.length >= 2) return { pressure: 'high', totalVramMb, partialOffload };
  if (partialOffload || (options.voicePinned && models.length >= 2)) {
    return { pressure: 'elevated', totalVramMb, partialOffload };
  }
  return { pressure: 'normal', totalVramMb, partialOffload };
}

let lastLoggedPsSignature = '';

/**
 * Queries Ollama `/api/ps` for loaded models and distinguishes `ok`/`empty` from
 * `timeout`/`http_error`/`unreachable` so callers never mistake a failed probe for zero loaded models.
 * Never throws.
 */
export async function probeOllamaPsWithStatus(
  baseUrl?: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<OllamaPsProbeResult> {
  const raw = (baseUrl || process.env.SECONDARY_SLM_BASE_URL || 'http://127.0.0.1:11434').replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${raw}/api/ps`, { signal: controller.signal });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      return { status: 'http_error', models: [], latencyMs, httpStatus: res.status, error: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      models?: Array<{ name?: string; model?: string; size?: number; size_vram?: number; expires_at?: string }>;
    };
    const parsed = (body.models ?? []).map((m) => ({
      name: String(m.name ?? m.model ?? ''),
      sizeBytes: Number(m.size) || 0,
      sizeVramBytes: Number(m.size_vram) || 0,
    }));
    const hasSplit = parsed.some((m) => m.sizeBytes > 0 && m.sizeVramBytes < m.sizeBytes * 0.98);
    if (hasSplit || process.env.PIPELINE_DEBUG_VRAM === '1') {
      const sig = JSON.stringify(parsed);
      if (sig !== lastLoggedPsSignature) {
        lastLoggedPsSignature = sig;
        console.log(`[VramPolicy] /api/ps raw models=${JSON.stringify(body.models ?? [])}`);
      }
    }
    return { status: parsed.length > 0 ? 'ok' : 'empty', models: parsed, latencyMs, httpStatus: res.status };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const name = (err as { name?: string })?.name ?? '';
    const timedOut = controller.signal.aborted || name === 'AbortError' || name === 'TimeoutError';
    return {
      status: timedOut ? 'timeout' : 'unreachable',
      models: [],
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Queries Ollama `/api/ps` for loaded models and their VRAM footprints. Never throws. */
export async function probeOllamaPs(baseUrl?: string, fetchImpl: typeof fetch = fetch): Promise<OllamaLoadedModel[]> {
  const result = await probeOllamaPsWithStatus(baseUrl, fetchImpl);
  return result.models;
}

const pinnedSessions = new Map<string, SlmEngine>();
let activitySource: ActivitySource | undefined;
let customProbe: VramProbe | undefined;
let cachedModels: OllamaLoadedModel[] = [];
let lastSampleAt = 0;
let inflightProbe: Promise<void> | undefined;

/** Registers the shared voice/chat channel activity watcher for idle-aware SLM scheduling. */
export function registerActivitySource(source: ActivitySource | undefined): void {
  activitySource = source;
}

/** Returns the currently registered channel activity source, if any. */
export function getActivitySource(): ActivitySource | undefined {
  return activitySource;
}

/**
 * Returns true only when no live voice session is pinned AND a registered channel activity
 * watcher reports at least `quietMs` (default `SLM_IDLE_QUIET_MS` or 60 s) since the last
 * voice or chat interaction. Conservative: returns false when no activity source is registered.
 */
export function isChannelIdle(quietMs?: number, env: NodeJS.ProcessEnv = process.env): boolean {
  if (pinnedSessions.size > 0) return false;
  if (!activitySource) return false;
  const threshold = quietMs !== undefined && Number.isFinite(quietMs) && quietMs >= 0 ? quietMs : parseIdleQuietMs(env);
  return activitySource.idleForMs() >= threshold;
}

/** Pins a conversational engine while a live voice session is active. */
export function pinVoiceSession(sessionId: string | number, engine: SlmEngine): void {
  pinnedSessions.set(String(sessionId), engine);
}

/** Releases a voice session's warm-slot pin when it closes. */
export function unpinVoiceSession(sessionId: string | number): void {
  pinnedSessions.delete(String(sessionId));
}

export function isVoicePinned(): boolean {
  return pinnedSessions.size > 0;
}

export function pinnedVoiceEngine(): SlmEngine | undefined {
  for (const engine of pinnedSessions.values()) return engine;
  return undefined;
}

/** Records a sampled model list (from `/api/ps` or a test) immediately. */
export function recordVramSample(models: readonly OllamaLoadedModel[], now = Date.now()): void {
  cachedModels = [...models];
  lastSampleAt = now;
}

/** Test seam for injecting a custom `/api/ps` probe. */
export function setVramProbe(probe: VramProbe | undefined): void {
  customProbe = probe;
}

/** Clears all pins, activity source, and cached VRAM samples (tests). */
export function resetVramPolicy(): void {
  pinnedSessions.clear();
  activitySource = undefined;
  customProbe = undefined;
  cachedModels = [];
  lastSampleAt = 0;
  inflightProbe = undefined;
}

/** Refreshes the cached Ollama `/api/ps` sample if stale. Preserves previous sample on probe failure. */
export async function refreshVramSample(now = Date.now()): Promise<VramSnapshot> {
  if (now - lastSampleAt >= PROBE_TTL_MS && !inflightProbe) {
    if (customProbe) {
      inflightProbe = customProbe()
        .then((models) => recordVramSample(models, Date.now()))
        .catch(() => {})
        .finally(() => {
          inflightProbe = undefined;
        });
    } else {
      inflightProbe = probeOllamaPsWithStatus()
        .then((res) => {
          if (res.status === 'ok' || res.status === 'empty') {
            recordVramSample(res.models, Date.now());
          }
        })
        .catch(() => {})
        .finally(() => {
          inflightProbe = undefined;
        });
    }
  }
  await inflightProbe;
  return getVramSnapshot();
}

/** Returns the current synchronous VRAM & voice-pin policy snapshot. */
export function getVramSnapshot(env: NodeJS.ProcessEnv = process.env): VramSnapshot {
  const budgetMb = parseBudgetMb(env);
  const voicePinnedEngine = pinnedVoiceEngine();
  const activeVoiceSessions = pinnedSessions.size;
  if (isPolicyDisabled(env)) {
    return { pressure: 'normal', models: [], totalVramMb: 0, budgetMb, partialOffload: false, activeVoiceSessions: 0, sampledAt: lastSampleAt };
  }
  const { pressure, totalVramMb, partialOffload } = evaluateVramPressure(cachedModels, {
    budgetMb,
    voicePinned: activeVoiceSessions > 0,
  });
  return { pressure, models: cachedModels, totalVramMb, budgetMb, partialOffload, voicePinnedEngine, activeVoiceSessions, sampledAt: lastSampleAt };
}

/**
 * Returns whether non-urgent background work (idle jobs, background task planning) should defer
 * right now to protect live voice latency or avoid GPU KV-cache thrashing.
 */
export function shouldDeferBackgroundWork(env: NodeJS.ProcessEnv = process.env): { defer: boolean; reason?: string } {
  if (isPolicyDisabled(env)) return { defer: false };
  const snap = getVramSnapshot(env);
  if (snap.activeVoiceSessions > 0) {
    return { defer: true, reason: `Live voice session active (${snap.voicePinnedEngine ?? 'primary'} slot pinned)` };
  }
  if (snap.pressure === 'high') {
    const detail = snap.budgetMb ? `${snap.totalVramMb}/${snap.budgetMb} MiB VRAM` : `${snap.models.length} models loaded with offload`;
    return { defer: true, reason: `High local VRAM pressure (${detail})` };
  }
  return { defer: false };
}

/**
 * Clamps a local snapshot character budget under VRAM pressure or while a voice session is pinned,
 * keeping prefill fast and well inside context limits. Frontier (cloud) budgets are never clamped.
 */
export function clampSnapshotBudget(
  baseChars: number,
  reader: 'primary' | 'secondary' | 'frontier' | 'voice',
  env: NodeJS.ProcessEnv = process.env
): number {
  if (reader === 'frontier' || isPolicyDisabled(env)) return baseChars;
  const snap = getVramSnapshot(env);
  const floor = reader === 'voice' ? 800 : 1_000;
  if (snap.pressure === 'high') {
    return Math.max(floor, Math.min(baseChars, Math.floor(baseChars * 0.45)));
  }
  if (snap.pressure === 'elevated' || (snap.activeVoiceSessions > 0 && reader !== 'voice')) {
    return Math.max(floor, Math.min(baseChars, Math.floor(baseChars * 0.65)));
  }
  return baseChars;
}
