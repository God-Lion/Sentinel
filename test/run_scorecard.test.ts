import { describe, it, expect } from 'vitest';
import { computeRunScorecard, formatRunScorecardLog } from '../src/core/telemetry/scorecard.js';
import { RunTraceCollector, type RunTrace } from '../src/core/telemetry/trace_store.js';

describe('Wave 4: 3-metric run scorecard & archetype telemetry', () => {
  it('returns null percentages and empty byArchetype on empty inputs without NaN', () => {
    const sc = computeRunScorecard([], [], 20);
    expect(sc.qualityGate.passRatePct).toBeNull();
    expect(sc.qualityGate.firstPassRatePct).toBeNull();
    expect(sc.toolEfficiency.wastedRatioPct).toBeNull();
    expect(sc.promptEfficiency.medianAgentMs).toBeNull();
    expect(sc.promptEfficiency.cacheHitPct).toBeNull();
    expect(sc.byArchetype).toEqual([]);
  });

  it('computes 1st-pass gate rate, wasted tool ratio, agent latency/cache, and per-archetype latency/retry telemetry', () => {
    const runs = [
      { status: 'EXECUTED_SUCCESSFULLY', archetype: 'CODE_CHANGE', gatePassed: true, attempts: 1, durationMs: 40_000 },
      { status: 'EXECUTED_SUCCESSFULLY', archetype: 'CODE_CHANGE', gatePassed: true, attempts: 2, durationMs: 120_000 },
      { status: 'FAILED_EXECUTION', archetype: 'CODE_CHANGE', gatePassed: false, attempts: 3, durationMs: 240_000 },
      { status: 'EXECUTED_SUCCESSFULLY', archetype: 'READ_ONLY_INQUIRY', gatePassed: true, attempts: 1, durationMs: 15_000 },
      { status: 'NEEDS_HUMAN_ELEVATION', archetype: 'CODE_CHANGE', gatePassed: false, attempts: 1, durationMs: 5_000 },
      { status: 'BLOCKED_BY_ENVIRONMENT', archetype: 'CODE_CHANGE', gatePassed: false, attempts: 1, durationMs: 2_000 },
    ];
    const trace: RunTrace = {
      traceId: 't1',
      initiativeId: 'init-1',
      profile: 'godlion',
      status: 'EXECUTED_SUCCESSFULLY',
      startMs: 0,
      endMs: 5000,
      durationMs: 5000,
      spans: [
        { spanId: 'a1', name: 'TriageAgent', kind: 'agent', startMs: 0, endMs: 1000, durationMs: 1000, status: 'completed', attributes: { cached: true } },
        { spanId: 'a2', name: 'SoftwareEngineerAgent', kind: 'agent', startMs: 1000, endMs: 4000, durationMs: 3000, status: 'completed' },
        { spanId: 't1', name: 'tool:run_bash', kind: 'tool', startMs: 1000, endMs: 1100, durationMs: 100, status: 'completed', attributes: { agent: 'SoftwareEngineerAgent', tool: 'run_bash', argsHash: '{"cmd":"ls"}' } },
        { spanId: 't2', name: 'tool:run_bash', kind: 'tool', startMs: 1200, endMs: 1300, durationMs: 100, status: 'completed', attributes: { agent: 'SoftwareEngineerAgent', tool: 'run_bash', argsHash: '{"cmd":"ls"}' } },
        { spanId: 't3', name: 'tool:write_workspace_file', kind: 'tool', startMs: 1400, endMs: 1410, durationMs: 10, status: 'failed', attributes: { agent: 'SoftwareEngineerAgent', tool: 'write_workspace_file', ok: false, argsHash: '{"path":"a"}' } },
        { spanId: 't4', name: 'tool:read_workspace_file', kind: 'tool', startMs: 1500, endMs: 1510, durationMs: 10, status: 'completed', attributes: { agent: 'SoftwareEngineerAgent', tool: 'read_workspace_file', ok: true, argsHash: '{"path":"b"}' } },
      ],
    };

    const sc = computeRunScorecard([trace], runs, 20);
    // 4 evaluated runs (2 blocked excluded): 3 passed (75%), 2 first-pass (50%)
    expect(sc.qualityGate.evaluated).toBe(4);
    expect(sc.qualityGate.passRatePct).toBe(75);
    expect(sc.qualityGate.firstPassRatePct).toBe(50);

    // Per-archetype breakdown sorted by run count
    expect(sc.byArchetype).toHaveLength(2);
    expect(sc.byArchetype[0]).toEqual({
      archetype: 'CODE_CHANGE',
      runs: 3,
      passed: 2,
      firstPassPassed: 1,
      passRatePct: 67,
      firstPassRatePct: 33,
      retriedRuns: 2,
      retryRatePct: 67,
      avgAttempts: 2,
      medianDurationMs: 120_000,
      p95DurationMs: 240_000,
    });
    expect(sc.byArchetype[1]).toEqual({
      archetype: 'READ_ONLY_INQUIRY',
      runs: 1,
      passed: 1,
      firstPassPassed: 1,
      passRatePct: 100,
      firstPassRatePct: 100,
      retriedRuns: 0,
      retryRatePct: 0,
      avgAttempts: 1,
      medianDurationMs: 15_000,
      p95DurationMs: 15_000,
    });

    // 4 tool calls: 1 failed + 1 repeat = 2 wasted (50%)
    expect(sc.toolEfficiency.wastedRatioPct).toBe(50);

    const logLine = formatRunScorecardLog(trace, { gatePassed: true, archetype: 'CODE_CHANGE', attempts: 2, durationMs: 42_500 });
    expect(logLine).toContain('[Scorecard] gate=PASS archetype=CODE_CHANGE attempts=2 dur=42500ms');
    expect(logLine).toContain('1/4 fail, 1 repeats (50%)');
    expect(logLine).toContain('cache_hits=1/2');
  });

  it('reconciles PromptCache cache_read hits onto agent spans in RunScorecard', () => {
    const collector = new RunTraceCollector(() => 1000);
    collector.startTrace('init-pc-1', 'godlion', 'Prompt cache test');
    collector.recordServerEvent('init-pc-1', { type: 'node', name: 'SoftwareEngineerAgent', kind: 'agent', status: 'started' });
    collector.recordPromptCacheRead('init-pc-1', 2048);
    collector.recordServerEvent('init-pc-1', { type: 'node', name: 'SoftwareEngineerAgent', kind: 'agent', status: 'completed' });
    collector.finishTrace('init-pc-1', 'completed');

    const trace = collector.getTrace('init-pc-1')!;
    const sc = computeRunScorecard([trace], [{ status: 'EXECUTED_SUCCESSFULLY', gatePassed: true, attempts: 1 }]);
    expect(sc.promptEfficiency.cachedNodes).toBe(1);
    expect(sc.promptEfficiency.totalNodes).toBe(1);
    expect(sc.promptEfficiency.cacheHitPct).toBe(100);
  });
});
