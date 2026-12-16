import { z } from 'zod';

/**
 * Domain-agnostic engineering specifications and deliverable schemas.
 * Profiles can use, extend, or replace these contract shapes.
 */

export const ProductRequirementsDocumentSchema = z.object({
  initiativeId: z.string(),
  title: z.string(),
  executiveSummary: z.string(),
  targetPersonas: z.array(z.string()).default([]),
  userStories: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  nonFunctionalRequirements: z.array(z.string()).default([]),
});

export type ProductRequirementsDocument = z.infer<typeof ProductRequirementsDocumentSchema>;

/** Generic alias for ProductRequirementsDocument */
export const RequirementsDocumentSchema = ProductRequirementsDocumentSchema;
export type RequirementsDocument = ProductRequirementsDocument;

export const LeadArchitectureSpecSchema = z.object({
  initiativeId: z.string(),
  subsystemsImpacted: z.array(z.string()).default([]),
  moduleContracts: z.array(z.string()).default([]),
  interfaceSpecifications: z.string(),
  riskAndSecurityMitigations: z.string().optional(),
  engineeringDirectives: z.array(z.string()).default([]),
});

export type LeadArchitectureSpec = z.infer<typeof LeadArchitectureSpecSchema>;

/** Generic alias for LeadArchitectureSpec */
export const ArchitectureSpecSchema = LeadArchitectureSpecSchema;
export type ArchitectureSpec = LeadArchitectureSpec;

export const VerificationResultSchema = z.object({
  command: z.string(),
  status: z.enum(['PASSED', 'FAILED']),
  simulated: z.boolean().optional(),
  /** Sanitized tail of stdout/stderr / the error message. */
  output: z.string().optional(),
});

export type VerificationResult = z.infer<typeof VerificationResultSchema>;

export const DevOpsDeliverableSchema = z.object({
  initiativeId: z.string(),
  buildPassed: z.boolean().default(true),
  testsPassed: z.boolean().default(true),
  ciPipelineOutput: z.any().optional(),
  /** True when the initiative configured no verification commands, so nothing was actually built or tested. */
  verificationSkipped: z.boolean().optional(),
  verificationResults: z.array(VerificationResultSchema).optional(),
  containerChecksPassed: z.boolean().optional(),
});

export type DevOpsDeliverable = z.infer<typeof DevOpsDeliverableSchema>;

/** Generic alias for DevOpsDeliverable */
export const VerificationDeliverableSchema = DevOpsDeliverableSchema;
export type VerificationDeliverable = DevOpsDeliverable;

export const ExecutiveBriefSchema = z.object({
  initiativeId: z.string(),
  title: z.string(),
  actionRequired: z.string(),
  estimatedTokenCost: z.number().default(0),
  requiresApproval: z.boolean().optional().default(false),
  /** Why the approval gate applies beyond the caller's own flag: what triage, a verdict or repeated failures added. */
  escalations: z.array(z.string()).default([]),
  assessment: z.string().optional().default(''),
  assessments: z.record(z.string(), z.string()).optional(),
}).passthrough();

export type ExecutiveBrief = z.infer<typeof ExecutiveBriefSchema> & { [key: string]: any };

/** Backward-compatible alias for executive brief */
export const CSuiteExecutiveBriefSchema = ExecutiveBriefSchema;
export type CSuiteExecutiveBrief = ExecutiveBrief;
export const EvaluationBriefSchema = ExecutiveBriefSchema;
export type EvaluationBrief = ExecutiveBrief;

// ============================================================================
// Accounting & Finance Deliverables
// ============================================================================

export const BalanceSheetValidationSchema = z.object({
  initiativeId: z.string(),
  period: z.string(),
  totalAssets: z.number(),
  totalLiabilities: z.number(),
  totalEquity: z.number(),
  balanced: z.boolean(),
  variance: z.number().default(0),
  discrepancies: z.array(z.object({
    account: z.string(),
    expected: z.number(),
    actual: z.number(),
    difference: z.number(),
    notes: z.string().optional(),
  })).default([]),
  summary: z.string(),
});
export type BalanceSheetValidation = z.infer<typeof BalanceSheetValidationSchema>;

export const ReconciliationLedgerSchema = z.object({
  initiativeId: z.string(),
  account: z.string(),
  statementBalance: z.number(),
  ledgerBalance: z.number(),
  difference: z.number(),
  matchedTransactionsCount: z.number().default(0),
  unmatchedTransactions: z.array(z.object({
    id: z.string(),
    date: z.string(),
    amount: z.number(),
    description: z.string(),
    suggestedMatch: z.string().optional(),
  })).default([]),
  status: z.enum(['reconciled', 'unreconciled', 'discrepancy']),
  summary: z.string(),
});
export type ReconciliationLedger = z.infer<typeof ReconciliationLedgerSchema>;

export const SpreadsheetAuditReportSchema = z.object({
  initiativeId: z.string(),
  targetSheet: z.string(),
  formulasChecked: z.number().default(0),
  invalidFormulas: z.array(z.object({
    cell: z.string(),
    formula: z.string(),
    issue: z.string(),
  })).default([]),
  cellDiffs: z.array(z.object({
    cell: z.string(),
    previousValue: z.string(),
    newValue: z.string(),
  })).default([]),
  passed: z.boolean(),
  summary: z.string(),
});
export type SpreadsheetAuditReport = z.infer<typeof SpreadsheetAuditReportSchema>;

// ============================================================================
// Project Management Deliverables
// ============================================================================

