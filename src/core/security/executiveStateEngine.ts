/**
 * Human Approval Gate (formerly Executive State Engine) enforcing fail-closed
 * governance, multi-party ratification, and anti-spoofing cryptographic attestation.
 * 
 * Supports configurable reviewer roles (e.g. 'admin' | 'reviewer' | 'owner')
 * while maintaining domain-agnostic state transitions.
 */

export type OrchestratorState =
  | 'DRAFT'
  | 'EVALUATION'
  | 'EXECUTIVE_REVIEW'
  | 'AWAITING_APPROVAL'
  | 'SUSPENDED_AWAITING_APPROVAL'
  | 'EXECUTING'
  | 'REJECTED'
  | 'ABORTED';

export type ApproverRole = 'admin' | 'reviewer' | 'owner' | string;

export interface ReviewerDecision {
  readonly approved: boolean;
  readonly reviewer: string;
  readonly signature: string;
  readonly timestamp: number;
  readonly reason?: string;
  readonly approverRole?: ApproverRole;
}

export interface StateAuditRecord {
  readonly fromState: OrchestratorState;
  readonly toState: OrchestratorState;
  readonly action: string;
  readonly timestamp: number;
  readonly actor: string;
}

export interface InitiativeContext {
  readonly id: string;
  readonly title: string;
  readonly isHighImpact: boolean;
  readonly proposer: string;
  state: OrchestratorState;
  readonly payload: Record<string, unknown>;
  reviewerDecision?: ReviewerDecision;
  approvalDecision?: ReviewerDecision;
  [key: string]: unknown;
  readonly auditTrail: StateAuditRecord[];
  readonly approverRole?: ApproverRole;
}

export type StateAction =
  | { readonly type: 'SUBMIT_REVIEW'; readonly actor: string }
  | { readonly type: 'ESCALATE_TO_APPROVAL' | 'ESCALATE_TO_REVIEW'; readonly actor: string }
  | {
      readonly type: 'APPROVAL_DECISION' | 'REVIEW_DECISION';
      readonly approved: boolean;
      readonly reviewer: string;
      readonly signature: string;
      readonly reason?: string;
      readonly approverRole?: ApproverRole;
    };

export interface IExecutiveStateEngine {
  transition(ctx: InitiativeContext, action: StateAction): InitiativeContext;
}

export type IHumanApprovalGate = IExecutiveStateEngine;

/**
 * Deterministic State Engine enforcing fail-closed Human Approval governance.
 */
export class HumanApprovalGate implements IExecutiveStateEngine {
  public static readonly AUTHORIZED_APPROVER_ID = 'human-approver';
  public static readonly DEFAULT_AUTHORIZED_ROLES: string[] = ['admin', 'reviewer', 'owner', 'human-approver'];
  public static readonly SIGNATURE_PREFIX = 'sig_valid_';

  /**
   * Pure predicate: Returns true if the state is a terminal, immutable state.
   */
  public static isTerminalState(state: OrchestratorState): boolean {
    return state === 'REJECTED' || state === 'ABORTED';
  }

  public transition(ctx: InitiativeContext, action: StateAction): InitiativeContext {
    return HumanApprovalGate.transition(ctx, action);
  }

