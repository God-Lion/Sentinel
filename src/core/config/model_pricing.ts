/**
 * Per-model input, output, and cached-read pricing plus local-SLM savings calculation.
 * Keeps `src/core/config/pricing.ts` untouched for backward compatibility while providing
 * model-granular USD estimates and counterfactual frontier-vs-local SLM savings.
 */
import type { ProviderUsage, UsageTotals } from '../telemetry/usage_meter.js';
import { priceTableFromEnv } from './pricing.js';

export interface ModelPrice {
  inUsdPerMTok: number;
  outUsdPerMTok: number;
  cachedInUsdPerMTok?: number;
}

export interface ModelCostLine {
  key: string;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  totalTokens: number;
  actualUsd: number;
  cachedSavingsUsd: number;
  isLocal: boolean;
}

export interface DetailedCostBreakdown {
  actualUsd: number;
  cachedSavingsUsd: number;
  localTokens: number;
  frontierTokens: number;
  hypotheticalAllFrontierUsd: number;
  slmSavingsUsd: number;
  referenceFrontierModel: string;
  byModel: ModelCostLine[];
}

export const DEFAULT_REFERENCE_FRONTIER_MODEL = 'gemini-2.5-flash';

export const DEFAULT_MODEL_PRICES: Record<string, ModelPrice> = {
  'gemini-2.5-pro': { inUsdPerMTok: 1.25, outUsdPerMTok: 10.0, cachedInUsdPerMTok: 0.3125 },
  'gemini-2.5-flash': { inUsdPerMTok: 0.15, outUsdPerMTok: 0.6, cachedInUsdPerMTok: 0.0375 },
  'gemini-2.0-flash': { inUsdPerMTok: 0.1, outUsdPerMTok: 0.4, cachedInUsdPerMTok: 0.025 },
  'deepseek-chat': { inUsdPerMTok: 0.27, outUsdPerMTok: 1.1, cachedInUsdPerMTok: 0.07 },
  'deepseek-reasoner': { inUsdPerMTok: 0.55, outUsdPerMTok: 2.19, cachedInUsdPerMTok: 0.14 },
  'claude-sonnet-4': { inUsdPerMTok: 3.0, outUsdPerMTok: 15.0, cachedInUsdPerMTok: 0.3 },
  'claude-haiku-4': { inUsdPerMTok: 0.8, outUsdPerMTok: 4.0, cachedInUsdPerMTok: 0.08 },
  'claude-opus-4': { inUsdPerMTok: 15.0, outUsdPerMTok: 75.0, cachedInUsdPerMTok: 1.5 },
  local: { inUsdPerMTok: 0, outUsdPerMTok: 0, cachedInUsdPerMTok: 0 },
  colibri: { inUsdPerMTok: 0, outUsdPerMTok: 0, cachedInUsdPerMTok: 0 },
  ollama: { inUsdPerMTok: 0, outUsdPerMTok: 0, cachedInUsdPerMTok: 0 },
  lmstudio: { inUsdPerMTok: 0, outUsdPerMTok: 0, cachedInUsdPerMTok: 0 },
};

const LOCAL_KEY_RE = /^(?:local|colibri|ollama|lmstudio)(?:$|[:/_-])/i;

export const isLocalModelKey = (key: string): boolean => LOCAL_KEY_RE.test(key.trim());

/** Resolves USD/1M token pricing for a model id or provider key, preferring `PIPELINE_PRICE_*` overrides. */
export function resolveModelPrice(modelOrProvider: string, env: NodeJS.ProcessEnv = process.env): ModelPrice | undefined {
  const key = modelOrProvider.trim().toLowerCase();
  if (!key) return undefined;

  const envTable = priceTableFromEnv(env);
  const envHit = envTable[key];
  if (envHit) {
    const cachedRaw = Number(env[`PIPELINE_PRICE_${key.toUpperCase()}_CACHED`]);
    return {
      ...envHit,
      ...(Number.isFinite(cachedRaw) && cachedRaw >= 0 && { cachedInUsdPerMTok: cachedRaw }),
    };
  }

  if (isLocalModelKey(key)) return DEFAULT_MODEL_PRICES.local;
  if (DEFAULT_MODEL_PRICES[key]) return DEFAULT_MODEL_PRICES[key];

  for (const [prefix, price] of Object.entries(DEFAULT_MODEL_PRICES)) {
    if (key.startsWith(prefix)) return price;
  }
  return undefined;
}

