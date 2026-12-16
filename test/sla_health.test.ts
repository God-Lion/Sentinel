import { describe, expect, it } from 'vitest';
import { serafort } from './support/apps.js';
import type { SlaTarget } from '../src/profiles/shared/personas/types.js';
import { filterHealth, formatSlaTarget, formatSlaValue, personaHealth, readSla, summarizeGovernance } from '../src/ui/data/slaHealth.js';

const sla = (over: Partial<SlaTarget>): SlaTarget => ({
  metricKey: 'm',
  metricName: 'Metric',
  targetValue: 100,
  operator: '>=',
  unit: 'percentage',
  enforcementLevel: 'HARD_GATE',
  remedialAction: 'fix it',
  ...over,
});

describe('SLA health helpers', () => {
  it('writes units as symbols, not words', () => {
    expect(formatSlaValue(99.98, 'percentage')).toBe('99.98%');
    expect(formatSlaValue(8.2, 'minutes')).toBe('8.2 min');
    expect(formatSlaValue(3, 'count')).toBe('3');
    expect(formatSlaTarget(sla({ operator: '<=', targetValue: 5 }))).toBe('≤ 5%');
  });

  it('reads a value that must stay high', () => {
    const under = readSla(sla({ targetValue: 100 }), 95.8);
    expect(under).toMatchObject({ compliant: false, delta: '4.2% under target', fill: 95.8, marker: 100 });
    expect(readSla(sla({ targetValue: 95 }), 99).delta).toBe('4% headroom');
    expect(readSla(sla({ targetValue: 95 }), 95).delta).toBe('At the limit');
  });

  it('reads a value that must stay low', () => {
    const over = readSla(sla({ operator: '<=', targetValue: 5 }), 7);
    expect(over).toMatchObject({ compliant: false, delta: '2% over limit' });
    expect(over.headroom).toBe(-2);
    expect(readSla(sla({ operator: '<=', targetValue: 5 }), 2.1)).toMatchObject({ compliant: true, delta: '2.9% headroom' });
  });

  it('keeps the meter inside its track for any value', () => {
    for (const observed of [0, 250, -10]) {
      const r = readSla(sla({ operator: '<=', targetValue: 0, unit: 'count' }), observed);
      expect(r.fill).toBeGreaterThanOrEqual(0);
      expect(r.fill).toBeLessThanOrEqual(100);
      expect(r.marker).toBeGreaterThanOrEqual(0);
      expect(r.marker).toBeLessThanOrEqual(100);
    }
  });

  it('treats a persona with no report as healthy and counts breaches from the evaluations', () => {
    const personas = serafort.personas.list();
    expect(personaHealth(personas[0]).breached).toBe(false);

    const metrics: Record<string, number> = {};
    const passing = (s: SlaTarget) => (s.operator === '==' ? s.targetValue : s.operator.startsWith('>') ? s.targetValue + 1 : s.targetValue - 1);
    for (const p of personas) for (const s of p.slaTargets) metrics[s.metricKey] = passing(s);
    const reports = Object.fromEntries(personas.map((p) => [p.id, serafort.personas.evaluate(p.id, metrics)]));
    expect(summarizeGovernance(personas, reports).breached).toHaveLength(0);

    // Push one persona past a hard gate
    const victim = personas.find((p) => p.slaTargets[0].enforcementLevel === 'HARD_GATE')!;
    const target = victim.slaTargets[0];
    metrics[target.metricKey] = target.operator === '==' || !target.operator.startsWith('>') ? target.targetValue + 1 : target.targetValue - 1;
    reports[victim.id] = serafort.personas.evaluate(victim.id, metrics);

    const summary = summarizeGovernance(personas, reports);
    expect(summary.breached.map((h) => h.persona.id)).toEqual([victim.id]);
    expect(summary.hardGateBreaches).toBeGreaterThanOrEqual(1);
    expect(summary.total).toBe(personas.length);

    const health = personas.map((p) => personaHealth(p, reports[p.id]));
    expect(filterHealth(health, 'breached')).toHaveLength(1);
    expect(filterHealth(health, 'healthy')).toHaveLength(personas.length - 1);
    expect(filterHealth(health, 'all')).toHaveLength(personas.length);
  });
});
