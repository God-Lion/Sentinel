/**
 * Centralized model configuration, environment reading, and 4-tier mapping.
 */
import '../config/load_env.js';
import type { FourTierCategory, ModelTier, Provider } from './types.js';

const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[k] : undefined) || undefined;

export function envInt(name: string, fallback: number, min = 1): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

// ---- Frontier & Cloud Models ----
export const GEMINI_MODEL = env('GEMINI_MODEL') ?? 'gemini-3.8-flash';
export const DEEPSEEK_MODEL = env('DEEPSEEK_MODEL') ?? 'deepseek-chat';
export const ANTHROPIC_LLM_MODEL = env('ANTHROPIC_MODEL') ?? 'claude-sonnet-5-5';
export const FRONTIER_MODEL = env('FRONTIER_MODEL') ?? env('ANTHROPIC_MODEL') ?? 'gemini-1.5-pro';

// ---- Frontier Failover Ring Members ----
export const GROQ_MODEL = env('GROQ_MODEL') ?? 'llama-3.3-70b-versatile';
export const GROQ_BASE_URL = env('GROQ_BASE_URL') ?? 'https://api.groq.com/openai/v1';

export const OPENROUTER_MODEL = env('OPENROUTER_MODEL') ?? 'openrouter/auto';
export const OPENROUTER_BASE_URL = env('OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1';

export const HUGGINGFACE_MODEL = env('HUGGINGFACE_MODEL') ?? 'meta-llama/Llama-3.3-70B-Instruct';
export const HUGGINGFACE_BASE_URL = env('HUGGINGFACE_BASE_URL') ?? 'https://router.huggingface.co/v1';

export const CEREBRAS_MODEL = env('CEREBRAS_MODEL') ?? 'llama-3.3-70b';
export const CEREBRAS_BASE_URL = env('CEREBRAS_BASE_URL') ?? 'https://api.cerebras.ai/v1';

export const MISTRAL_MODEL = env('MISTRAL_MODEL') ?? 'mistral-large-latest';
export const MISTRAL_BASE_URL = env('MISTRAL_BASE_URL') ?? 'https://api.mistral.ai/v1';

export const CLOUDFLARE_MODEL = env('CLOUDFLARE_MODEL') ?? '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

export function cloudflareBaseUrl(): string | undefined {
  const accountId = env('CLOUDFLARE_ACCOUNT_ID');
  return env('CLOUDFLARE_BASE_URL') ?? (accountId ? `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1` : undefined);
}

// ---- Local SLMs (Dual On-Machine Models) ----
export const LOCAL_LLM_MODEL =
  env('LOCAL_LLM_MODEL') ?? env('PRIMARY_SLM_MODEL') ?? env('WORKER_SLM_MODEL') ?? 'gemma4:12b';
export const LOCAL_LLM_BASE_URL =
  env('LOCAL_LLM_BASE_URL') ??
  env('PRIMARY_SLM_BASE_URL') ??
  env('WORKER_SLM_BASE_URL') ??
  (env('LLM_PROVIDER')?.toLowerCase() === 'ollama' ? 'http://localhost:11434/v1' : 'http://localhost:1234/v1');

// Primary Local SLM (default: Gemma 4 12B)
export const PRIMARY_SLM_MODEL = env('PRIMARY_SLM_MODEL') ?? env('WORKER_SLM_MODEL') ?? 'gemma4:12b';
export const PRIMARY_SLM_BASE_URL = env('PRIMARY_SLM_BASE_URL') ?? env('WORKER_SLM_BASE_URL') ?? 'http://localhost:1234/v1';
export const WORKER_SLM_MODEL = PRIMARY_SLM_MODEL;
export const WORKER_SLM_BASE_URL = PRIMARY_SLM_BASE_URL;

// Secondary Local SLM (default: Ollama running Qwen 3 8B)
export const SECONDARY_SLM_MODEL = env('SECONDARY_SLM_MODEL') ?? env('BACKUP_SLM_MODEL') ?? 'qwen3:8b';
export const SECONDARY_SLM_BASE_URL = env('SECONDARY_SLM_BASE_URL') ?? env('BACKUP_SLM_BASE_URL') ?? 'http://localhost:11434/v1';
export const BACKUP_SLM_MODEL = SECONDARY_SLM_MODEL;
export const BACKUP_SLM_BASE_URL = SECONDARY_SLM_BASE_URL;

// Optional additional candidate names the Secondary SLM server may have tagged the model under,
// comma-separated (e.g. "llama3.2-1b-tool,llama3.2-1b-tool:latest").
// The configured SECONDARY_SLM_MODEL is always tried first; list extras here for Ollama installs
// that tag the same model under a different name.
export const SECONDARY_SLM_ALIASES = env('SECONDARY_SLM_ALIASES') ?? '';

/** All commercial frontier providers in priority order */
export const FRONTIER_PROVIDERS: readonly Provider[] = [
  'gemini',
  'deepseek',
  'anthropic',
  'groq',
  'cerebras',
  'mistral',
  'openrouter',
  'cloudflare',
  'huggingface',
] as const;

/**
 * Maps any provider/model pair into one of the 4 formal tiers:
 * Tier 1: Reflex SLM (Fastest edge triage)
 * Tier 2: Worker SLM (Local synthesis & drafting)
 * Tier 3: Cloud Workhorse (High-speed multi-agent execution)
 * Tier 4: Heavy Frontier (Deep cognitive reasoning & security audit)
 */
export function categorizeFourTier(tier: ModelTier, provider: Provider, modelName?: string): FourTierCategory {
  if (tier === 'tier1' || tier === 'reflex') return 'tier1_reflex';
  if (tier === 'tier2' || tier === 'worker') return 'tier2_worker';
  if (tier === 'tier3' || tier === 'cloud') return 'tier3_cloud';
  if (tier === 'tier4' || tier === 'frontier') return 'tier4_frontier';

  if (provider === 'local') {
    const m = (modelName || LOCAL_LLM_MODEL).toLowerCase();
    if (m.includes('1b') || m.includes('llama_3.2_1b') || m.includes('reflex')) {
      return 'tier1_reflex';
    }
    return 'tier2_worker';
  }

  // Cloud providers
  const m = (modelName || '').toLowerCase();
  if (
    provider === 'anthropic' ||
    m.includes('pro') ||
    m.includes('opus') ||
    m.includes('sonnet') ||
    m.includes('reasoner') ||
    m.includes('r1')
  ) {
    return 'tier4_frontier';
  }

  return 'tier3_cloud';
}
