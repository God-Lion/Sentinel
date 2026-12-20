/**
 * Failover Ring, Rate Limit Handling, and Provider Credential State.
 */
import type { FallbackModel, Provider } from './types.js';
import {
  cloudflareBaseUrl,
  FRONTIER_PROVIDERS,
} from './config.js';

const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[k] : undefined) || undefined;

/** Limits that another provider can get past: quota and rate limits, exhausted credits, call caps. */
export const LIMIT_ERROR =
  /429|RESOURCE_EXHAUSTED|quota|rate.?limit|API 402|insufficient.?balance|credit balance|credits? (?:are |is )?(?:depleted|exhausted)|payment required|overloaded|Max number of llm calls/i;

const PROVIDER_SPECIFIC =
  /function_declarations|invalid value at 'tools\[|timed out: no progress for|VALIDATION CIRCUIT BREAKER|MODEL_FORMAT_ERROR|STALL_BUDGET_EXCEEDED|failoverRecommended/i;

const FAILOVER_STATUSES = new Set([402, 404, 429, 500, 502, 503, 529]);

/** The longest retry-after the runner will sit out on one provider (30s). */
export const DEFAULT_RETRY_AFTER_CAP_MS = 30_000;

export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ProviderHttpError';
  }
}

export function parseRetryAfterHeader(value: string | null | undefined, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err ?? ''));

export function errorStatusOf(err: unknown): number | undefined {
  const carried = (err as any)?.status ?? (err as any)?.statusCode;
  if (Number.isInteger(carried)) return carried;
  const msg = messageOf(err);
  const found =
    /^\s*(\d{3})\b/.exec(msg)?.[1] ??
    /(?:\bAPI |\bHTTP |\bstatus\W{0,3}|\bcode\W{0,3})(404|429|500|502|503|529)\b/i.exec(msg)?.[1];
  return found ? Number(found) : undefined;
}

export function retryAfterMsOf(err: unknown): number | undefined {
  const carried = (err as any)?.retryAfterMs;
  if (typeof carried === 'number' && Number.isFinite(carried) && carried >= 0) return Math.ceil(carried);
  const msg = messageOf(err);
  const seconds =
    /retry in ([\d.]+)\s*s\b/i.exec(msg)?.[1] ??
    /"retryDelay"\s*:\s*"([\d.]+)s"/i.exec(msg)?.[1] ??
    /retry[-_ ]after["':\s]+([\d.]+)/i.exec(msg)?.[1];
  const n = seconds === undefined ? NaN : Number(seconds);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n * 1000) : undefined;
}

export function isFailoverError(err: unknown): boolean {
  const msg = messageOf(err);
  const status = errorStatusOf(err);
  return (
    LIMIT_ERROR.test(msg) ||
    PROVIDER_SPECIFIC.test(msg) ||
    (status !== undefined && FAILOVER_STATUSES.has(status)) ||
    /no longer available|model.*not found/i.test(msg)
  );
}

export function providerConfigured(provider: Provider): boolean {
  switch (provider) {
    case 'local': return false; // never a silent failover target: a local model is opted into, not fallen back to
    case 'anthropic': return !!env('ANTHROPIC_API_KEY');
    case 'deepseek': return !!env('DEEPSEEK_API_KEY');
    case 'groq': return !!env('GROQ_API_KEY');
    case 'openrouter': return !!env('OPENROUTER_API_KEY');
    case 'huggingface': return !!(env('HUGGINGFACE_API_KEY') || env('HF_TOKEN'));
    case 'cerebras': return !!env('CEREBRAS_API_KEY');
    case 'mistral': return !!env('MISTRAL_API_KEY');
    case 'cloudflare': return !!(env('CLOUDFLARE_API_KEY') || env('CLOUDFLARE_API_TOKEN')) && !!cloudflareBaseUrl();
    default: return !!(env('GEMINI_API_KEY') || env('GOOGLE_API_KEY'));
  }
}

import { isOfflineLocalOnly } from '../preferences/store.js';

export function fallbackDisabled(): boolean {
  if (isOfflineLocalOnly()) return true;
  return /^(off|false|0|none)$/i.test(env('LLM_FALLBACK') ?? '');
}

export const RING_ORDER: Record<Provider, Provider[]> = {
  gemini: ['deepseek', 'anthropic', 'groq', 'cerebras', 'mistral', 'openrouter', 'cloudflare', 'huggingface'],
  deepseek: ['gemini', 'anthropic', 'groq', 'cerebras', 'mistral', 'openrouter', 'cloudflare', 'huggingface'],
  anthropic: ['gemini', 'deepseek', 'groq', 'cerebras', 'mistral', 'openrouter', 'cloudflare', 'huggingface'],
  groq: ['gemini', 'deepseek', 'anthropic', 'cerebras', 'mistral', 'openrouter', 'cloudflare', 'huggingface'],
  cerebras: ['gemini', 'deepseek', 'anthropic', 'groq', 'mistral', 'openrouter', 'cloudflare', 'huggingface'],
  mistral: ['gemini', 'deepseek', 'anthropic', 'groq', 'cerebras', 'openrouter', 'cloudflare', 'huggingface'],
  openrouter: ['gemini', 'deepseek', 'anthropic', 'groq', 'cerebras', 'mistral', 'cloudflare', 'huggingface'],
  cloudflare: ['gemini', 'deepseek', 'anthropic', 'groq', 'cerebras', 'mistral', 'openrouter', 'huggingface'],
  huggingface: ['gemini', 'deepseek', 'anthropic', 'groq', 'cerebras', 'mistral', 'openrouter', 'cloudflare'],
  local: ['gemini', 'deepseek', 'anthropic', 'groq', 'cerebras', 'mistral', 'openrouter', 'cloudflare', 'huggingface'],
};

export function areFrontierModelsEnabled(): boolean {
  if (isOfflineLocalOnly()) return false;
  const explicit = env('FRONTIER_MODELS_ENABLED');
  if (explicit && /^(false|0|off|disabled)$/i.test(explicit)) return false;
  const explicitDisable = env('DISABLE_FRONTIER_MODELS');
  if (explicitDisable && /^(true|1|on)$/i.test(explicitDisable)) return false;

  const provider = (env('LLM_PROVIDER') || '').toLowerCase();
  if (provider === 'local' || provider === 'ollama') {
    return false;
  }

  return FRONTIER_PROVIDERS.some(providerConfigured);
}

export function isFrontierModel(modelOrProvider?: string): boolean {
  if (!modelOrProvider) return false;
  const m = modelOrProvider.toLowerCase();
  return (
    m.includes('gemini') ||
    m.includes('claude') ||
    m.includes('sonnet') ||
    m.includes('opus') ||
    m.includes('deepseek-reasoner') ||
    m.includes('deepseek-chat') ||
    m.includes('gpt-4')
  );
}

export function isLocalOrSlm(modelOrProvider?: string): boolean {
  if (!modelOrProvider) return true;
  const m = modelOrProvider.toLowerCase();
  return (
    m === 'local' ||
    m === 'ollama' ||
    m.includes('gemma') ||
    m.includes('llama') ||
    m.includes('qwen') ||
    m.includes('phi') ||
    m.includes('mistral')
  );
}
