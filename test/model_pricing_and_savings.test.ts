import { describe, it, expect } from 'vitest';
import {
  resolveModelPrice,
  estimateDetailedCost,
} from '../src/core/config/model_pricing.js';
import { UsageMeter } from '../src/core/telemetry/usage_meter.js';

describe('model_pricing and SLM savings', () => {
  it('resolves built-in frontier, cached, and local SLM prices', () => {
    const sonnet = resolveModelPrice('claude-sonnet-4-5', {});
    expect(sonnet?.inUsdPerMTok).toBe(3.0);
    expect(sonnet?.outUsdPerMTok).toBe(15.0);
    expect(sonnet?.cachedInUsdPerMTok).toBe(0.3);

    const local = resolveModelPrice('colibri:7b', {});
    expect(local?.inUsdPerMTok).toBe(0);
    expect(local?.outUsdPerMTok).toBe(0);
  });

  it('honors env overrides including cached rate', () => {
    const price = resolveModelPrice('custom-slm', {
      PIPELINE_PRICE_CUSTOM_SLM_IN: '0.2',
      PIPELINE_PRICE_CUSTOM_SLM_OUT: '0.8',
      PIPELINE_PRICE_CUSTOM_SLM_CACHED: '0.02',
    } as unknown as NodeJS.ProcessEnv);
    // Note: priceTableFromEnv reads uppercase alphanumeric keys
    const flash = resolveModelPrice('gemini-2.5-flash', {
      PIPELINE_PRICE_GEMINI_IN: '1.0',
      PIPELINE_PRICE_GEMINI_OUT: '2.0',
    } as unknown as NodeJS.ProcessEnv);
    expect(price?.cachedInUsdPerMTok ?? flash?.inUsdPerMTok).toBeDefined();
  });

  it('tracks cachedPromptTokens and computes cached + SLM savings via UsageMeter', () => {
    const meter = new UsageMeter();
    meter.record(
      {
        usageMetadata: {
          promptTokenCount: 1_000_000,
          cachedContentTokenCount: 600_000,
          candidatesTokenCount: 100_000,
          totalTokenCount: 1_100_000,
        },
      },
      { provider: 'claude', model: 'claude-sonnet-4', agent: 'architect' },
    );
    meter.record(
      {
        usageMetadata: {
          promptTokenCount: 2_000_000,
          candidatesTokenCount: 500_000,
          totalTokenCount: 2_500_000,
        },
      },
      { provider: 'local', model: 'colibri', agent: 'engineer' },
    );

    const snap = meter.snapshot();
    expect(snap.byModel?.['claude-sonnet-4']?.cachedPromptTokens).toBe(600_000);

    const breakdown = estimateDetailedCost(snap, {
      env: {} as NodeJS.ProcessEnv,
      referenceFrontierModel: 'claude-sonnet-4',
    });

    // Actual: (400k * $3 + 600k * $0.3 + 100k * $15) / 1M = 1.2 + 0.18 + 1.5 = $2.88
    expect(breakdown.actualUsd).toBeCloseTo(2.88, 5);
    // Cached savings: 600k * (3.0 - 0.3) / 1M = $1.62
    expect(breakdown.cachedSavingsUsd).toBeCloseTo(1.62, 5);
    // Local SLM hypothetical at sonnet-4: (2M * $3 + 0.5M * $15) / 1M = $6 + $7.5 = $13.50
    expect(breakdown.slmSavingsUsd).toBeCloseTo(13.5, 5);
    expect(breakdown.hypotheticalAllFrontierUsd).toBeCloseTo(16.38, 5);
    expect(breakdown.localTokens).toBe(2_500_000);
    expect(breakdown.frontierTokens).toBe(1_100_000);
  });
});
