/** How well the local model tier has actually done on a given archetype, from the run ledger — the router's one data-driven signal. */
import { getImprovementStore } from './store.js';
import type { RunStat } from './store.js';
import { getChatTierPerformance } from '../channels/chat_metrics.js';

export interface TierPerformance {
  runs: number;
  successRate: number;
  avgDurationMs: number;
  avgTokens: number;
}

/** A run stayed on the local tier the whole way: no other provider shows real token usage in its breakdown. */
function stayedLocal(run: RunStat): boolean {
  const byProvider = run.usage?.byProvider;
  if (!byProvider) return true;
  return Object.entries(byProvider).every(([provider, usage]) => provider === 'local' || !usage.totalTokens);
}

/** The same "did this run fail" predicate used to render evidence in evidence_render.ts, reused here for consistency. */
function failed(run: RunStat): boolean {
  return run.status === 'FAILED_EXECUTION' || run.gatePassed === false;
}

/**
 * Local-tier runs of this archetype, and how often they succeeded. `undefined` when there is no local-tier history for
 * it yet, so a caller can tell "no data" apart from "0% success".
 */
export function localTierPerformance(archetype: string, opts: { limit?: number } = {}): TierPerformance | undefined {
  if (archetype === 'chat') {
    const chatStats = getChatTierPerformance();
    if (chatStats) return chatStats;
  }
  const runs = getImprovementStore()
    .recentRunsAll(opts.limit ?? 300)
    .filter((r) => r.archetype === archetype && stayedLocal(r));
  if (runs.length === 0) return undefined;
  const succeeded = runs.filter((r) => !failed(r)).length;
  const avg = (pick: (r: RunStat) => number | undefined) => runs.reduce((sum, r) => sum + (pick(r) ?? 0), 0) / runs.length;
  return {
    runs: runs.length,
    successRate: succeeded / runs.length,
    avgDurationMs: avg((r) => r.durationMs),
    avgTokens: avg((r) => r.totalTokens),
  };
}
