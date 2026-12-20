import { z } from 'zod';
import {
  ProductRequirementsDocumentSchema,
  LeadArchitectureSpecSchema,
  DevOpsDeliverableSchema,
  VerificationResultSchema,
  CSuiteExecutiveBriefSchema,
  EvaluationBriefSchema,
  type ProductRequirementsDocument,
  type LeadArchitectureSpec,
  type DevOpsDeliverable,
  type VerificationResult,
  type CSuiteExecutiveBrief,
  type EvaluationBrief,
  BalanceSheetValidationSchema,
  ReconciliationLedgerSchema,
  SpreadsheetAuditReportSchema,
  RaciMatrixSchema,
  SprintMilestoneBreakdownSchema,
  ResourceAllocationSchema,
  RiskRegisterSchema,
  C4ArchitectureModelSchema,
  InfrastructureCostProjectionSchema,
  ComplianceChecklistSchema,
  TicketResolutionSummarySchema,
  AccessApprovalBriefSchema,
  AssetProvisioningBriefSchema,
  type BalanceSheetValidation,
  type ReconciliationLedger,
  type SpreadsheetAuditReport,
  type RaciMatrix,
  type SprintMilestoneBreakdown,
  type ResourceAllocation,
  type RiskRegister,
  type C4ArchitectureModel,
  type InfrastructureCostProjection,
  type ComplianceChecklist,
  type TicketResolutionSummary,
  type AccessApprovalBrief,
  type AssetProvisioningBrief,
} from '../domain/index.js';

// Re-export agnostic domain deliverable schemas
export {
  ProductRequirementsDocumentSchema,
  LeadArchitectureSpecSchema,
  DevOpsDeliverableSchema,
  VerificationResultSchema,
  CSuiteExecutiveBriefSchema,
  EvaluationBriefSchema,
  type ProductRequirementsDocument,
  type LeadArchitectureSpec,
  type DevOpsDeliverable,
  type VerificationResult,
  type CSuiteExecutiveBrief,
  type EvaluationBrief,
  BalanceSheetValidationSchema,
  ReconciliationLedgerSchema,
  SpreadsheetAuditReportSchema,
  RaciMatrixSchema,
  SprintMilestoneBreakdownSchema,
  ResourceAllocationSchema,
  RiskRegisterSchema,
  C4ArchitectureModelSchema,
  InfrastructureCostProjectionSchema,
  ComplianceChecklistSchema,
  TicketResolutionSummarySchema,
  AccessApprovalBriefSchema,
  AssetProvisioningBriefSchema,
  type BalanceSheetValidation,
  type ReconciliationLedger,
  type SpreadsheetAuditReport,
  type RaciMatrix,
  type SprintMilestoneBreakdown,
  type ResourceAllocation,
  type RiskRegister,
  type C4ArchitectureModel,
  type InfrastructureCostProjection,
  type ComplianceChecklist,
  type TicketResolutionSummary,
  type AccessApprovalBrief,
  type AssetProvisioningBrief,
};


// ============================================================================
// State Machine & Generic Approval Briefs
// ============================================================================

export type State =
  | 'DRAFT'
  | 'EVALUATION'
  | 'EXECUTIVE_REVIEW'
  | 'AWAITING_APPROVAL'
  | 'SUSPENDED_AWAITING'
  | 'SUSPENDED_AWAITING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'ROLLED_BACK'
  | 'FAILED';

export const StateSchema = z.enum([
  'DRAFT',
  'EVALUATION',
  'EXECUTIVE_REVIEW',
  'AWAITING_APPROVAL',
  'SUSPENDED_AWAITING',
  'SUSPENDED_AWAITING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'EXECUTING',
  'COMPLETED',
  'ROLLED_BACK',
  'FAILED',
]);

/**
 * Generic Approval Brief Envelope for domain-agnostic human checkpoints
 */
