/**
 * Process-wide LLM token accounting.
 *
 * Every LlmAgent registers `recordModelUsage` as an `afterModelCallback`, so orchestrators can
 * report the tokens a run actually consumed instead of hardcoded figures. Providers that return
 * no `usageMetadata` (e.g. the offline MockLlm) are estimated from the response text and flagged
 * via `estimatedCalls` so callers can tell measured numbers from estimates.
 *
 * Tokens are also kept per provider (so a local model is not charged like a paid one, see `config/pricing.ts`) and per agent (so a
 * run's cost can be traced to the stage that spent it), and a run scope can carry a token limit that stops the run when reached (paid providers only: local tokens are free).
 */

import { getRunScope } from '../runtime/run_scope.js';
import { costOfUsage, priceTableFromEnv, totalCostUsd } from '../config/pricing.js';

export interface ProviderUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  calls: number;
  cachedPromptTokens?: number;
}

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  calls: number;
  estimatedCalls: number;
  /** By the provider that answered (`gemini`, `deepseek`, `anthropic`, `local`); a response that does not say is counted as `gemini`. */
  byProvider?: Record<string, ProviderUsage>;
  /** By the agent whose turn it was; the biggest spenders are what to look at first. */
  byAgent?: Record<string, ProviderUsage>;
  /** By specific model id when reported by provider metadata or attribution. */
  byModel?: Record<string, ProviderUsage>;
  /**
   * Model calls whose whole answer was a request to look (list a folder, read a file, search notes), and the tokens they cost.
   * Each one re-sends the whole prompt, so this is the price of an agent finding its way around; `reconTokens / totalTokens` says
   * whether handing agents the lay of the land up front (graph pre-grounding) would pay.
   */
  reconCalls?: number;
  reconTokens?: number;
}

/** The tools that only look. A call that asks for nothing else is a reconnaissance call. */
export const RECON_TOOLS: ReadonlySet<string> = new Set(['list_workspace_directory', 'read_workspace_file', 'read_file', 'notes_search', 'notes_list']);

/** True when the response asks for tools and every one of them only looks. */
export function isReconCall(response: any): boolean {
  const calls = ((response?.content?.parts ?? []) as any[]).filter((p) => p?.functionCall).map((p) => String(p.functionCall.name ?? ''));
  return calls.length > 0 && calls.every((name) => RECON_TOOLS.has(name));
}

/** Rough industry rule of thumb: ~4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const emptyUsage = (): ProviderUsage => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 });

const emptyTotals = (): UsageTotals => ({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  calls: 0,
  estimatedCalls: 0,
  byProvider: {},
  byAgent: {},
  byModel: {},
  reconCalls: 0,
  reconTokens: 0,
});

const copyGroups = (groups: Record<string, ProviderUsage> | undefined): Record<string, ProviderUsage> =>
  Object.fromEntries(Object.entries(groups ?? {}).map(([k, v]) => [k, { ...v }]));

const subtractGroups = (now: Record<string, ProviderUsage> | undefined, before: Record<string, ProviderUsage> | undefined): Record<string, ProviderUsage> => {
  const out: Record<string, ProviderUsage> = {};
  for (const [key, u] of Object.entries(now ?? {})) {
    const b = before?.[key] ?? emptyUsage();
    const cached = (u.cachedPromptTokens ?? 0) - (b.cachedPromptTokens ?? 0);
    const d: ProviderUsage = {
      promptTokens: u.promptTokens - b.promptTokens,
      completionTokens: u.completionTokens - b.completionTokens,
      totalTokens: u.totalTokens - b.totalTokens,
      calls: u.calls - b.calls,
      ...(cached > 0 && { cachedPromptTokens: cached }),
    };
    if (d.calls > 0 || d.totalTokens > 0) out[key] = d;
  }
  return out;
};

/** The most distinct agent names kept, so a pathological run cannot grow the record without bound. */
const MAX_AGENTS = 50;

function extractTokenCounts(response: any): { prompt: number; completion: number; total: number; cached: number; estimated: boolean } {
  const usage = response?.usageMetadata;
  if (usage && (usage.totalTokenCount || usage.promptTokenCount || usage.candidatesTokenCount)) {
    const prompt = usage.promptTokenCount ?? 0;
    const completion = usage.candidatesTokenCount ?? 0;
    const cached = Number(usage.cachedContentTokenCount ?? usage.promptTokensDetails?.cachedTokens ?? 0) || 0;
    return { prompt, completion, total: usage.totalTokenCount ?? prompt + completion, cached, estimated: false };
  }
  const parts: any[] = response?.content?.parts ?? [];
  const text = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
  const est = estimateTokens(text);
  return { prompt: 0, completion: est, total: est, cached: 0, estimated: true };
}

function addUsageBucket(
  groups: Record<string, ProviderUsage>,
  key: string,
  counts: { prompt: number; completion: number; total: number; cached: number }
): void {
  const g = (groups[key] ??= emptyUsage());
  g.promptTokens += counts.prompt;
  g.completionTokens += counts.completion;
  g.totalTokens += counts.total;
  g.calls++;
  if (counts.cached > 0) g.cachedPromptTokens = (g.cachedPromptTokens ?? 0) + counts.cached;
}