function priceUsageLine(key: string, usage: ProviderUsage, price: ModelPrice | undefined, flatUsdPerMTok: number): ModelCostLine {
  const cached = Math.min(usage.promptTokens, Math.max(0, usage.cachedPromptTokens ?? 0));
  const uncachedPrompt = Math.max(0, usage.promptTokens - cached);
  const local = isLocalModelKey(key) || (price?.inUsdPerMTok === 0 && price?.outUsdPerMTok === 0);

  if (!price) {
    const actualUsd = (usage.totalTokens / 1e6) * flatUsdPerMTok;
    return {
      key,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      cachedPromptTokens: cached,
      totalTokens: usage.totalTokens,
      actualUsd,
      cachedSavingsUsd: 0,
      isLocal: local,
    };
  }

  const cachedRate = price.cachedInUsdPerMTok ?? price.inUsdPerMTok;
  const actualUsd =
    (uncachedPrompt / 1e6) * price.inUsdPerMTok +
    (cached / 1e6) * cachedRate +
    (usage.completionTokens / 1e6) * price.outUsdPerMTok;
  const cachedSavingsUsd = Math.max(0, (cached / 1e6) * (price.inUsdPerMTok - cachedRate));

  return {
    key,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedPromptTokens: cached,
    totalTokens: usage.totalTokens,
    actualUsd,
    cachedSavingsUsd,
    isLocal: local,
  };
}

/**
 * Computes model/provider-level USD spend, cached-token savings, and counterfactual
 * local-SLM savings relative to `referenceFrontierModel`.
 */
export function estimateDetailedCost(
  usage: UsageTotals,
  opts: { env?: NodeJS.ProcessEnv; flatUsdPerMTok?: number; referenceFrontierModel?: string } = {}
): DetailedCostBreakdown {
  const env = opts.env ?? process.env;
  const flat = opts.flatUsdPerMTok ?? 1;
  const refModel = opts.referenceFrontierModel ?? (env.PIPELINE_REFERENCE_FRONTIER_MODEL?.trim() || DEFAULT_REFERENCE_FRONTIER_MODEL);
  const refPrice = resolveModelPrice(refModel, env) ?? DEFAULT_MODEL_PRICES[DEFAULT_REFERENCE_FRONTIER_MODEL];

  const sourceGroups = usage.byModel && Object.keys(usage.byModel).length > 0 ? usage.byModel : (usage.byProvider ?? {});
  const byModel: ModelCostLine[] = [];
  let actualUsd = 0;
  let cachedSavingsUsd = 0;
  let localTokens = 0;
  let frontierTokens = 0;
  let localPrompt = 0;
  let localCompletion = 0;

  for (const [key, entry] of Object.entries(sourceGroups)) {
    const line = priceUsageLine(key, entry, resolveModelPrice(key, env), flat);
    byModel.push(line);
    actualUsd += line.actualUsd;
    cachedSavingsUsd += line.cachedSavingsUsd;
    if (line.isLocal) {
      localTokens += line.totalTokens;
      localPrompt += line.promptTokens;
      localCompletion += line.completionTokens;
    } else {
      frontierTokens += line.totalTokens;
    }
  }

  const localHypotheticalUsd = (localPrompt / 1e6) * refPrice.inUsdPerMTok + (localCompletion / 1e6) * refPrice.outUsdPerMTok;
  const hypotheticalAllFrontierUsd = actualUsd + localHypotheticalUsd;
  const slmSavingsUsd = Math.max(0, localHypotheticalUsd);

  return {
    actualUsd,
    cachedSavingsUsd,
    localTokens,
    frontierTokens,
    hypotheticalAllFrontierUsd,
    slmSavingsUsd,
    referenceFrontierModel: refModel,
    byModel,
  };
}