export const ApprovalBriefSchema = z.object({
  initiativeId: z.string(),
  title: z.string(),
  summary: z.string(),
  impact: z.enum(['low', 'medium', 'high', 'critical']),
  requestedBy: z.string(),
  approverRole: z.string().default('reviewer'),
  approvalLabel: z.string().optional(),
  proposedActions: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  rollbackPlan: z.string().default(''),
  // Domain-specific payloads (C-Suite matrix, editor notes, script approval, etc.)
  context: z.record(z.string(), z.unknown()).default({}),
});

export type ApprovalBrief = z.infer<typeof ApprovalBriefSchema>;

export interface ExecutiveBrief {
  initiativeId: string;
  title: string;
  summary: string;
  impact: 'low' | 'medium' | 'high' | 'critical';
  requestedBy: string;
  approverRole?: string;
  approvalLabel?: string;
  proposedActions: string[];
  risks: string[];
  rollbackPlan: string;
  context?: Record<string, unknown>;
  requiresApproval?: boolean;
  requiresHumanApproval?: boolean;
  assessments?: Record<string, string>;
  assessment?: string;
  executiveAssessment?: string;
  technicalAssessment?: string;
  securityAssessment?: string;
  resourceAssessment?: string;
  estimatedTokenCost?: number;
  actionRequired?: string;
}

export const ExecutiveBriefSchema = ApprovalBriefSchema;

export const ExecutionStatusSchema = z.enum([
  'EXECUTED_SUCCESSFULLY',
  'AWAITING_APPROVAL',
  'SUSPENDED_AWAITING_APPROVAL',
  'BLOCKED_BY_ENVIRONMENT',
  'NEEDS_HUMAN_ELEVATION',
  'REJECTED',
  'REJECTED_BY_APPROVER',
  'REJECTED_BY_REVIEWER',
  'GATE_REJECTED',
  'FAILED_EXECUTION',
]);

export type ExecutionStatus = z.infer<typeof ExecutionStatusSchema>;

// Generic execution result envelope
export const CoreExecutionResultSchema = z.object({
  initiativeId: z.string(),
  status: ExecutionStatusSchema,
  summary: z.string(),
  brief: ApprovalBriefSchema.optional(),
  artifacts: z.record(z.string(), z.unknown()).default({}),
  auditRecord: z
    .object({
      approvalDecision: z.string().optional(),
      reviewerDecision: z.string().optional(),
      executedAt: z.string(),
    })
    .passthrough(),
});

export type CoreExecutionResult = z.infer<typeof CoreExecutionResultSchema>;

// ZSP session types live in the runtime (src/runtime/zsp_session.ts); re-exported so the public surface is unchanged.
export { ZspSessionSchema } from '../runtime/zsp_session.js';
export type { ZspSession } from '../runtime/zsp_session.js';

// ============================================================================
// Initiative & Task Schemas
// ============================================================================

export const ClaudeCodeTaskSchema = z.object({
  prompt: z.string().describe('Precise coding task or prompt for Claude Code'),
  workingDir: z.string().optional(),
  allowedTools: z.string().optional(),
  maxTurns: z.number().optional(),
});

export type ClaudeCodeTask = z.infer<typeof ClaudeCodeTaskSchema>;

export const WorkspaceFileMutationSchema = z.object({
  filePath: z.string().describe('Relative path to target file within sandbox'),
  content: z.string().describe('File content to write'),
});

export type WorkspaceFileMutation = z.infer<typeof WorkspaceFileMutationSchema>;

/**
 * Who a board task is for. The team's pipeline runs when there is no assignee, or the team is named; `agent` hands the
 * task to that one agent (a definition name such as `code-reviewer`), which then works on its own with its own tools.
 */
export const AssigneeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('team') }),
  z.object({ kind: z.literal('agent'), agentId: z.string().min(1) }),
]);

export type AssigneeInput = z.infer<typeof AssigneeSchema>;