export class UsageMeter {
  private totals: UsageTotals = emptyTotals();

  record(response: any, attribution: { provider?: string; agent?: string; model?: string } = {}): void {
    const provider = String(attribution.provider ?? response?.customMetadata?.provider ?? 'gemini');
    const agent = attribution.agent ? String(attribution.agent) : undefined;
    const modelRaw = attribution.model ?? response?.modelVersion ?? response?.customMetadata?.model;
    const model = typeof modelRaw === 'string' && modelRaw.trim() ? modelRaw.trim() : undefined;
    const counts = extractTokenCounts(response);

    this.totals.calls++;
    if (counts.estimated) this.totals.estimatedCalls++;
    this.totals.promptTokens += counts.prompt;
    this.totals.completionTokens += counts.completion;
    this.totals.totalTokens += counts.total;
    if (isReconCall(response)) {
      this.totals.reconCalls = (this.totals.reconCalls ?? 0) + 1;
      this.totals.reconTokens = (this.totals.reconTokens ?? 0) + counts.total;
    }

    addUsageBucket((this.totals.byProvider ??= {}), provider, counts);
    this.recordBounded(this.totals.byAgent ??= {}, agent, counts);
    this.recordBounded(this.totals.byModel ??= {}, model, counts);
  }

  private recordBounded(
    buckets: Record<string, ProviderUsage>,
    key: string | undefined,
    counts: { prompt: number; completion: number; total: number; cached: number }
  ): void {
    if (!key) return;
    if (buckets[key] || Object.keys(buckets).length < MAX_AGENTS) addUsageBucket(buckets, key, counts);
  }

  snapshot(): UsageTotals {
    return {
      ...this.totals,
      byProvider: copyGroups(this.totals.byProvider),
      byAgent: copyGroups(this.totals.byAgent),
      byModel: copyGroups(this.totals.byModel),
    };
  }

  /** Usage accrued since an earlier `snapshot()`. */
  since(baseline: UsageTotals): UsageTotals {
    return {
      promptTokens: this.totals.promptTokens - baseline.promptTokens,
      completionTokens: this.totals.completionTokens - baseline.completionTokens,
      totalTokens: this.totals.totalTokens - baseline.totalTokens,
      calls: this.totals.calls - baseline.calls,
      estimatedCalls: this.totals.estimatedCalls - baseline.estimatedCalls,
      byProvider: subtractGroups(this.totals.byProvider, baseline.byProvider),
      byAgent: subtractGroups(this.totals.byAgent, baseline.byAgent),
      byModel: subtractGroups(this.totals.byModel, baseline.byModel),
      reconCalls: (this.totals.reconCalls ?? 0) - (baseline.reconCalls ?? 0),
      reconTokens: (this.totals.reconTokens ?? 0) - (baseline.reconTokens ?? 0),
    };
  }

  reset(): void {
    this.totals = emptyTotals();
  }
}

export const usageMeter = new UsageMeter();

/** The current run's meter when inside a run scope, otherwise the process-wide one. */
export function getUsageMeter(): UsageMeter {
  return getRunScope()?.usage ?? usageMeter;
}

/** The agent name from the callback context, which ADK passes beside the response. */
const agentNameOf = (params: unknown): string | undefined => {
  const context = (params as { context?: { agentName?: unknown } })?.context;
  return typeof context?.agentName === 'string' ? context.agentName : undefined;
};

/**
 * ADK `afterModelCallback`: records usage and leaves the model response untouched. When the run has a token limit
 * (`RunScope.tokenLimit`) and this call took it over, the run is stopped: the call that crossed the line has been paid for, but
 * no further turn starts (agents, tools and the engine all stop at the run's abort signal).
 */
export function recordModelUsage(params: { response: unknown }): undefined {
  const meter = getUsageMeter();
  meter.record(params.response, { agent: agentNameOf(params) });
  const scope = getRunScope();
  if (scope?.tokenLimit && !scope.budgetExceeded && scope.abort) {
    // The limit protects spend: tokens a local model generated on this machine cost nothing and do not count toward it
    // (they are still in the totals and in `byProvider`, and a runaway local loop is bounded by the call cap and the stall timer)
    const totals = meter.snapshot();
    const used = totals.totalTokens - (totals.byProvider?.local?.totalTokens ?? 0);
    if (used > scope.tokenLimit) {
      scope.budgetExceeded = { limit: scope.tokenLimit, used };
      scope.abort();
    }
  }
  // A run approved under a standing permission has a dollar limit of its own: the same cost the board books, checked after every call
  if (scope?.costLimit && !scope.costExceeded && scope.abort) {
    const usedUsd = totalCostUsd(costOfUsage(meter.snapshot().byProvider, priceTableFromEnv()), scope.costLimit.flatUsdPerMTok);
    if (usedUsd > scope.costLimit.usd) {
      scope.costExceeded = { limitUsd: scope.costLimit.usd, usedUsd };
      scope.abort();
    }
  }
  return undefined;
}
