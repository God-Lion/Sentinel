/**
 * Model resolution, provider factory, and 4-tier / frontier evaluation routing.
 */
import { DeepSeekLlm } from '../utils/deepseek_llm.js';
import { AnthropicLlm } from '../utils/anthropic_llm.js';
import { getRunScope } from '../runtime/run_scope.js';
import type { FallbackModel, Provider, RoutingDecision, TaskRoutingInput } from './types.js';
import {
  categorizeFourTier,
  cloudflareBaseUrl,
  ANTHROPIC_LLM_MODEL,
  CEREBRAS_BASE_URL,
  CEREBRAS_MODEL,
  CLOUDFLARE_MODEL,
  DEEPSEEK_MODEL,
  GEMINI_MODEL,
  GROQ_BASE_URL,
  GROQ_MODEL,
  HUGGINGFACE_BASE_URL,
  HUGGINGFACE_MODEL,
  LOCAL_LLM_BASE_URL,
  LOCAL_LLM_MODEL,
  MISTRAL_BASE_URL,
  MISTRAL_MODEL,
  OPENROUTER_BASE_URL,
  OPENROUTER_MODEL,
} from './config.js';
import {
  areFrontierModelsEnabled,
  fallbackDisabled,
  providerConfigured,
  RING_ORDER,
} from './ring.js';

const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[k] : undefined) || undefined;

export function normalizeRoleName(role?: string): string {
  if (!role) return '';
  return role
    .trim()
    .replace(/Agent$/i, '')
    .replace(/[-\s]+/g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/__+/g, '_')
    .toUpperCase();
}

export function parseProvider(raw?: string): Provider {
  const p = (raw || '').toLowerCase().trim();
  if (p === 'claude' || p === 'anthropic') return 'anthropic';
  if (p === 'deepseek') return 'deepseek';
  if (p === 'local' || p === 'ollama' || p === 'lmstudio' || p === 'lm-studio') return 'local';
  if (p === 'groq') return 'groq';
  if (p === 'openrouter') return 'openrouter';
  if (p === 'huggingface' || p === 'hf') return 'huggingface';
  if (p === 'cerebras') return 'cerebras';
  if (p === 'mistral') return 'mistral';
  if (p === 'cloudflare' || p === 'cf' || p === 'cloudflare-workers-ai') return 'cloudflare';
  return 'gemini';
}

import { isOfflineLocalOnly } from '../preferences/store.js';
import { getActivitySource, getVramSnapshot, isChannelIdle, pinnedVoiceEngine } from './vram_policy.js';

export function getExplicitRoleProvider(role?: string): Provider | undefined {
  if (isOfflineLocalOnly()) return undefined;
  const norm = normalizeRoleName(role);
  const raw = norm
    ? env(`LLM_PROVIDER_${norm}`) || (role ? env(`LLM_PROVIDER_${role.trim().replace(/[-\s]+/g, '_').toUpperCase()}`) : undefined)
    : undefined;
  return raw ? parseProvider(raw) : undefined;
}

export function resolveProvider(role?: string): Provider {
  if (isOfflineLocalOnly()) return 'local';
  const norm = normalizeRoleName(role);
  const roleEnv = norm
    ? env(`LLM_PROVIDER_${norm}`) || (role ? env(`LLM_PROVIDER_${role.trim().replace(/[-\s]+/g, '_').toUpperCase()}`) : undefined)
    : undefined;

  const scopeOverride = getRunScope()?.providerOverride;
  const envOverride = env('LLM_PROVIDER_OVERRIDE');
  const override = scopeOverride || envOverride;

  const isPlanner = role && /planner/i.test(role);
  const plannerDefault = isPlanner
    ? ((env('LLM_PROVIDER_TASK_PLANNER')?.toLowerCase() as Provider | undefined) ||
        (areFrontierModelsEnabled() ? 'gemini' : undefined))
    : undefined;

  const base = override || roleEnv || plannerDefault || env('LLM_PROVIDER') || 'gemini';
  const resolved = parseProvider(roleEnv || base);
  if (override && resolved === 'local') {
    const forced = parseProvider(override);
    return forced === 'deepseek' || forced === 'anthropic' ? forced : 'gemini';
  }
  return resolved;
}

const localModelOf = (): string =>
  env('LOCAL_LLM_MODEL') ?? env('PRIMARY_SLM_MODEL') ?? env('WORKER_SLM_MODEL') ?? LOCAL_LLM_MODEL;

const localBaseUrlOf = (): string =>
  env('LOCAL_LLM_BASE_URL') ?? env('PRIMARY_SLM_BASE_URL') ?? env('WORKER_SLM_BASE_URL') ?? LOCAL_LLM_BASE_URL;

const DEFAULT_SECONDARY_SLM_ROLES = ['triage', 'workspace_analyst', 'workspace-analyst', 'task_planner', 'task-planner'];

