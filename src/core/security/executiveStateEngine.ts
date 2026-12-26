/**
 * Human Approval Gate (formerly Executive State Engine) enforcing fail-closed
 * governance, multi-party ratification, and anti-spoofing cryptographic attestation.
 *
 * Supports configurable reviewer roles (e.g. 'admin' | 'reviewer' | 'owner')
 * while maintaining domain-agnostic state transitions.
 *
 * Approval/review decisions must carry a HMAC-SHA256 signature computed over the
 * decision payload (`id`, `type`, `approved`, `reviewer`, `approverRole`) using the
 * `PIPELINE_APPROVAL_SIGNING_SECRET`. The old `sig_valid_` prefix check is intentionally
 * removed: a signature that does not verify fails closed to ABORTED.
 */

import * as crypto from 'crypto';
import { isProductionMode } from './provenance.js';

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

let cachedDevApprovalSecret: string | undefined;

/**
 * Secret used to sign and verify approval decisions. Random per process in development (cached once per process);
 * in production a missing secret is a hard failure, because another worker could never verify what this one signed.
 */
export function approvalSigningSecretFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PIPELINE_APPROVAL_SIGNING_SECRET?.trim();
  if (configured) {
    if (isProductionMode(env) && configured.length < 16) {
      throw new Error('PIPELINE_APPROVAL_SIGNING_SECRET must be at least 16 characters in production mode.');
    }
    return configured;
  }
  if (isProductionMode(env)) {
    throw new Error(
      'PIPELINE_APPROVAL_SIGNING_SECRET is required in production: a per-process secret cannot verify approval decisions across workers or restarts.'
    );
  }
  return (cachedDevApprovalSecret ??= crypto.randomBytes(32).toString('hex'));
}

export interface DecisionSignatureBinding {
  nonce?: string;
  timestampMs?: number;
  payloadHash?: string;
}

/** What a caller signs to authorize an approval or review decision. Callers (UI, CLI, tests) use this to produce a valid signature. */
export function computeDecisionSignature(
  initiativeId: string,
  actionType: 'APPROVAL_DECISION' | 'REVIEW_DECISION',
  approved: boolean,
  reviewer: string,
  secret: string,
  approverRole?: string,
  binding?: DecisionSignatureBinding
): string {
  const payload: Record<string, unknown> = { id: initiativeId, type: actionType, approved, reviewer };
  if (approverRole !== undefined) payload.approverRole = approverRole;
  if (binding?.nonce !== undefined) payload.nonce = binding.nonce;
  if (binding?.timestampMs !== undefined) payload.timestampMs = binding.timestampMs;
  if (binding?.payloadHash !== undefined) payload.payloadHash = binding.payloadHash;
  return crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
}

/** Constant-time verification of a decision signature. */
export function verifyDecisionSignature(
  ctx: InitiativeContext,
  action: Extract<StateAction, { type: 'APPROVAL_DECISION' | 'REVIEW_DECISION' }> & DecisionSignatureBinding,
  secret: string
): boolean {
  if (typeof action.signature !== 'string' || action.signature.length === 0) return false;
  const binding: DecisionSignatureBinding | undefined =
    action.nonce !== undefined || action.timestampMs !== undefined || action.payloadHash !== undefined
      ? { nonce: action.nonce, timestampMs: action.timestampMs, payloadHash: action.payloadHash }
      : undefined;
  const expected = computeDecisionSignature(ctx.id, action.type, action.approved ?? false, action.reviewer, secret, action.approverRole, binding);
  const given = Buffer.from(action.signature, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  return given.length === expectedBuf.length && crypto.timingSafeEqual(given, expectedBuf);
}

/**
 * Deterministic State Engine enforcing fail-closed Human Approval governance.
 */
export class HumanApprovalGate implements IExecutiveStateEngine {
  public static readonly AUTHORIZED_APPROVER_ID = 'human-approver';
  public static readonly DEFAULT_AUTHORIZED_ROLES: string[] = ['admin', 'reviewer', 'owner', 'human-approver'];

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
        const secret = approvalSigningSecretFromEnv();

        // Security Invariant 1: Reviewer verification (anti-spoofing).
        // `human-` prefix names are no longer auto-authorized: only roles in DEFAULT_AUTHORIZED_ROLES,
        // AUTHORIZED_APPROVER_ID, or a matching requiredRole/approverRole may decide.
        const isAuthorizedReviewer =
          action.reviewer === this.AUTHORIZED_APPROVER_ID ||
          (requiredRole !== undefined && (action.reviewer === requiredRole || action.approverRole === requiredRole)) ||
          (requiredRole === undefined && this.DEFAULT_AUTHORIZED_ROLES.includes(action.reviewer));

        // Security Invariant 2: Cryptographic signature verification (HMAC-SHA256 over the decision payload).
        // Replaces the old `sig_valid_` prefix check, which accepted any string past the prefix.
        const isValidSignature = verifyDecisionSignature(next, action, secret);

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
