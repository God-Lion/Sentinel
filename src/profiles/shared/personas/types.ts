/**
 * @license
 * Copyright 2026 Enterprise Agent Pipeline Architecture
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A grouping label, upper snake case (`SECURITY_COMPLIANCE`, `EXECUTIVE_LEADERSHIP`). Personas are data of a profile
 * (`<profile>/personas/*.yaml`), so a profile chooses its own categories.
 */
export type PersonaCategory = string;

export type SlaEnforcementLevel = 'HARD_GATE' | 'WARNING' | 'MONITORING';

export interface SlaTarget {
  metricKey: string;
  metricName: string;
  targetValue: number;
  operator: '<=' | '>=' | '==' | '<' | '>';
  unit: 'percentage' | 'seconds' | 'minutes' | 'hours' | 'days' | 'count' | 'ratio';
  enforcementLevel: SlaEnforcementLevel;
  remedialAction: string;
}

export interface EnterprisePersona {
  id: string;
  name: string;
  title: string;
  category: PersonaCategory;
  roleSummary: string;
  dailyGoals: string[];
  painPoints: string[];
  coreCapabilities: string[];
  primarySystems: string[];
  slaTargets: SlaTarget[];
}

export interface SlaEvaluationResult {
  metricKey: string;
  metricName: string;
  observedValue: number;
  targetValue: number;
  operator: string;
  compliant: boolean;
  enforcementLevel: SlaEnforcementLevel;
  message: string;
}

export interface PersonaComplianceReport {
  personaId: string;
  timestamp: string;
  allCompliant: boolean;
  evaluations: SlaEvaluationResult[];
  hardGateViolations: SlaEvaluationResult[];
}