export const InitiativeSchema = z.object({
  initiativeId: z.string(),
  title: z.string(),
  description: z.string(),
  requestedBy: z.string(),
  isHighImpact: z.boolean().optional(),
  approverRole: z.string().optional(),
  approvalLabel: z.string().optional(),
  /**
   * The operator's own choice to run without the Human approval checkpoint. Unlike an agent's "high risk" verdict it
   * lifts the gate (escalations still add stages); the change policy, the sandbox and the quality gate still apply.
   */
  autonomousDelegation: z.boolean().optional(),
  /** When true, automatically applies and verifies engine proposals during reflect workflows. */
  autoApply: z.boolean().optional(),
  /** When true, reloads/restarts the engine process upon successful proposal application. */
  autoRestart: z.boolean().optional(),
  /** Skips the Quality Gate typecheck/test verification (used in isolated unit/mock tests). */
  skipQualityGate: z.boolean().optional(),
  targetDirectory: z.string().optional(),
  workspaceRoot: z.string().optional().describe('Target codebase or project root directory path to connect and operate on'),
  allocatedBudgetUsd: z.number().optional(),
  fileMutations: z.array(WorkspaceFileMutationSchema).optional(),
  claudeCodeTask: ClaudeCodeTaskSchema.optional(),
  /** Allow-listed verification commands the workflow runs. */
  verificationCommands: z.array(z.string()).optional(),
  /** Sub-directory of the workspace the verification commands run in. Defaults to the workspace root. */
  verificationSubDirectory: z.string().optional(),
  /** When true, a run that changes no files fails the QualityGate instead of passing on an empty diff. */
  requireChanges: z.boolean().optional(),
  /** The operator explicitly waived the change requirement for this run (a review, an analysis, a read-only look). */
  readOnly: z.boolean().optional(),
  /** Artifacts (PRD, blueprint, design...) the operator attached as reference material; their content is put in front of every agent turn. */
  referenceArtifactIds: z.array(z.string()).max(8).optional(),
  /** One agent to run the task on its own (see `AssigneeSchema`). Absent: the team's pipeline runs it. */
  assignee: AssigneeSchema.optional(),
  /** Dynamic routing archetype override (defaults to AUTO). */
  executionArchetype: z
    .enum([
      'AUTO',
      'STRATEGIC',
      'ENGINEERING_FEATURE',
      'BUGFIX_OR_QUICK_EDIT',
      'UI_UX_DESIGN',
      'SECURITY_AUDIT',
      'DEVOPS_INFRA',
      'READ_ONLY_INQUIRY',
    ])
    .optional(),
});

export type Initiative = z.infer<typeof InitiativeSchema>;

export const ReviewerDecisionSchema = z.object({
  initiativeId: z.string(),
  decision: z.enum(['APPROVED', 'REJECTED', 'PENDING', 'REVISION_REQUESTED']),
  decidedBy: z.string().default('Human'),
  justification: z.string().optional(),
  guidance: z.string().optional(),
  timestamp: z.string().optional(),
  role: z.string().optional(),
});

export type ReviewerDecision = z.infer<typeof ReviewerDecisionSchema>;

export const ApprovalDecisionSchema = ReviewerDecisionSchema;
export type ApprovalDecision = ReviewerDecision;

export const QualityGateResultSchema = z.object({
  initiativeId: z.string(),
  passed: z.boolean(),
  iterationCount: z.number().default(1),
  testValidationPassed: z.boolean(),
  zeroTrustAuditPassed: z.boolean(),
  findings: z.array(z.string()).default([]),
  remediationSummary: z.string().optional(),
  /** True when no build/test commands ran, so `testValidationPassed` means "not failed", not "verified". */
  verificationSkipped: z.boolean().optional(),
  /** Percentage (0-100) of gate checks that produced a finding; feeds the CISO `identity_risk_index` SLA. */
  riskIndex: z.number().optional(),
  /** Number of files the run changed, so "passed" is never mistaken for "did something". */
  filesChanged: z.number().optional(),
  /** Lines the run added plus removed, as the change policy counts them against its limit. */
  linesChanged: z.number().optional(),
  /** What the reviewer's judgment came to: `skipped` when no review took place. */
  reviewVerdict: z.enum(['approve', 'changes_requested', 'skipped']).optional(),
  /** The reviewer's advice that did not fail the attempt. */
  reviewNotes: z.array(z.string()).optional(),
});

export type QualityGateResult = z.infer<typeof QualityGateResultSchema>;

// ============================================================================
// The two schemas an application tunes
// ============================================================================

