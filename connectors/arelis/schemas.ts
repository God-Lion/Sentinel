import { z } from 'zod';
import { POLICY_RECEIPT_JSON_SCHEMA } from '../sdk/policy_receipt.js';

export const ARELIS_CONNECTOR_VERSION = '1.0.0' as const;
export const ARELIS_SIGNATURE_VERSION = 'arelis-connector-v1' as const;

const ISO_DATETIME_SCHEMA = z.string().datetime({ offset: true });
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export const ArelisCredentialSchema = z.object({
  /** Bearer token presented to Arelis (SeraFort-issued scoped worker JWT in prod). */
  token: z.string().min(16),
  /** Logical subject/id for logs (e.g. agent did or service id). */
  subject: z.string().min(1).max(200),
  /** Declared scopes carried by token (informational; Arelis enforces). */
  scopes: z.array(z.string().min(1)).default([]),
});
export type ArelisCredential = z.infer<typeof ArelisCredentialSchema>;

export const ArelisStagingAttestationsSchema = z.object({
  /** Staging C1 attestation reference/id (required for Tier 2/3). */
  c1: z.string().min(1).max(256),
  /** Staging C2 attestation reference/id (required for Tier 2/3). */
  c2: z.string().min(1).max(256),
  /** Optional evidence links/ids. */
  evidence: z.array(z.string().min(1)).max(20).default([]),
});
export type ArelisStagingAttestations = z.infer<typeof ArelisStagingAttestationsSchema>;

export const ArelisConnectorConfigSchema = z.object({
  baseUrl: z.string().url(),
  tenantId: z.string().min(1).max(128).default('arelis'),
  observer: ArelisCredentialSchema,
  /** Optional gated credential; required for Tier 2/3 actions. */
  gated: ArelisCredentialSchema.optional(),
  /** Required for Tier 2/3 submit_live. */
  stagingAttestations: ArelisStagingAttestationsSchema.optional(),
  /** Fail-closed by default. */
  failClosed: z.boolean().default(true),
  /** Optional durable state path for pending approvals/tombstones/containment. */
  statePath: z.string().min(1).optional(),
  requestTimeoutMs: z.number().int().positive().max(120000).default(15000),
});
export type ArelisConnectorConfig = z.infer<typeof ArelisConnectorConfigSchema>;

export const ArelisHealthSchema = z.object({
  status: z.enum(['healthy', 'degraded', 'unhealthy', 'ok', 'error']).optional(),
  service: z.object({
    name: z.string().optional(),
    version: z.string().optional(),
    environment: z.string().optional(),
    uptime_seconds: z.number().optional(),
  }).optional(),
  database: z.object({
    status: z.string().optional(),
    error: z.string().optional(),
  }).optional(),
  checks: z.record(z.string(), z.unknown()).optional(),
  system: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type ArelisHealth = z.infer<typeof ArelisHealthSchema>;

export const ArelisApprovalAccepted202Schema = z.object({
  approvalId: z.string().min(1),
  callFingerprint: z.string().regex(SHA256_HEX_RE),
  expiresAt: ISO_DATETIME_SCHEMA,
  status: z.enum(['PENDING', 'APPROVED']).default('PENDING'),
  pollUrl: z.string().min(1).optional(),
});
export type ArelisApprovalAccepted202 = z.infer<typeof ArelisApprovalAccepted202Schema>;

export const ArelisApprovalDecisionSchema = z.object({
  approvalId: z.string().min(1),
  status: z.enum(['PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'CONTAINED', 'CONSUMED']),
  decidedAt: ISO_DATETIME_SCHEMA.optional(),
  reason: z.string().optional(),
});
export type ArelisApprovalDecision = z.infer<typeof ArelisApprovalDecisionSchema>;

export const ArelisSubmitLiveInputSchema = z.object({
  jobId: z.union([z.number().int().positive(), z.string().min(1)]),
  profileId: z.union([z.number().int().positive(), z.string().min(1)]),
  coverLetter: z.string().max(20000).optional(),
  idempotencyKey: z.string().min(8).max(128).optional(),
  /** C1/C2 staging attestations; may also be supplied via connector config. */
  attestations: ArelisStagingAttestationsSchema.optional(),
  /** Internal replay field used after 202 approval. */
  _approvalId: z.string().optional(),
  /** Internal replay field used after 202 approval. */
  callFingerprint: z.string().regex(SHA256_HEX_RE).optional(),
});
export type ArelisSubmitLiveInput = z.infer<typeof ArelisSubmitLiveInputSchema>;

export const ARELIS_JSON_SCHEMAS = {
  config: z.toJSONSchema(ArelisConnectorConfigSchema),
  submitLiveInput: z.toJSONSchema(ArelisSubmitLiveInputSchema),
  approvalAccepted: z.toJSONSchema(ArelisApprovalAccepted202Schema),
  policyAndReceipt: POLICY_RECEIPT_JSON_SCHEMA,
} as const;