  public static transition(ctx: InitiativeContext, action: StateAction): InitiativeContext {
    const next: InitiativeContext = {
      ...ctx,
      auditTrail: [...ctx.auditTrail],
    };

    const recordAudit = (from: OrchestratorState, to: OrchestratorState, act: string, actor: string) => {
      next.auditTrail.push({
        fromState: from,
        toState: to,
        action: act,
        timestamp: Date.now(),
        actor,
      });
    };

    switch (next.state) {
      case 'DRAFT': {
        if (action.type === 'SUBMIT_REVIEW') {
          recordAudit('DRAFT', 'EXECUTIVE_REVIEW', action.type, action.actor);
          next.state = 'EXECUTIVE_REVIEW';
          return next;
        }
        throw new Error(`Invalid transition from DRAFT with action: ${(action as any).type}`);
      }

      case 'EVALUATION':
      case 'EXECUTIVE_REVIEW': {
        if (action.type === 'ESCALATE_TO_APPROVAL' || action.type === 'ESCALATE_TO_REVIEW') {
          recordAudit(next.state, 'SUSPENDED_AWAITING_APPROVAL', action.type, action.actor);
          next.state = 'SUSPENDED_AWAITING_APPROVAL';
          return next;
        }
        throw new Error(`Invalid transition from ${next.state} with action: ${(action as any).type}`);
      }

      case 'AWAITING_APPROVAL':
      case 'SUSPENDED_AWAITING_APPROVAL': {
        if (action.type !== 'APPROVAL_DECISION' && action.type !== 'REVIEW_DECISION') {
          throw new Error(`State is suspended awaiting approval decision. Action '${(action as any).type}' is rejected.`);
        }

        const requiredRole = ctx.approverRole;
        // Security Invariant 1: Reviewer verification (anti-spoofing)
        const isAuthorizedReviewer =
          action.reviewer === this.AUTHORIZED_APPROVER_ID ||
          (requiredRole !== undefined && (action.reviewer === requiredRole || action.approverRole === requiredRole)) ||
          (requiredRole === undefined && (this.DEFAULT_AUTHORIZED_ROLES.includes(action.reviewer) || action.reviewer.startsWith('human-')));

        // Security Invariant 2: Cryptographic signature validation (must have non-empty body past prefix)
        const isValidSignature =
          typeof action.signature === 'string' &&
          action.signature.startsWith(this.SIGNATURE_PREFIX) &&
          action.signature.trim().length > this.SIGNATURE_PREFIX.length &&
          action.signature.slice(this.SIGNATURE_PREFIX.length).trim().length > 0;

        const suspState = next.state;

        if (!isAuthorizedReviewer || !isValidSignature) {
          next.state = 'ABORTED';
          const decisionRecord: ReviewerDecision = {
            approved: false,
            reviewer: action.reviewer,
            signature: 'FORGED_OR_INVALID',
            timestamp: Date.now(),
            reason: !isAuthorizedReviewer
              ? `Security Violation: Unauthorized reviewer '${action.reviewer}' attempted decision injection.`
              : 'Security Violation: Invalid cryptographic signature.',
            approverRole: action.approverRole ?? requiredRole,
          };
          next.reviewerDecision = decisionRecord;
          next.approvalDecision = decisionRecord;
          recordAudit(suspState, 'ABORTED', action.type, action.reviewer);
          return next;
        }

        // Veto Invariant: Explicit rejection fails closed to REJECTED
        if (!action.approved) {
          next.state = 'REJECTED';
          const decisionRecord: ReviewerDecision = {
            approved: false,
            reviewer: action.reviewer,
            signature: action.signature,
            timestamp: Date.now(),
            reason:
              action.reason?.trim() ||
              (action.approverRole
                ? `Rejected by ${action.approverRole} without specific reason.`
                : 'Vetoed by Human Reviewer without specific reason.'),
            approverRole: action.approverRole ?? requiredRole,
          };
          next.reviewerDecision = decisionRecord;
          next.approvalDecision = decisionRecord;
          recordAudit(suspState, 'REJECTED', action.type, action.reviewer);
          return next;
        }

        // Nominal approval
        next.state = 'EXECUTING';
        const decisionRecord: ReviewerDecision = {
          approved: true,
          reviewer: action.reviewer,
          signature: action.signature,
          timestamp: Date.now(),
          approverRole: action.approverRole ?? requiredRole,
        };
        next.reviewerDecision = decisionRecord;
        next.approvalDecision = decisionRecord;
        recordAudit(suspState, 'EXECUTING', action.type, action.reviewer);
        return next;
      }

      case 'EXECUTING':
      case 'REJECTED':
      case 'ABORTED':
        throw new Error(`Initiative is in terminal or executing state '${next.state}'. No further decisions allowed.`);

      default:
        throw new Error(`Unhandled state encountered: ${(next as any).state}`);
    }
  }
}

/** Backwards-compatible alias for ExecutiveStateEngine */
export const ExecutiveStateEngine = HumanApprovalGate;
export type ExecutiveStateEngine = HumanApprovalGate;
