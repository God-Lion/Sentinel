/**
 * Metabolic Energy & Token Accounting for the Entity.
 *
 * Tracks consumption, burn rates, and energy reserves. When token budgets run low,
 * computes hibernation / resting thresholds rather than abruptly hard-crashing.
 */
import type { BoardStore } from '../board/store.js';
import { getUsageMeter, type UsageTotals } from '../telemetry/usage_meter.js';
import { areFrontierModelsEnabled } from '../config/env.js';
import type { MetabolicVitals } from './state.js';

export interface BurnEvent {
  timestamp: number;
  tokens: number;
  costUsd: number;
}

export class MetabolismTracker {
  private readonly burnHistory: BurnEvent[] = [];
  private readonly windowMs: number = 15 * 60 * 1000; // 15 minute rolling window
  private lastBaseline: UsageTotals;

  constructor(private readonly getStore?: () => BoardStore | undefined) {
    this.lastBaseline = getUsageMeter().snapshot();
  }

  recordSpend(tokens: number, costUsd: number, now = Date.now()): void {
    this.burnHistory.push({ timestamp: now, tokens, costUsd });
    this.prune(now);
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.burnHistory.length > 0 && this.burnHistory[0].timestamp < cutoff) {
      this.burnHistory.shift();
    }
  }

  getVitals(now = Date.now()): MetabolicVitals {
    this.prune(now);

    const frontierEnabled = areFrontierModelsEnabled();
    const store = this.getStore?.();
    let spentTodayUsd = 0;
    let dailyBudgetUsd = 50; // sensible fallback default
    if (store) {
      // The same count and limit Autopilot uses, so extending or resetting the budget changes both
      spentTodayUsd = frontierEnabled ? store.spentToday(now) : 0;
      dailyBudgetUsd = store.dailyLimit(now) || 50;
    }

    // Energy reserves: strictly applies to commercial frontier models (Gemini, Claude, DeepSeek).
    // When frontier models are disabled, local SLMs operate with 100% unmetered energy.
    const energyPercent = frontierEnabled
      ? (dailyBudgetUsd > 0
          ? Math.max(0, Math.min(100, Math.round(((dailyBudgetUsd - spentTodayUsd) / dailyBudgetUsd) * 100)))
          : 100)
      : 100;

    // Rolling burn rate calculation
    let rollingTokens = 0;
    let rollingCost = 0;
    for (const event of this.burnHistory) {
      rollingTokens += event.tokens;
      rollingCost += event.costUsd;
    }

    const windowMinutes = Math.max(1, this.windowMs / 60000);
    const burnRateTokensPerMin = Math.round(rollingTokens / windowMinutes);
    const burnRateUsdPerHour = frontierEnabled ? Number(((rollingCost / windowMinutes) * 60).toFixed(4)) : 0;

    const usage = getUsageMeter().snapshot();

    return {
      spentTodayUsd: Number(spentTodayUsd.toFixed(4)),
      dailyBudgetUsd,
      energyPercent,
      burnRateTokensPerMin,
      burnRateUsdPerHour,
      totalTokensToday: usage.totalTokens,
      activeCalls: usage.calls,
      frontierEnabled,
      tier: frontierEnabled ? 'frontier' : 'slm_local',
    };
  }

  /**
   * True if metabolic reserves are exhausted or below critical hibernation levels.
   * Energy constraints apply strictly to commercial frontier models; local SLMs are never low energy.
   */
  isLowEnergy(now = Date.now()): boolean {
    if (!areFrontierModelsEnabled()) return false;
    const vitals = this.getVitals(now);
    return vitals.energyPercent <= 5 || vitals.spentTodayUsd >= vitals.dailyBudgetUsd;
  }
}