function roleUsesSecondarySlm(role?: string): boolean {
  if (!role) return false;
  const rawList = env('SECONDARY_SLM_ROLES');
  if (rawList && /^(off|false|0|none)$/i.test(rawList)) return false;
  const tokens = (rawList ? rawList.split(',') : DEFAULT_SECONDARY_SLM_ROLES)
    .map((s) => s.trim().toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
  const normRole = role.toLowerCase().replace(/agent$/i, '').replace(/[^a-z0-9]/g, '');
  return tokens.some((tok) => normRole === tok || normRole.includes(tok));
}

export function localTargetForRole(role?: string): { model: string; baseUrl: string } {
  if (role) {
    const roleKey = role.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const explicit = env(`LOCAL_LLM_MODEL_${roleKey}`);
    if (explicit) return { model: explicit, baseUrl: localBaseUrlOf() };
  }
  const secModel = env('SECONDARY_SLM_MODEL');
  if (secModel && !/^(off|false|0|none)$/i.test(secModel) && roleUsesSecondarySlm(role)) {
    const secondaryPinnedForVoice = pinnedVoiceEngine() === 'secondary';
    const activityRegistered = Boolean(getActivitySource());
    const vramHigh = getVramSnapshot().pressure === 'high';
    const allowSecondary = !secondaryPinnedForVoice && !vramHigh && (!activityRegistered || isChannelIdle());
    if (allowSecondary) {
      const secBase = env('SECONDARY_SLM_BASE_URL') ?? localBaseUrlOf();
      return { model: secModel, baseUrl: secBase };
    }
  }
  return { model: localModelOf(), baseUrl: localBaseUrlOf() };
}

export function modelNameOf(provider: Provider): string {
  switch (provider) {
    case 'deepseek': return DEEPSEEK_MODEL;
    case 'anthropic': return ANTHROPIC_LLM_MODEL;
    case 'local': return localModelOf();
    case 'groq': return GROQ_MODEL;
    case 'openrouter': return OPENROUTER_MODEL;
    case 'huggingface': return HUGGINGFACE_MODEL;
    case 'cerebras': return CEREBRAS_MODEL;
    case 'mistral': return MISTRAL_MODEL;
    case 'cloudflare': return CLOUDFLARE_MODEL;
    default: return GEMINI_MODEL;
  }
}

const localLlm = (role?: string) => {
  const target = localTargetForRole(role);
  return new DeepSeekLlm({ provider: 'local', model: target.model, baseUrl: target.baseUrl });
};
const deepseekLlm = () => new DeepSeekLlm({ model: DEEPSEEK_MODEL, apiKey: env('DEEPSEEK_API_KEY'), baseUrl: env('DEEPSEEK_BASE_URL') });
const anthropicLlm = () => new AnthropicLlm({ model: ANTHROPIC_LLM_MODEL, apiKey: env('ANTHROPIC_API_KEY'), baseUrl: env('ANTHROPIC_BASE_URL') });
const groqLlm = () => new DeepSeekLlm({ provider: 'groq', model: GROQ_MODEL, apiKey: env('GROQ_API_KEY'), baseUrl: GROQ_BASE_URL });
const openrouterLlm = () => new DeepSeekLlm({ provider: 'openrouter', model: OPENROUTER_MODEL, apiKey: env('OPENROUTER_API_KEY'), baseUrl: OPENROUTER_BASE_URL });
const huggingfaceLlm = () => new DeepSeekLlm({ provider: 'huggingface', model: HUGGINGFACE_MODEL, apiKey: env('HUGGINGFACE_API_KEY') ?? env('HF_TOKEN'), baseUrl: HUGGINGFACE_BASE_URL });
const cerebrasLlm = () => new DeepSeekLlm({ provider: 'cerebras', model: CEREBRAS_MODEL, apiKey: env('CEREBRAS_API_KEY'), baseUrl: CEREBRAS_BASE_URL });
const mistralLlm = () => new DeepSeekLlm({ provider: 'mistral', model: MISTRAL_MODEL, apiKey: env('MISTRAL_API_KEY'), baseUrl: MISTRAL_BASE_URL });
const cloudflareLlm = () => new DeepSeekLlm({ provider: 'cloudflare', model: CLOUDFLARE_MODEL, apiKey: env('CLOUDFLARE_API_KEY') ?? env('CLOUDFLARE_API_TOKEN'), baseUrl: cloudflareBaseUrl() });

export function modelForProvider(provider: Provider, role?: string): string | DeepSeekLlm | AnthropicLlm {
  switch (provider) {
    case 'local': return localLlm(role);
    case 'deepseek': return deepseekLlm();
    case 'anthropic': return anthropicLlm();
    case 'groq': return groqLlm();
    case 'openrouter': return openrouterLlm();
    case 'huggingface': return huggingfaceLlm();
    case 'cerebras': return cerebrasLlm();
    case 'mistral': return mistralLlm();
    case 'cloudflare': return cloudflareLlm();
    default: return GEMINI_MODEL;
  }
}

export function resolveModel(role?: string): string | DeepSeekLlm | AnthropicLlm {
  return modelForProvider(resolveProvider(role), role);
}

export function resolveFallbackRing(current: Provider): FallbackModel[] {
  if (fallbackDisabled()) return [];
  return RING_ORDER[current]
    .filter(providerConfigured)
    .map((provider): FallbackModel => ({ provider, modelName: modelNameOf(provider), model: modelForProvider(provider) }));
}

export function resolveFallback(current: Provider): FallbackModel | undefined {
  return resolveFallbackRing(current)[0];
}

// ---- Frontier & Tier Escalation Heuristics ----
export {
  FRONTIER_ARCHETYPES,
  HEAVY_KEYWORDS,
  frontierAvailable,
  frontierProvider,
  frontierStatus,
  setExplorationRollForTesting,
  setCpuLoadForTesting,
  resetCpuMonitorForTesting,
  currentCpuLoad,
  decideTier,
} from '../cognition/index.js';

import { frontierProvider, decideTier } from '../cognition/index.js';

export const resolveFrontierProvider = frontierProvider;

/**
 * Evaluates whether a task can run on local SLM (Tier 1/Tier 2) or requires escalation to Frontier (Tier 3/Tier 4).
 */
export function evaluateModelTier(task: TaskRoutingInput): RoutingDecision {
  return decideTier(task);
}
