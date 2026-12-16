import { describe, it, expect } from 'vitest';
import { telemetryPipeline } from '../src/core/index.js';
import { serafort, humanCoCeoApprovalGate, ExecutiveBrief, DevlopementInitiative } from './support/apps.js';

const { executeInitiative } = serafort;
import type { NodeContext } from '@google/adk';

describe('Serafort Human Approval Gate & Veto Engine', () => {
  function createMockContext(stateMapInit: Record<string, any> = {}): NodeContext {
    const stateMap = new Map<string, any>(Object.entries(stateMapInit));
    const ctx = {
      runId: `gate-test-${Date.now()}`,
      state: {
        get: (key: string) => stateMap.get(key),
        set: async (key: string, val: any) => {
          stateMap.set(key, val);
        },
      },
      runNode: async (nodeOrAgent: any, payload: any) => {
        if (nodeOrAgent.handler) {
          const out = await nodeOrAgent.handler(createMockContext(Object.fromEntries(stateMap)), payload);
          return { output: out };
        }
        return { output: `[Ran ${nodeOrAgent.name}]` };
      },
    } as unknown as NodeContext;
    return ctx;
  }

  const sampleBrief: ExecutiveBrief = {
    initiativeId: 'init-gate-001',
    title: 'Migrate Core Authentication Engine',
    summary: 'C-Suite proposes replacing session middleware with zero-trust passkeys.',
    impact: 'critical',
    requestedBy: 'CISO',
    proposedActions: ['Mutate auth middleware', 'Deploy WebAuthn level 3'],
    risks: ['Potential tenant session disruption'],
    rollbackPlan: 'Instant rollback of session middleware',
  };

  it('verifies that humanCoCeoApprovalGate specifies rerunOnResume: true', () => {
    expect((humanCoCeoApprovalGate as any).name).toBe('humanCoCeoApprovalGate');
    // ADK node options property verification
    expect((humanCoCeoApprovalGate as any).rerunOnResume ?? (humanCoCeoApprovalGate as any).config?.rerunOnResume).toBe(true);
  });

  it('fails closed when executive brief is missing', async () => {
    const ctx = createMockContext({
      'temp:initiative_id': 'init-gate-001',
      // 'user:co_ceo_brief:init-gate-001' is NOT set!
    });

    await expect(
      (humanCoCeoApprovalGate as any).handler(ctx)
    ).rejects.toThrow(/missing executive brief.*fail closed/i);
  });

  it('suspends execution when human reviewer decision is pending', async () => {
    const ctx = createMockContext({
      'temp:initiative_id': 'init-gate-001',
      'user:co_ceo_brief:init-gate-001': sampleBrief,
      // No 'user:co_ceo_approval:init-gate-001' set
    });

    const result = await (humanCoCeoApprovalGate as any).handler(ctx);

    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(result.status);
    expect(result.brief).toEqual(sampleBrief);
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(ctx.state.get('user:co_ceo_status:init-gate-001'));
  });

  it('approves execution cleanly when human reviewer signs off with APPROVED', async () => {
    const ctx = createMockContext({
      'temp:initiative_id': 'init-gate-001',
      'user:co_ceo_brief:init-gate-001': sampleBrief,
      'user:co_ceo_approval:init-gate-001': 'APPROVED',
    });

    const result = await (humanCoCeoApprovalGate as any).handler(ctx);

    expect(result.status).toBe('APPROVED');
    expect(ctx.state.get('user:co_ceo_status:init-gate-001')).toBe('APPROVED');
  });

  it('aborts execution when human reviewer rejects with REJECTED', async () => {
    const ctx = createMockContext({
      'temp:initiative_id': 'init-gate-001',
      'user:co_ceo_brief:init-gate-001': sampleBrief,
      'user:co_ceo_approval:init-gate-001': 'REJECTED',
    });

    const result = await (humanCoCeoApprovalGate as any).handler(ctx);

    expect(result.status).toBe('REJECTED');
    expect(ctx.state.get('user:co_ceo_status:init-gate-001')).toBe('REJECTED');
  });

  it('fails closed when invalid approver decision is provided', async () => {
    const ctx = createMockContext({
      'temp:initiative_id': 'init-gate-001',
      'user:co_ceo_brief:init-gate-001': sampleBrief,
      'user:co_ceo_approval:init-gate-001': 'MAYBE_LATER_UNKNOWN',
    });

    await expect(
      (humanCoCeoApprovalGate as any).handler(ctx)
    ).rejects.toThrow(/invalid co-ceo decision.*fail closed/i);
  });

  it('prevents high-impact mutations when approval is missing in full orchestrator run', async () => {
    const initiative: DevlopementInitiative = {
      initiativeId: 'init-veto-test-99',
      title: 'Drop Unused Tenant Schemas',
      description: 'Dangerous DDL operation on production database',
      requestedBy: 'DBA',
      isHighImpact: true,
      fileMutations: [
        { filePath: 'src/database/drop.ts', content: 'DROP DATABASE;' },
      ],
    };

    const ctx = createMockContext();
    const result = await executeInitiative(ctx, initiative);

    // Assert that high impact action is halted in SUSPENDED state
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(result.status);
    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(result.state);
    expect(result.mutatedFiles.length).toBe(0); // Zero side-effects
  });

  it('ensures zero mutations and zero file leakages when an initiative is rejected in orchestrator flow', async () => {
    const highImpactInitiative: DevlopementInitiative = {
      initiativeId: 'init-high-risk-veto-test',
      title: 'Drop Deprecated Legacy Tables',
      description: 'Production schema mutation',
      requestedBy: 'OpsLead',
      isHighImpact: true,
      fileMutations: [
        { filePath: 'src/database/destructive.ts', content: 'DROP TABLE enterprise_users;' },
      ],
    };

    const ctx = createMockContext({
      'user:co_ceo_approval:init-high-risk-veto-test': 'REJECTED',
      'user:co_ceo_rejection_reason:init-high-risk-veto-test': 'Rejected: High database risk without rollback verification',
    });

    const executionResult = await executeInitiative(ctx, highImpactInitiative);

    // Assert complete fail-closed state
    expect(executionResult.status).toBe('REJECTED');
    expect(executionResult.state).toBe('REJECTED');
    expect(executionResult.mutatedFiles).toHaveLength(0);
    expect(executionResult.summary).toContain('Rejected: High database risk');
  });

  it('progresses across state machine stages upon valid approval (DRAFT -> EXECUTIVE_REVIEW -> EXECUTING)', async () => {
    const highImpactInitiative: DevlopementInitiative = {
      initiativeId: 'init-approved-flow-test',
      title: 'Add Audit Log Table',
      description: 'Standard schema enhancement',
      requestedBy: 'CISO',
      isHighImpact: true,
      fileMutations: [
        { filePath: 'src/audit/table.ts', content: 'export const AUDIT_TABLE = "audit_records";' },
      ],
    };

    const ctx = createMockContext({
      'user:co_ceo_approval:init-approved-flow-test': 'APPROVED',
    });

    const executionResult = await executeInitiative(ctx, highImpactInitiative);

    expect(executionResult.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(executionResult.state).toBe('COMPLETED');
    expect(executionResult.mutatedFiles).toContain('src/audit/table.ts');
  });
});
