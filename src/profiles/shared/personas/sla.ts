/**
 * The rules of persona SLAs, as pure functions over persona objects: whether a metric meets its target, how a target is
 * worded for an agent's instruction, and how a persona's targets are evaluated against observed metrics. Nothing here
 * reads a file or a registry, so the browser bundle uses it too (the personas themselves come from a profile's
 * `personas/*.yaml`, see `registry.ts`).
 */

import type { EnterprisePersona, PersonaComplianceReport, SlaEvaluationResult, SlaTarget } from './types.js';

/**
 * Pure evaluator: checks whether an observed metric satisfies the operator and target value.
 */
export function checkSlaCondition(
  observed: number,
  operator: '<=' | '>=' | '==' | '<' | '>',
  target: number
): boolean {
  switch (operator) {
    case '>=':
      return observed >= target;
    case '<=':
      return observed <= target;
    case '==':
      return observed === target;
    case '>':
      return observed > target;
    case '<':
      return observed < target;
  }
}

/**
 * Pure formatter: builds the compliance or violation message for an SLA target.
 */
export function formatSlaMessage(
  sla: SlaTarget,
  observed: number,
  compliant: boolean
): string {
  return compliant
    ? `PASSED: ${sla.metricName} is ${observed} ${sla.unit} (${sla.operator} ${sla.targetValue})`
    : `VIOLATION [${sla.enforcementLevel}]: ${sla.metricName} observed at ${observed} ${sla.unit}, expected ${sla.operator} ${sla.targetValue}. Action: ${sla.remedialAction}`;
}

/**
 * Pure evaluator: evaluates a single SLA target against an observed value.
 */
export function evaluateSingleSla(
  sla: SlaTarget,
  observed: number
): SlaEvaluationResult {
  const compliant = checkSlaCondition(observed, sla.operator, sla.targetValue);
  return {
    metricKey: sla.metricKey,
    metricName: sla.metricName,
    observedValue: observed,
    targetValue: sla.targetValue,
    operator: sla.operator,
    compliant,
    enforcementLevel: sla.enforcementLevel,
    message: formatSlaMessage(sla, observed, compliant),
  };
}

/**
 * Pure formatter: renders a single SLA target description for agent prompt instructions.
 */
export function formatSlaTargetDirective(sla: SlaTarget): string {
  return `- ${sla.metricName} (${sla.metricKey}): MUST be ${sla.operator} ${sla.targetValue} ${sla.unit} [${sla.enforcementLevel}]. Remedial Action: ${sla.remedialAction}`;
}

/**
 * Pure formatter: renders daily goals as bullet points.
 */
export function formatGoalsDirective(goals: readonly string[]): string {
  return goals.map(g => `- ${g}`).join('\n');
}

/**
 * Pure formatter: renders pain points as bullet points.
 */
export function formatPainPointsDirective(painPoints: readonly string[]): string {
  return painPoints.map(pp => `- Avoid / Mitigate: ${pp}`).join('\n');
}

/**
 * Pure template renderer: formats the system instruction for an enterprise persona.
 * Decoupled from catalog retrieval for determinism and pure unit testability.
 */
export function renderPersonaSystemPrompt(
  persona: EnterprisePersona,
  customInstruction?: string
): string {
  const slaDescriptions = persona.slaTargets.map(formatSlaTargetDirective).join('\n');
  const goalsDescription = formatGoalsDirective(persona.dailyGoals);
  const painPointsDescription = formatPainPointsDirective(persona.painPoints);

  return `
You are acting as the enterprise persona: "${persona.name}" (${persona.title}).
Operational Category: ${persona.category}

ROLE SUMMARY:
${persona.roleSummary}

PRIMARY DAILY GOALS:
${goalsDescription}

PAIN POINTS & RISKS TO PREVENT:
${painPointsDescription}

MANDATORY SLA GUARDRAILS & TARGET METRICS:
${slaDescriptions}

${customInstruction ? `ADDITIONAL DOMAIN DIRECTIVES:\n${customInstruction}` : ''}

Strictly adhere to these operational guardrails. If any observed metric violates a HARD_GATE SLA, immediately alert stakeholders and halt or remediate the operation according to protocol.
`.trim();
}

/**
 * Pure evaluator: evaluates a collection of SLA targets against observed runtime metrics.
 * Decoupled from catalog lookups to enable isolated unit testing and pure transformations.
 */
export function evaluateSlaTargets(
  slaTargets: readonly SlaTarget[],
  observedMetrics: Record<string, number>
): {
  evaluations: SlaEvaluationResult[];
  hardGateViolations: SlaEvaluationResult[];
  allCompliant: boolean;
} {
  const evaluations: SlaEvaluationResult[] = [];
  const hardGateViolations: SlaEvaluationResult[] = [];

  for (const sla of slaTargets) {
    const observed = observedMetrics[sla.metricKey];
    if (observed === undefined) {
      continue;
    }

    const result = evaluateSingleSla(sla, observed);
    evaluations.push(result);
    if (!result.compliant && sla.enforcementLevel === 'HARD_GATE') {
      hardGateViolations.push(result);
    }
  }

  const allCompliant = evaluations.every(e => e.compliant);
  return { evaluations, hardGateViolations, allCompliant };
}


/** Evaluates a persona's SLA targets against observed runtime metrics. */
export function evaluatePersonaTargets(
  persona: EnterprisePersona,
  observedMetrics: Record<string, number>
): PersonaComplianceReport {
  const { evaluations, hardGateViolations, allCompliant } = evaluateSlaTargets(persona.slaTargets, observedMetrics);
  return {
    personaId: persona.id,
    timestamp: new Date().toISOString(),
    allCompliant,
    evaluations,
    hardGateViolations,
  };
}