export const RaciMatrixSchema = z.object({
  initiativeId: z.string(),
  roles: z.array(z.string()).default([]),
  activities: z.array(z.object({
    activity: z.string(),
    responsible: z.array(z.string()).default([]),
    accountable: z.string(),
    consulted: z.array(z.string()).default([]),
    informed: z.array(z.string()).default([]),
  })).default([]),
  summary: z.string(),
});
export type RaciMatrix = z.infer<typeof RaciMatrixSchema>;

export const SprintMilestoneBreakdownSchema = z.object({
  initiativeId: z.string(),
  sprintName: z.string(),
  milestones: z.array(z.object({
    id: z.string(),
    name: z.string(),
    dueDate: z.string(),
    deliverables: z.array(z.string()).default([]),
    status: z.enum(['planned', 'in_progress', 'completed']),
  })).default([]),
  totalCapacity: z.number().default(0),
  allocatedCapacity: z.number().default(0),
  summary: z.string(),
});
export type SprintMilestoneBreakdown = z.infer<typeof SprintMilestoneBreakdownSchema>;

export const ResourceAllocationSchema = z.object({
  initiativeId: z.string(),
  allocations: z.array(z.object({
    resourceName: z.string(),
    role: z.string(),
    allocationPercentage: z.number(),
    tasks: z.array(z.string()).default([]),
  })).default([]),
  overallocationWarnings: z.array(z.string()).default([]),
  summary: z.string(),
});
export type ResourceAllocation = z.infer<typeof ResourceAllocationSchema>;

export const RiskRegisterSchema = z.object({
  initiativeId: z.string(),
  risks: z.array(z.object({
    id: z.string(),
    risk: z.string(),
    category: z.string(),
    probability: z.enum(['low', 'medium', 'high']),
    impact: z.enum(['low', 'medium', 'high']),
    mitigationStrategy: z.string(),
    owner: z.string(),
  })).default([]),
  overallRiskLevel: z.enum(['low', 'medium', 'high', 'critical']),
  summary: z.string(),
});
export type RiskRegister = z.infer<typeof RiskRegisterSchema>;

// ============================================================================
// Enterprise & Cloud Architecture Deliverables
// ============================================================================

export const C4ArchitectureModelSchema = z.object({
  initiativeId: z.string(),
  systemName: z.string(),
  context: z.string(),
  containers: z.array(z.object({
    name: z.string(),
    technology: z.string(),
    description: z.string(),
  })).default([]),
  components: z.array(z.object({
    name: z.string(),
    container: z.string(),
    description: z.string(),
  })).default([]),
  relationships: z.array(z.object({
    source: z.string(),
    target: z.string(),
    description: z.string(),
    technology: z.string().optional(),
  })).default([]),
  summary: z.string(),
});
export type C4ArchitectureModel = z.infer<typeof C4ArchitectureModelSchema>;

export const InfrastructureCostProjectionSchema = z.object({
  initiativeId: z.string(),
  currency: z.string().default('USD'),
  monthlyEstimatedTotal: z.number(),
  breakdown: z.array(z.object({
    service: z.string(),
    tier: z.string(),
    unitCost: z.number(),
    estimatedQuantity: z.number(),
    monthlyCost: z.number(),
  })).default([]),
  costOptimizationRecommendations: z.array(z.string()).default([]),
  summary: z.string(),
});
export type InfrastructureCostProjection = z.infer<typeof InfrastructureCostProjectionSchema>;

export const ComplianceChecklistSchema = z.object({
  initiativeId: z.string(),
  framework: z.string(),
  controls: z.array(z.object({
    controlId: z.string(),
    description: z.string(),
    status: z.enum(['compliant', 'non_compliant', 'not_applicable']),
    evidence: z.string(),
  })).default([]),
  passed: z.boolean(),
  summary: z.string(),
});
export type ComplianceChecklist = z.infer<typeof ComplianceChecklistSchema>;

// ============================================================================
// General IT Deliverables
// ============================================================================

export const TicketResolutionSummarySchema = z.object({
  initiativeId: z.string(),
  ticketId: z.string(),
  category: z.string(),
  rootCause: z.string(),
  resolutionSteps: z.array(z.string()).default([]),
  downtimeMinutes: z.number().default(0),
  preventativeMeasures: z.array(z.string()).default([]),
  summary: z.string(),
});
export type TicketResolutionSummary = z.infer<typeof TicketResolutionSummarySchema>;

export const AccessApprovalBriefSchema = z.object({
  initiativeId: z.string(),
  requester: z.string(),
  targetSystem: z.string(),
  roleRequested: z.string(),
  justification: z.string(),
  riskAssessment: z.enum(['low', 'medium', 'high']),
  mfaVerified: z.boolean().default(false),
  recommendedDecision: z.enum(['approve', 'deny', 'escalate']),
  summary: z.string(),
});
export type AccessApprovalBrief = z.infer<typeof AccessApprovalBriefSchema>;

export const AssetProvisioningBriefSchema = z.object({
  initiativeId: z.string(),
  assetType: z.enum(['hardware', 'cloud_resource', 'saas_license']),
  assignedUser: z.string(),
  specifications: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  estimatedCost: z.number().default(0),
  depreciationTermMonths: z.number().default(36),
  status: z.enum(['requested', 'approved', 'provisioned']).default('requested'),
  summary: z.string(),
});
export type AssetProvisioningBrief = z.infer<typeof AssetProvisioningBriefSchema>;

