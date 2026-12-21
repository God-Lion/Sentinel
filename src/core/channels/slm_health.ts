import {
  PRIMARY_SLM_BASE_URL,
  PRIMARY_SLM_MODEL,
  SECONDARY_SLM_BASE_URL,
  SECONDARY_SLM_MODEL,
} from '../config/env.js';
import { getSlmScheduler } from '../models/slm_lanes.js';

let healthProbeLastAt = 0;
let healthProbeInFlight: Promise<void> | undefined;
const HEALTH_PROBE_TTL_MS = 10_000;

const modelMatches = (configured: string, candidate: string): boolean => {
  const a = configured.trim().toLowerCase();
  const b = candidate.trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || a === `${b}:latest` || `${a}:latest` === b;
};

async function fetchOllamaLoadedModels(baseUrl: string, timeoutMs: number): Promise<Set<string> | undefined> {
  try {
    const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
    const res = await fetch(`${root}/api/ps`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string; size_vram?: number }> };
    if (!Array.isArray(data.models)) return undefined;
    const loaded = new Set<string>();
    for (const m of data.models) {
      const id = String(m.name || m.model || '').trim().toLowerCase();
      if (id && (m.size_vram === undefined || m.size_vram > 0)) loaded.add(id);
    }
    return loaded;
  } catch {
    return undefined;
  }
}

async function probeEndpointReachable(baseUrl: string, timeoutMs: number): Promise<boolean> {
  const clean = baseUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${clean}/models`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return true;
  } catch {
    // Try Ollama /api/tags fallback below
  }
  try {
    const root = clean.replace(/\/v1$/i, '');
    const fallbackRes = await fetch(`${root}/api/tags`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    return fallbackRes.ok;
  } catch {
    return false;
  }
}

/**
 * Fast non-blocking HTTP probe to check if LM Studio's server is responsive.
 * Used before falling back to Ollama to prevent permanent fallback lockups.
 */
export async function probePrimarySlm(timeoutMs = 500): Promise<boolean> {
  try {
    const baseUrl = (process.env.PRIMARY_SLM_BASE_URL || PRIMARY_SLM_BASE_URL).replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Probes Primary & Secondary endpoints (cached for 10 s) to separate Stopped (unreachable),
 * Ready/Warm (reachable / resident in VRAM), and Active (inflight > 0) in `/api/slm-lanes`.
 */
export async function refreshSlmTelemetryHealth(
  env: NodeJS.ProcessEnv = process.env,
  opts: { force?: boolean; timeoutMs?: number } = {}
): Promise<void> {
  const now = Date.now();
  if (!opts.force && now - healthProbeLastAt < HEALTH_PROBE_TTL_MS) return;
  if (healthProbeInFlight) return healthProbeInFlight;

  const timeoutMs = opts.timeoutMs ?? 600;
  const primaryModel = (env.PRIMARY_SLM_MODEL || env.LOCAL_LLM_MODEL || PRIMARY_SLM_MODEL || '').trim();
  const secondaryModel = (env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL || '').trim();
  const primaryBase = (env.PRIMARY_SLM_BASE_URL || env.LOCAL_LLM_BASE_URL || PRIMARY_SLM_BASE_URL).replace(/\/+$/, '');
  const secondaryBase = (env.SECONDARY_SLM_BASE_URL || SECONDARY_SLM_BASE_URL).replace(/\/+$/, '');
  const isDisabled = (m: string) => !m || /^(off|false|0|none)$/i.test(m);

  healthProbeInFlight = (async () => {
    try {
      const uniqueRoots = new Map<string, Promise<{ reachable: boolean; loaded?: Set<string> }>>();
      const checkRoot = (base: string) => {
        const key = base.replace(/\/+$/, '').toLowerCase();
        let p = uniqueRoots.get(key);
        if (!p) {
          p = Promise.all([probeEndpointReachable(base, timeoutMs), fetchOllamaLoadedModels(base, timeoutMs)]).then(
            ([reachable, loaded]) => ({ reachable, loaded })
          );
          uniqueRoots.set(key, p);
        }
        return p;
      };

      const scheduler = getSlmScheduler();
      const [pRes, sRes] = await Promise.all([
        isDisabled(primaryModel) ? Promise.resolve(undefined) : checkRoot(primaryBase),
        isDisabled(secondaryModel) ? Promise.resolve(undefined) : checkRoot(secondaryBase),
      ]);

      const checkedAt = Date.now();
      if (pRes) {
        const loadedInVram =
          pRes.loaded !== undefined ? [...pRes.loaded].some((id) => modelMatches(primaryModel, id)) : undefined;
        scheduler.setEngineHealth('primary', {
          reachable: pRes.reachable,
          ...(loadedInVram !== undefined ? { loadedInVram } : {}),
          checkedAt,
        });
      }
      if (sRes) {
        const loadedInVram =
          sRes.loaded !== undefined ? [...sRes.loaded].some((id) => modelMatches(secondaryModel, id)) : undefined;
        scheduler.setEngineHealth('secondary', {
          reachable: sRes.reachable,
          ...(loadedInVram !== undefined ? { loadedInVram } : {}),
          checkedAt,
        });
      }
      healthProbeLastAt = checkedAt;
    } finally {
      healthProbeInFlight = undefined;
    }
  })();

  return healthProbeInFlight;
}

/**
 * Fast non-blocking HTTP probe to check if Secondary SLM (Ollama) is responsive.
 */
export async function probeSecondarySlm(timeoutMs = 600): Promise<boolean> {
  try {
    const baseUrl = (process.env.SECONDARY_SLM_BASE_URL || SECONDARY_SLM_BASE_URL).replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return true;
    const fallbackRes = await fetch(`${baseUrl.replace(/\/v1$/, '')}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return fallbackRes.ok;
  } catch {
    return false;
  }
}

/**
 * Queries SLM Dispatcher health across Primary and Secondary providers.
 */
export async function formatSlmHealthReport(isPrimaryBusy: () => boolean): Promise<string> {
  const [primaryOk, secondaryOk] = await Promise.all([probePrimarySlm(600), probeSecondarySlm(600)]);

  const primaryModel = process.env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL;
  const secondaryModel = process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL;
  const busy = isPrimaryBusy();

  const primaryStatus = primaryOk ? `🟢 Online (${primaryModel})` : `🔴 Offline / Busy`;
  const secondaryStatus = secondaryOk ? `🟢 Online (${secondaryModel})` : `🔴 Offline / Standby`;
  const dispatcherState = busy ? '🟡 Primary Busy (Redirecting to Secondary Ollama)' : '🟢 Idle / Vigilant';

  return [
    '🧠 *SLM Dispatcher Health Report*',
    '',
    `• *Primary (LM Studio)*: ${primaryStatus}`,
    `• *Secondary (Ollama)*: ${secondaryStatus}`,
    `• *Dispatcher Status*: ${dispatcherState}`,
    `• *Lanes*: ${getSlmScheduler().describe()}`,
  ].join('\n');
}

export function resetSlmHealthProbeForTesting(): void {
  healthProbeLastAt = 0;
  healthProbeInFlight = undefined;
}
