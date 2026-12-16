import { describe, it, expect } from 'vitest';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { localTierPerformance } from '../src/core/improvement/tier_performance.js';

describe('localTierPerformance', () => {
  it('is undefined when there is no local-tier history for the archetype', () => {
    useImprovementStore(new ImprovementStore());
    expect(localTierPerformance('NO_SUCH_ARCHETYPE')).toBeUndefined();
  });

  it('averages duration and tokens over the matched local-tier runs', () => {
    const store = new ImprovementStore();
    useImprovementStore(store);
    const samples = [
      { durationMs: 1000, totalTokens: 100 },
      { durationMs: 2000, totalTokens: 300 },
      { durationMs: 3000, totalTokens: 500 },
    ];
    samples.forEach((s, i) =>
      store.recordRun({
        initiativeId: `init-${i}`,
        profile: 'godlion',
        workspace: '/repo',
        archetype: 'ENGINEERING_FEATURE',
        activeAgents: [],
        status: 'EXECUTED_SUCCESSFULLY',
        durationMs: s.durationMs,
        totalTokens: s.totalTokens,
        usage: { pricedUsd: 0, byProvider: { local: { totalTokens: s.totalTokens, calls: 1 } } },
      })
    );

    const perf = localTierPerformance('ENGINEERING_FEATURE');
    expect(perf?.runs).toBe(3);
    expect(perf?.successRate).toBe(1);
    expect(perf?.avgDurationMs).toBeCloseTo(2000);
    expect(perf?.avgTokens).toBeCloseTo(300);
  });

  it('a run missing totalTokens counts as 0 toward the average, not as excluded', () => {
    const store = new ImprovementStore();
    useImprovementStore(store);
    store.recordRun({
      initiativeId: 'init-1',
      profile: 'godlion',
      workspace: '/repo',
      archetype: 'ENGINEERING_FEATURE',
      activeAgents: [],
      status: 'EXECUTED_SUCCESSFULLY',
      durationMs: 1000,
      usage: { pricedUsd: 0, byProvider: { local: { totalTokens: 0, calls: 1 } } },
    });
    store.recordRun({
      initiativeId: 'init-2',
      profile: 'godlion',
      workspace: '/repo',
      archetype: 'ENGINEERING_FEATURE',
      activeAgents: [],
      status: 'EXECUTED_SUCCESSFULLY',
      durationMs: 1000,
      totalTokens: 400,
      usage: { pricedUsd: 0, byProvider: { local: { totalTokens: 400, calls: 1 } } },
    });

    const perf = localTierPerformance('ENGINEERING_FEATURE');
    expect(perf?.runs).toBe(2);
    expect(perf?.avgTokens).toBeCloseTo(200);
  });

  it('evaluates chat archetype from recorded chat outcomes', async () => {
    const { recordChatOutcome, resetChatMetrics } = await import('../src/core/channels/chat_metrics.js');
    resetChatMetrics();
    expect(localTierPerformance('chat')).toBeUndefined();

    recordChatOutcome({ escalated: false, success: true, durationMs: 400, tokens: 50 });
    recordChatOutcome({ escalated: false, success: true, durationMs: 600, tokens: 70 });
    recordChatOutcome({ escalated: true, success: true, durationMs: 1200, tokens: 200 }); // escalated, so not stayed-local

    const perf = localTierPerformance('chat');
    expect(perf).toBeDefined();
    expect(perf?.runs).toBe(2);
    expect(perf?.successRate).toBe(1);
    expect(perf?.avgDurationMs).toBe(500);
    expect(perf?.avgTokens).toBe(60);
  });
});
