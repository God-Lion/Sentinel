/**
 * What a run's tokens cost, by who answered.
 *
 * The Task Board used to charge every token at one flat rate (`usdPerMillionTokens`), so a run on a local model that costs nothing
 * used up the day's budget like a paid one. Here each provider has its own price, per million tokens, in and out:
 *
 *   PIPELINE_PRICE_<PROVIDER>_IN / PIPELINE_PRICE_<PROVIDER>_OUT   USD per million prompt / completion tokens
 *   PIPELINE_PRICE_<PROVIDER>                                      one price for both
 *
 * with `<PROVIDER>` one of GEMINI, DEEPSEEK, ANTHROPIC, GROQ, OPENROUTER, HUGGINGFACE, CEREBRAS, MISTRAL, CLOUDFLARE, LOCAL. A local
 * model is free unless a price is set. No list prices are built in (they change, and a wrong one is worse than none): a paid
 * provider with no price is *unpriced*, and its tokens are charged at the board's flat rate, as before.
 */
import type { ProviderUsage } from '../telemetry/usage_meter.js';

export interface Price {
  inUsdPerMTok: number;
  outUsdPerMTok: number;
}
export type PriceTable = Record<string, Price | undefined>;

const PROVIDERS = ['gemini', 'deepseek', 'anthropic', 'groq', 'openrouter', 'huggingface', 'cerebras', 'mistral', 'cloudflare', 'local'] as const;

const parsePrice = (value: string | undefined): number | undefined => {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

export function priceTableFromEnv(env: NodeJS.ProcessEnv = process.env): PriceTable {
  const table: PriceTable = { local: { inUsdPerMTok: 0, outUsdPerMTok: 0 } };
  for (const provider of PROVIDERS) {
    const key = `PIPELINE_PRICE_${provider.toUpperCase()}`;
    const both = parsePrice(env[key]);
    const inPrice = parsePrice(env[`${key}_IN`]) ?? both;
    const outPrice = parsePrice(env[`${key}_OUT`]) ?? both;
    if (inPrice !== undefined && outPrice !== undefined) table[provider] = { inUsdPerMTok: inPrice, outUsdPerMTok: outPrice };
  }
  return table;
}

export interface UsageCost {
  /** Money for the tokens of providers that have a price. */
  pricedUsd: number;
  /** Tokens of providers that have none: charged at a flat rate by whoever keeps the books. */
  unpricedTokens: number;
}

export function costOfUsage(byProvider: Record<string, ProviderUsage> | undefined, table: PriceTable = priceTableFromEnv()): UsageCost {
  let pricedUsd = 0;
  let unpricedTokens = 0;
  for (const [provider, usage] of Object.entries(byProvider ?? {})) {
    const price = table[provider];
    if (price) pricedUsd += (usage.promptTokens / 1e6) * price.inUsdPerMTok + (usage.completionTokens / 1e6) * price.outUsdPerMTok;
    else unpricedTokens += usage.totalTokens;
  }
  return { pricedUsd, unpricedTokens };
}

/** The total in USD: what is priced, plus the unpriced tokens at `flatUsdPerMTok`. */
export const totalCostUsd = (cost: UsageCost, flatUsdPerMTok: number): number => cost.pricedUsd + (cost.unpricedTokens / 1e6) * flatUsdPerMTok;
