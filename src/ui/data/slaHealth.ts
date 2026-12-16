import type {
  EnterprisePersona,
  PersonaComplianceReport,
  SlaEnforcementLevel,
  SlaEvaluationResult,
  SlaTarget,
} from '../../profiles/shared/personas/types.js';

export type SlaFilter = 'all' | 'breached' | 'healthy';

const UNIT_SUFFIX: Record<SlaTarget['unit'], string> = {
  percentage: '%',
  seconds: ' s',
  minutes: ' min',
  hours: ' h',
  days: ' d',
  count: '',
  ratio: '',
};

const OPERATOR_SYMBOL: Record<SlaTarget['operator'], string> = { '<=': '≤', '>=': '≥', '<': '<', '>': '>', '==': '=' };

/** What a gate does when its SLA is breached. Only a hard gate stops a run; see SlaGuardrailPlugin. */
export const GATE_EFFECT: Record<SlaEnforcementLevel, { label: string; effect: string }> = {
  HARD_GATE: { label: 'Hard gate', effect: 'Stops the run when breached' },
  WARNING: { label: 'Warning', effect: 'Reports the breach and lets the run continue' },
  MONITORING: { label: 'Monitoring', effect: 'Tracked only, nothing is raised' },
};

export const formatSlaValue = (value: number, unit: SlaTarget['unit']): string => `${+value.toFixed(2)}${UNIT_SUFFIX[unit]}`;

export const formatSlaTarget = (sla: Pick<SlaTarget, 'operator' | 'targetValue' | 'unit'>): string =>
  `${OPERATOR_SYMBOL[sla.operator]} ${formatSlaValue(sla.targetValue, sla.unit)}`;

const higherIsBetter = (operator: SlaTarget['operator']) => operator === '>=' || operator === '>';

export const meetsSla = (operator: SlaTarget['operator'], observed: number, target: number): boolean => {
  switch (operator) {
    case '<=': return observed <= target;
    case '>=': return observed >= target;
    case '<': return observed < target;
    case '>': return observed > target;
    default: return observed === target;
  }
};

export interface SlaReading {
  compliant: boolean;
  /** Positive: room to spare. Negative: how far past the target. */
  headroom: number;
  /** Short words for the gap, such as "0.5% headroom" or "4.2% under target". */
  delta: string;
  /** Meter fill and target tick, both 0-100 of the meter's width. */
  fill: number;
  marker: number;
}

const clampPct = (value: number) => Math.min(100, Math.max(0, value));

/** Where one observed value stands against its SLA target, ready to draw as a meter. */
export function readSla(sla: SlaTarget, observed: number): SlaReading {
  const { operator, targetValue: target, unit } = sla;
  const compliant = meetsSla(operator, observed, target);
  const headroom = operator === '==' ? -Math.abs(observed - target) : higherIsBetter(operator) ? observed - target : target - observed;
  const gap = formatSlaValue(Math.abs(headroom), unit);

  let delta: string;
  if (compliant) delta = headroom > 0 ? `${gap} headroom` : 'At the limit';
  else if (operator === '==') delta = `${gap} off target`;
  else delta = higherIsBetter(operator) ? `${gap} under target` : `${gap} over limit`;

  // A percentage that must stay high reads against 0-100; everything else gets a little room past the larger of the two
  const scale = unit === 'percentage' && higherIsBetter(operator) ? 100 : Math.max(target, observed) * 1.25 || 1;
  return { compliant, headroom, delta, fill: clampPct((observed / scale) * 100), marker: clampPct((target / scale) * 100) };
}

export interface PersonaHealth {
  persona: EnterprisePersona;
  breached: boolean;
  /** Every failing SLA of the persona, not only its primary one */
  failing: SlaEvaluationResult[];
  hardGate: boolean;
}

/** A persona with no report yet counts as healthy, the same as before its SLAs are evaluated. */
export function personaHealth(persona: EnterprisePersona, report?: PersonaComplianceReport): PersonaHealth {
  const failing = report?.evaluations.filter((e) => !e.compliant) ?? [];
  return { persona, breached: failing.length > 0, failing, hardGate: failing.some((e) => e.enforcementLevel === 'HARD_GATE') };
}

export interface GovernanceSummary {
  total: number;
  breached: PersonaHealth[];
  /** Persona SLAs that are hard gates and are failing, summed over all personas */
  hardGateBreaches: number;
  /** Every SLA target in the catalog, counted by what it does on a breach */
  gatesByLevel: Record<SlaEnforcementLevel, number>;
}

export function summarizeGovernance(personas: readonly EnterprisePersona[], reports: Record<string, PersonaComplianceReport>): GovernanceSummary {
  const health = personas.map((p) => personaHealth(p, reports[p.id]));
  const gatesByLevel: Record<SlaEnforcementLevel, number> = { HARD_GATE: 0, WARNING: 0, MONITORING: 0 };
  for (const p of personas) for (const sla of p.slaTargets) gatesByLevel[sla.enforcementLevel] += 1;
  return {
    total: personas.length,
    breached: health.filter((h) => h.breached),
    hardGateBreaches: health.reduce((sum, h) => sum + h.failing.filter((e) => e.enforcementLevel === 'HARD_GATE').length, 0),
    gatesByLevel,
  };
}

export const filterHealth = (health: readonly PersonaHealth[], filter: SlaFilter): PersonaHealth[] =>
  filter === 'all' ? [...health] : health.filter((h) => (filter === 'breached') === h.breached);