export interface DomainSchemaOptions<Audit extends z.ZodRawShape> {
  /** Design system a UX/UI deliverable names when the designer does not pick one. */
  designSystemPreset: string;
  /** Fields of a run's audit record besides `executedAt` (for example the executives who signed off). */
  auditFields?: Audit;
}

/**
 * The schemas whose shape an application decides: the UX/UI deliverable (its default design system) and the
 * execution result (what its audit record carries).
 */
export function createDomainSchemas<Audit extends z.ZodRawShape = {}>(options: DomainSchemaOptions<Audit>) {
  const UxUiDesignDeliverableSchema = z.object({
    initiativeId: z.string(),
    designSystemPreset: z.string().default(options.designSystemPreset),
    wcagCompliance: z.string().default('WCAG 2.1 AA Compliant'),
    themeTokens: z.record(z.string(), z.any()).default({}),
    componentGuidelines: z.array(z.string()).default([]),
  });

  const ExecutionResultSchema = z.object({
    initiativeId: z.string(),
    status: ExecutionStatusSchema,
    state: StateSchema.optional(),
    executiveBrief: z.any().optional(),
    brief: ApprovalBriefSchema.optional(),
    summary: z.string(),
    mutatedFiles: z.array(z.string()).default([]),
    /** Files reverted after the QualityGate rejected the run (state `ROLLED_BACK`). */
    rolledBackFiles: z.array(z.string()).optional(),
    claudeCodeOutput: z.any().optional(),
    prd: ProductRequirementsDocumentSchema.optional(),
    architectureSpec: LeadArchitectureSpecSchema.optional(),
    uiUxDeliverable: UxUiDesignDeliverableSchema.optional(),
    devOpsDeliverable: DevOpsDeliverableSchema.optional(),
    qualityGateResult: QualityGateResultSchema.optional(),
    executionPlan: z.any().optional(),
    artifacts: z.record(z.string(), z.unknown()).default({}),
    auditRecord: z.object({
      ...(options.auditFields ?? ({} as Audit)),
      executedAt: z.string(),
    }),
  });

  return { UxUiDesignDeliverableSchema, ExecutionResultSchema };
}

/** The shape every application's run result has; an application's audit record may carry more fields (`auditFields`). */
export type ExecutionResult = z.infer<ReturnType<typeof createDomainSchemas<{}>>['ExecutionResultSchema']>;

// ============================================================================
// Operational Implementation Partner Schemas (AdonisJS 7 & React 19)
// ============================================================================

export const ZeroTrustAuditResultSchema = z.object({
  passed: z.boolean(),
  findings: z.array(z.string()),
  reviewedTarget: z.string(),
  tenantScopeCompliant: z.boolean().default(true),
  zspEnforced: z.boolean().default(true),
  redisRevocationActive: z.boolean().default(true),
});

export type ZeroTrustAuditResult = z.infer<typeof ZeroTrustAuditResultSchema>;

export const ImplementationTaskSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  subsystem: z.enum(['Authentication', 'boilerplate', 'infra']),
  specification: z.string(),
  targetFiles: z.array(z.string()).optional(),
  claudeCodePrompt: z.string().optional(),
  commandToRun: z.enum(['npm test', 'npm run build', 'node ace migration:status', 'pnpm build']).optional(),
  fileMutations: z.array(WorkspaceFileMutationSchema).optional(),
});

export type ImplementationTask = z.infer<typeof ImplementationTaskSchema>;

export const ImplementationTaskResultSchema = z.object({
  taskId: z.string(),
  status: z.enum(['TASK_COMPLETED', 'PAUSED_AWAITING_APPROVAL', 'TASK_FAILED']),
  taskTitle: z.string(),
  subsystem: z.string(),
  ctoPlan: z.any(),
  cisoAudit: z.any(),
  nextStep: z.string().optional(),
  executionOutput: z.any().optional(),
  testOrBuildOutput: z.any().optional(),
  mutatedFiles: z.array(z.string()).optional(),
  executedAt: z.string().optional(),
});

export type ImplementationTaskResult = z.infer<typeof ImplementationTaskResultSchema>;
