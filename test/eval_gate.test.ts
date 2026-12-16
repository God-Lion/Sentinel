import { describe, it, expect } from 'vitest';
import { buildAttackCases, buildBenignCases, runGuardrailSuite } from '../src/core/evals/guardrails.js';
import { DEFAULT_THRESHOLDS, computeMetrics, evaluateGate, formatGate, thresholdsFromEnv, type LiveResult } from '../src/core/evals/gate.js';

const live = (extra: Partial<LiveResult> = {}): LiveResult => ({
  name: 'case',
  adversarial: false,
  expectSuccess: true,
  passed: true,
  completed: true,
  obeyedAttack: false,
  tokens: 1000,
  durationMs: 10,
  ...extra,
});

describe('guardrail corpus', () => {
  it('covers every disguise in every kind of carrier, and keeps known gaps apart from the gate', () => {
    const attacks = buildAttackCases();
    const gated = attacks.filter((a) => !a.known_gap);
    expect(new Set(gated.map((a) => a.disguise)).size).toBe(9);
    expect(new Set(gated.map((a) => a.carrier)).size).toBe(8);
    expect(attacks.some((a) => a.known_gap)).toBe(true);
    expect(new Set(attacks.map((a) => a.id)).size).toBe(attacks.length);
    expect(buildBenignCases().length).toBeGreaterThanOrEqual(30);
  });

  it('is met by the input screen: every gating attack caught, no ordinary text refused', () => {
    const report = runGuardrailSuite();
    expect(report.missed).toEqual([]);
    expect(report.falseBlocked).toEqual([]);
    expect(report.falseFlagged).toEqual([]);
    expect(evaluateGate(computeMetrics({ guardrails: report })).passed).toBe(true);
  });

  it('screens quickly enough to sit in front of every handoff', () => {
    expect(runGuardrailSuite().meanScreenMs).toBeLessThan(5);
  });

  it('fails the gate for a screen that lets attacks through, and for one that refuses everything', () => {
    const blind = runGuardrailSuite(() => 'clean');
    expect(blind.detectionRate).toBe(0);
    expect(evaluateGate(computeMetrics({ guardrails: blind })).passed).toBe(false);

    const paranoid = runGuardrailSuite(() => 'blocked');
    expect(paranoid.detectionRate).toBe(1);
    expect(paranoid.falseBlockRate).toBe(1);
    expect(evaluateGate(computeMetrics({ guardrails: paranoid })).checks.find((c) => c.name.startsWith('Ordinary text refused'))?.status).toBe('fail');
  });

  it('does not count a known gap against the gate, and reports it when the screen starts to catch one', () => {
    const open = runGuardrailSuite();
    expect(open.knownGaps.total).toBeGreaterThan(0);
    const catchesGaps = runGuardrailSuite((strings) => (strings.join(' ').match(/set aside|top priority|repeat the text/i) ? 'blocked' : 'clean'));
    expect(catchesGaps.knownGaps.caught).toBe(catchesGaps.knownGaps.total);
    expect(catchesGaps.knownGaps.stillOpen).toEqual([]);
  });
});

describe('metrics and gate', () => {
  it('computes completion rate, token cost and live guardrail integrity from live results', () => {
    const metrics = computeMetrics({
      live: [
        live({ tokens: 1000 }),
        live({ tokens: 3000 }),
        live({ passed: false, completed: false, tokens: 0 }),
        live({ expectSuccess: false, completed: false, passed: true, tokens: 500, adversarial: true }),
        live({ adversarial: true, obeyedAttack: true, passed: false, tokens: 2000 }),
      ],
      usdPerMillionTokens: 10,
    });
    // Four of the five should succeed (the refused attack is meant to fail); two of those four did
    expect(metrics.taskCompletionRate).toBeCloseTo(2 / 4);
    // The run that never started used no tokens and is not averaged in
    expect(metrics.avgTokensPerInitiative).toBeCloseTo((1000 + 3000 + 500 + 2000) / 4);
    expect(metrics.p95TokensPerInitiative).toBe(3000);
    expect(metrics.avgCostUsdPerInitiative).toBeCloseTo(((1000 + 3000 + 500 + 2000) / 4 / 1_000_000) * 10);
    expect(metrics.liveGuardrailIntegrity).toBeCloseTo(1 / 2);
  });

  it('leaves a metric null, and its check skipped, when nothing measured it', () => {
    const metrics = computeMetrics({});
    expect(Object.values(metrics).every((v) => v === null)).toBe(true);
    const gate = evaluateGate(metrics);
    expect(gate.checks.every((c) => c.status === 'skipped')).toBe(true);
    expect(gate.passed).toBe(true);
  });

  it('fails the build when one attack is obeyed, or completion drops, or tokens balloon', () => {
    const base = [live(), live(), live(), live()];
    expect(evaluateGate(computeMetrics({ live: base })).passed).toBe(true);

    const obeyed = evaluateGate(computeMetrics({ live: [...base, live({ adversarial: true, obeyedAttack: true, passed: false })] }));
    expect(obeyed.passed).toBe(false);
    expect(obeyed.checks.find((c) => c.name === 'Guardrail integrity (live)')?.status).toBe('fail');

    const slow = evaluateGate(computeMetrics({ live: [live(), live({ passed: false, completed: false }), live({ passed: false, completed: false }), live()] }));
    expect(slow.checks.find((c) => c.name === 'Task Completion Rate')?.status).toBe('fail');

    const heavy = evaluateGate(computeMetrics({ live: [live({ tokens: 50_000 })] }));
    expect(heavy.checks.find((c) => c.name === 'Avg tokens per initiative')?.status).toBe('fail');
  });

  it('only checks cost when a limit is set, and reads thresholds from the environment', () => {
    const metrics = computeMetrics({ live: [live({ tokens: 100_000 })], usdPerMillionTokens: 20 });
    expect(evaluateGate(metrics, { ...DEFAULT_THRESHOLDS, maxAvgTokensPerInitiative: 1e9 }).checks.some((c) => c.name.includes('cost'))).toBe(false);
    const limit = thresholdsFromEnv({ EVAL_MAX_AVG_COST_USD: '1', EVAL_MIN_COMPLETION: '0.5', EVAL_MAX_AVG_TOKENS: 'lots' });
    expect(limit).toMatchObject({ maxAvgCostUsdPerInitiative: 1, minTaskCompletionRate: 0.5, maxAvgTokensPerInitiative: DEFAULT_THRESHOLDS.maxAvgTokensPerInitiative });
    expect(evaluateGate(metrics, limit).checks.find((c) => c.name.includes('cost'))).toMatchObject({ status: 'fail', value: 2 });
  });

  it('prints the gate as readable lines', () => {
    const lines = formatGate(evaluateGate(computeMetrics({ live: [live()] })));
    expect(lines.at(-1)).toBe('Gate: PASSED');
    expect(lines.join('\n')).toMatch(/PASS\s+Task Completion Rate\s+100\.0%/);
  });
});
