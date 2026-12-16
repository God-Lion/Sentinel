import { describe, it, expect, beforeEach } from 'vitest';
import {
  ExecutiveStateEngine,
  InitiativeContext,
  OrchestratorState,
  ReviewerDecision,
  StateAction,
} from '../src/core/security/executiveStateEngine.js';

describe('Human Reviewer Veto Gate - State Machine & Fail-Closed Invariants', () => {
  let baseContext: InitiativeContext;

  beforeEach(() => {
    baseContext = {
      id: 'init-core-migration-001',
      title: 'Database Cluster Migration',
      isHighImpact: true,
      proposer: 'serafort-cto',
      state: 'DRAFT',
      payload: { targetCluster: 'prod-us-east-1', truncateTables: false },
      auditTrail: [],
    };
  });

  it('progresses through nominal flow: DRAFT -> EXECUTIVE_REVIEW -> SUSPENDED -> EXECUTING', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    expect(ctx.state).toBe('EXECUTIVE_REVIEW');

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });
    expect(ctx.state).toBe('SUSPENDED_AWAITING_APPROVAL');

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: true,
      reviewer: 'human-approver',
      signature: 'sig_valid_human_token_prod_9872',
    });

    expect(ctx.state).toBe('EXECUTING');
    expect(ctx.reviewerDecision?.approved).toBe(true);
    expect(ctx.auditTrail).toHaveLength(3);
    expect(ctx.auditTrail[2].toState).toBe('EXECUTING');
  });

  it('fails closed to REJECTED when the Human Reviewer issues an explicit veto', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });
    expect(ctx.state).toBe('SUSPENDED_AWAITING_APPROVAL');

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: false,
      reviewer: 'human-approver',
      signature: 'sig_valid_human_token_prod_9872',
      reason: 'Risk tolerance threshold exceeded: potential schema corruption.',
    });

    expect(ctx.state).toBe('REJECTED');
    expect(ctx.reviewerDecision?.approved).toBe(false);
    expect(ctx.reviewerDecision?.reason).toContain('Risk tolerance threshold exceeded');
    expect(ctx.auditTrail).toHaveLength(3);
    expect(ctx.auditTrail[2].fromState).toBe('SUSPENDED_AWAITING_APPROVAL');
    expect(ctx.auditTrail[2].toState).toBe('REJECTED');
    expect(ctx.auditTrail[2].actor).toBe('human-approver');
  });

  it('fails closed with default reason when Human Reviewer rejects without explicit reason', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: false,
      reviewer: 'human-approver',
      signature: 'sig_valid_human_token_prod_9872',
    });

    expect(ctx.state).toBe('REJECTED');
    expect(ctx.reviewerDecision?.approved).toBe(false);
    expect(ctx.reviewerDecision?.reason).toBe('Vetoed by Human Reviewer without specific reason.');
    expect(ctx.auditTrail[2].toState).toBe('REJECTED');
  });

  it('fails closed with default reason when Human Reviewer rejects with whitespace-only reason', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: false,
      reviewer: 'human-approver',
      signature: 'sig_valid_human_token_prod_9872',
      reason: '    ',
    });

    expect(ctx.state).toBe('REJECTED');
    expect(ctx.reviewerDecision?.approved).toBe(false);
    expect(ctx.reviewerDecision?.reason).toBe('Vetoed by Human Reviewer without specific reason.');
  });

  it('fails closed to ABORTED on unverified reviewer identity (imposter attack)', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });

    // Attacker attempts an injection with approved: true
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: true,
      reviewer: 'compromised-subagent-99',
      signature: 'sig_valid_forged_key',
    });

    expect(ctx.state).toBe('ABORTED');
    expect(ctx.reviewerDecision?.approved).toBe(false);
    expect(ctx.reviewerDecision?.reason).toMatch(/Unauthorized reviewer/i);
    expect(ctx.auditTrail[2].toState).toBe('ABORTED');
  });

  it('fails closed to ABORTED on forged or invalid signature', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: true,
      reviewer: 'human-approver',
      signature: 'sig_forged_invalid_hash_value',
    });

    expect(ctx.state).toBe('ABORTED');
    expect(ctx.reviewerDecision?.approved).toBe(false);
    expect(ctx.reviewerDecision?.reason).toMatch(/Invalid cryptographic signature/i);
  });

  it('fails closed to ABORTED on empty signature or prefix-only signature token', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: true,
      reviewer: 'human-approver',
      signature: 'sig_valid_', // Prefix without body
    });

    expect(ctx.state).toBe('ABORTED');
    expect(ctx.reviewerDecision?.approved).toBe(false);
    expect(ctx.reviewerDecision?.reason).toMatch(/Invalid cryptographic signature/i);
  });

  it('fails closed to ABORTED on whitespace-only body past prefix signature', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });

    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: true,
      reviewer: 'human-approver',
      signature: 'sig_valid_    ',
    });

    expect(ctx.state).toBe('ABORTED');
    expect(ctx.reviewerDecision?.approved).toBe(false);
    expect(ctx.reviewerDecision?.reason).toMatch(/Invalid cryptographic signature/i);
  });

  it('rejects non-decision actions when suspended awaiting approval decision', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });

    expect(() => {
      ExecutiveStateEngine.transition(ctx, {
        type: 'SUBMIT_REVIEW',
        actor: 'serafort-cto',
      });
    }).toThrow(/State is suspended awaiting approval decision/i);
  });

  it('prevents direct transitions from DRAFT to EXECUTING bypassing the Veto Gate', () => {
    expect(() => {
      ExecutiveStateEngine.transition(baseContext, {
        type: 'APPROVAL_DECISION',
        approved: true,
        reviewer: 'human-approver',
        signature: 'sig_valid_token',
      });
    }).toThrow(/Invalid transition from DRAFT/i);
  });

  it('prevents direct transitions from EXECUTIVE_REVIEW to EXECUTING without suspension', () => {
    const inReview = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });

    expect(() => {
      ExecutiveStateEngine.transition(inReview, {
        type: 'APPROVAL_DECISION',
        approved: true,
        reviewer: 'human-approver',
        signature: 'sig_valid_token',
      });
    }).toThrow(/Invalid transition from EXECUTIVE_REVIEW/i);
  });

  it('blocks replay attacks after a final decision has been rendered (fail-closed terminal immutability)', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: false,
      reviewer: 'human-approver',
      signature: 'sig_valid_token',
      reason: 'Rejected by Co-CEO',
    });

    expect(ctx.state).toBe('REJECTED');

    // Attempting a second decision after rejection must throw
    expect(() => {
      ExecutiveStateEngine.transition(ctx, {
        type: 'APPROVAL_DECISION',
        approved: true,
        reviewer: 'human-approver',
        signature: 'sig_valid_token',
      });
    }).toThrow(/terminal or executing state/i);
  });

  it('blocks any subsequent transition attempts from ABORTED state', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: true,
      reviewer: 'unauthorized-user',
      signature: 'sig_valid_token',
    });

    expect(ctx.state).toBe('ABORTED');

    expect(() => {
      ExecutiveStateEngine.transition(ctx, {
        type: 'SUBMIT_REVIEW',
        actor: 'serafort-cto',
      });
    }).toThrow(/terminal or executing state/i);
  });

  it('guarantees context immutability so input context is never modified in-place', () => {
    const initialClone = JSON.parse(JSON.stringify(baseContext));
    const next = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });

    expect(baseContext.state).toBe('DRAFT');
    expect(baseContext.auditTrail).toHaveLength(0);
    expect(baseContext).toEqual(initialClone);
    expect(next.state).toBe('EXECUTIVE_REVIEW');
    expect(next.auditTrail).toHaveLength(1);
  });

  it('preserves payload integrity during rejection without data loss or corruption', () => {
    let ctx = ExecutiveStateEngine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    ctx = ExecutiveStateEngine.transition(ctx, {
      type: 'ESCALATE_TO_APPROVAL',
      actor: 'serafort-ceo',
    });
    const rejectedCtx = ExecutiveStateEngine.transition(ctx, {
      type: 'APPROVAL_DECISION',
      approved: false,
      reviewer: 'human-approver',
      signature: 'sig_valid_human_token_prod_9872',
      reason: 'Rejected due to security policy.',
    });

    expect(rejectedCtx.payload).toEqual(baseContext.payload);
    expect(rejectedCtx.id).toBe(baseContext.id);
    expect(rejectedCtx.title).toBe(baseContext.title);
  });

  it('correctly identifies terminal states via isTerminalState helper', () => {
    expect(ExecutiveStateEngine.isTerminalState('REJECTED')).toBe(true);
    expect(ExecutiveStateEngine.isTerminalState('ABORTED')).toBe(true);
    expect(ExecutiveStateEngine.isTerminalState('DRAFT')).toBe(false);
    expect(ExecutiveStateEngine.isTerminalState('EXECUTIVE_REVIEW')).toBe(false);
    expect(ExecutiveStateEngine.isTerminalState('SUSPENDED_AWAITING_APPROVAL')).toBe(false);
    expect(ExecutiveStateEngine.isTerminalState('EXECUTING')).toBe(false);
  });

  it('supports instance transition call through IExecutiveStateEngine interface', () => {
    const engine = new ExecutiveStateEngine();
    const reviewCtx = engine.transition(baseContext, {
      type: 'SUBMIT_REVIEW',
      actor: 'serafort-cto',
    });
    expect(reviewCtx.state).toBe('EXECUTIVE_REVIEW');
  });
});
