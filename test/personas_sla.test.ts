import { describe, it, expect } from 'vitest';
import {
  checkSlaCondition,
  formatSlaMessage,
  evaluateSingleSla,
  formatSlaTargetDirective,
  formatGoalsDirective,
  formatPainPointsDirective,
  SlaGuardrailPlugin,
  SlaViolationError,
} from '../src/core/personas/index.js';
import { serafort } from './support/apps.js';

// The personas are data of the serafort profile (src/profiles/serafort/personas/*.yaml)
const personas = serafort.personas;

describe('Enterprise Persona Catalog and SLA Guardrails Registry', () => {
  it('registers all core enterprise IAM and leadership personas', () => {
    const all = personas.list();
    expect(all.length).toBeGreaterThanOrEqual(10);

    const personaIds = all.map(p => p.id);
    expect(personaIds).toContain('IAM_ADMINISTRATOR');
    expect(personaIds).toContain('IDENTITY_GOVERNANCE_MANAGER');
    expect(personaIds).toContain('CISO');
    expect(personaIds).toContain('COMPLIANCE_AUDITOR');
    expect(personaIds).toContain('PRIVILEGED_USER');
    expect(personaIds).toContain('HR_SPECIALIST');
    expect(personaIds).toContain('MACHINE_SERVICE_IDENTITY');
    expect(personaIds).toContain('CFO');
    expect(personaIds).toContain('CUSTOMER_SUCCESS_MANAGER');
    expect(personaIds).toContain('ENTERPRISE_USER');
  });

  it('filters personas by category', () => {
    const securityPersonas = personas.byCategory('SECURITY_COMPLIANCE');
    expect(securityPersonas.length).toBeGreaterThanOrEqual(4);
    expect(securityPersonas.some(p => p.id === 'CISO')).toBe(true);

    const execPersonas = personas.byCategory('EXECUTIVE_LEADERSHIP');
    expect(execPersonas.some(p => p.id === 'CFO')).toBe(true);
  });

  it('generates ADK agent system instructions infused with persona goals, pain points, and SLA metrics', () => {
    const cisoInstruction = personas.instruction('CISO', 'Prioritize SOC 2 audits.');

    expect(cisoInstruction).toContain('The Enforcer (CISO / Security Director)');
    expect(cisoInstruction).toContain('Overall Identity Risk Index (identity_risk_index): MUST be <= 25 percentage [HARD_GATE]');
    expect(cisoInstruction).toContain('Avoid / Mitigate: Employee non-compliance with multi-factor authentication');
    expect(cisoInstruction).toContain('ADDITIONAL DOMAIN DIRECTIVES:\nPrioritize SOC 2 audits.');

    const iamAdminInstruction = personas.instruction('IAM_ADMINISTRATOR');
    expect(iamAdminInstruction).toContain('System Uptime (system_uptime): MUST be >= 99.9 percentage [HARD_GATE]');
    expect(iamAdminInstruction).toContain('Connector Sync Latency (connector_sync_latency_sec): MUST be <= 60 seconds [WARNING]');
  });

  it('evaluates compliance successfully when runtime metrics meet SLA targets', () => {
    const report = personas.evaluate('IAM_ADMINISTRATOR', {
      system_uptime: 99.95,
      connector_sync_latency_sec: 25,
      patch_compliance_pct: 100,
    });

    expect(report.allCompliant).toBe(true);
    expect(report.hardGateViolations).toHaveLength(0);
    expect(report.evaluations.every(e => e.compliant)).toBe(true);
  });

  it('detects and flags HARD_GATE violations when metrics breach SLA boundaries', () => {
    // Identity Governance Manager requires unresolved_critical_sod_count == 0
    const report = personas.evaluate('IDENTITY_GOVERNANCE_MANAGER', {
      certification_completion_rate: 98,
      unresolved_critical_sod_count: 3, // Violation!
    });

    expect(report.allCompliant).toBe(false);
    expect(report.hardGateViolations).toHaveLength(1);
    expect(report.hardGateViolations[0].metricKey).toBe('unresolved_critical_sod_count');
    expect(report.hardGateViolations[0].message).toContain('VIOLATION [HARD_GATE]');
    expect(report.hardGateViolations[0].message).toContain('Immediately quarantine conflicting administrative roles');
  });

  it('enforces SlaGuardrailPlugin and throws SlaViolationError on hard gate breach', () => {
    // Machine Identity SLA: 100% secret rotation, 0 hardcoded credentials
    expect(() => {
      SlaGuardrailPlugin.verifyCompliance(personas, 'MACHINE_SERVICE_IDENTITY', {
        secret_rotation_compliance_pct: 82, // Hard gate breach (target is 100)
        hardcoded_credential_violations: 0,
      });
    }).toThrow(SlaViolationError);

    // Passing scenario
    const passedReport = averageReport();
    expect(passedReport.allCompliant).toBe(true);
  });

  function averageReport() {
    return SlaGuardrailPlugin.verifyCompliance(personas, 'MACHINE_SERVICE_IDENTITY', {
      secret_rotation_compliance_pct: 100,
      hardcoded_credential_violations: 0,
    });
  }

  describe('Extracted Pure Evaluation and Formatting Functions', () => {
    it('correctly evaluates all comparison operators with checkSlaCondition', () => {
      expect(checkSlaCondition(100, '>=', 99.9)).toBe(true);
      expect(checkSlaCondition(99, '>=', 99.9)).toBe(false);
      expect(checkSlaCondition(50, '<=', 60)).toBe(true);
      expect(checkSlaCondition(70, '<=', 60)).toBe(false);
      expect(checkSlaCondition(0, '==', 0)).toBe(true);
      expect(checkSlaCondition(1, '==', 0)).toBe(false);
      expect(checkSlaCondition(10, '>', 5)).toBe(true);
      expect(checkSlaCondition(5, '>', 5)).toBe(false);
      expect(checkSlaCondition(4, '<', 5)).toBe(true);
      expect(checkSlaCondition(5, '<', 5)).toBe(false);
    });

    it('formats SLA messages and directives cleanly', () => {
      const target = {
        metricKey: 'latency',
        metricName: 'API Latency',
        targetValue: 50,
        operator: '<=' as const,
        unit: 'seconds' as const,
        enforcementLevel: 'HARD_GATE' as const,
        remedialAction: 'Scale up cluster',
      };

      const passMsg = formatSlaMessage(target, 45, true);
      expect(passMsg).toBe('PASSED: API Latency is 45 seconds (<= 50)');

      const failMsg = formatSlaMessage(target, 75, false);
      expect(failMsg).toBe('VIOLATION [HARD_GATE]: API Latency observed at 75 seconds, expected <= 50. Action: Scale up cluster');

      const directive = formatSlaTargetDirective(target);
      expect(directive).toBe('- API Latency (latency): MUST be <= 50 seconds [HARD_GATE]. Remedial Action: Scale up cluster');

      const singleEval = evaluateSingleSla(target, 45);
      expect(singleEval.compliant).toBe(true);
      expect(singleEval.observedValue).toBe(45);

      const goals = formatGoalsDirective(['Goal A', 'Goal B']);
      expect(goals).toBe('- Goal A\n- Goal B');

      const painPoints = formatPainPointsDirective(['Bug 1']);
      expect(painPoints).toBe('- Avoid / Mitigate: Bug 1');
    });
  });
});
