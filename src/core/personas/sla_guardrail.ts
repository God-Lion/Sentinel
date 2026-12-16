/**
 * SLA Guardrail enforcement plugin for Google ADK runtime.
 * Evaluates execution results against persona SLA thresholds and raises alerts on HARD_GATE violations.
 */

import { BasePlugin } from '@google/adk';
import type { PersonaRegistry } from './registry.js';
import type { PersonaComplianceReport } from './types.js';

export class SlaViolationError extends Error {
  constructor(public readonly report: PersonaComplianceReport) {
    const violationSummary = report.hardGateViolations
      .map(v => `${v.metricName}: observed ${v.observedValue}, target ${v.operator} ${v.targetValue}`)
      .join('; ');
    super(`SLA HARD_GATE Violation for Persona '${report.personaId}': ${violationSummary}`);
    this.name = 'SlaViolationError';
  }
}

export class SlaGuardrailPlugin extends BasePlugin {
  constructor() {
    super('SlaGuardrailPlugin');
  }

  /**
   * Asserts that observed metrics satisfy the persona's SLAs (the persona is looked up in the profile's `personas`).
   * Throws SlaViolationError if any HARD_GATE SLA is violated.
   */
  static verifyCompliance(
    personas: PersonaRegistry,
    personaId: string,
    metrics: Record<string, number>
  ): PersonaComplianceReport {
    const report = personas.evaluate(personaId, metrics);
    if (report.hardGateViolations.length > 0) {
      throw new SlaViolationError(report);
    }
    return report;
  }
}
