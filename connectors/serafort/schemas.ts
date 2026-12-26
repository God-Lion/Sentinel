/**
 * Serafort Connector Contract — Zod v4 Schemas + Exported JSON Schemas
 *
 * Encodes the exact contract boundary between Sentinel (orchestrator) and
 * Serafort (agent-service connector facade -> core-auth + PostgreSQL RLS):
 *   1. Dual-Identity Auth & `serafort-mcp-sig-v1` Signing Headers
 *   2. Changeset IDs & Lineage Envelope
 *   3. `202` Approval State Machine & Resumption Contract
 *   4. Health/Drift Probe & Containment Cascade Events
 *
 * Lives strictly outside `src/core/` so Sentinel core remains domain-agnostic.
 */
import { z } from 'zod';
import { POLICY_RECEIPT_JSON_SCHEMA } from '../sdk/policy_receipt.js';

// ============================================================================
// Constants
// ============================================================================

export const SERAFORT_CONNECTOR_VERSION = '1.0.0' as const;
export const SERAFORT_SIGNATURE_VERSION = 'serafort-mcp-sig-v1' as const;
export const SERAFORT_SIGNATURE_SKEW_MS = 60_000 as const;
export const SERAFORT_NONCE_TTL_SECONDS = 150 as const;
export const SERAFORT_CONTAINMENT_WINDOW_MS = 300_000 as const;
export const SERAFORT_CONTAINMENT_MAX_DENIALS = 8 as const;
export const SERAFORT_CONTAINMENT_MAX_RATE_LIMITS = 20 as const;

const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DID_KEY_RE = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ED25519_SIG_RE = /^[A-Za-z0-9_-]{86}$/;
const TIMESTAMP_MS_RE = /^\d{10,16}$/;
const ISO_DATETIME_SCHEMA = z.string().datetime({ offset: true });

// ============================================================================
// 1. Auth & Signing Headers (Dual-Identity Split)
// ============================================================================

export const SerafortIdentityProfileSchema = z.enum(['observer', 'gated']);
export type SerafortIdentityProfile = z.infer<typeof SerafortIdentityProfileSchema>;

export const SerafortObserverTokenSchema = z
  .string()
  .regex(/^sft_agt_ro_[A-Za-z0-9._-]{8,}$/, 'Observer token must begin with "sft_agt_ro_"');

export const SerafortGatedTokenSchema = z
  .string()
  .regex(/^sft_agt_gated_[A-Za-z0-9._-]{8,}$/, 'Gated operator token must begin with "sft_agt_gated_"');

export const SerafortDidKeySchema = z
  .string()
  .regex(DID_KEY_RE, 'agentDid must be a valid did:key identifier (did:key:z...)');

export const Ed25519PrivateJwkSchema = z.object({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  d: z.string().min(32),
  x: z.string().min(32),
});
export type Ed25519PrivateJwk = z.infer<typeof Ed25519PrivateJwkSchema>;

export const SerafortCredentialConfigSchema = z.object({
  token: z.string().min(16),
  agentDid: SerafortDidKeySchema,
  /** In-memory/env Ed25519 private JWK bound to `agentDid` (never persisted to disk state stores). */
  privateJwk: Ed25519PrivateJwkSchema,
});

export const SerafortObserverCredentialSchema = SerafortCredentialConfigSchema.extend({
  token: SerafortObserverTokenSchema,
});
export type SerafortObserverCredential = z.infer<typeof SerafortObserverCredentialSchema>;

export const SerafortGatedCredentialSchema = SerafortCredentialConfigSchema.extend({
  token: SerafortGatedTokenSchema,
});
export type SerafortGatedCredential = z.infer<typeof SerafortGatedCredentialSchema>;

/**
 * Runtime mount configuration for the Serafort connector.
 * Enforces separate Observer (Tier 0/1) and Gated (Tier 2/3) credentials.
 */
export const SerafortConnectorConfigSchema = z.object({
  baseUrl: z.string().url(),
  tenantId: z.string().min(1).max(128),
  observer: SerafortObserverCredentialSchema,
  /** Optional: omit on observer-only deployments so Tier 2/3 cannot even be attempted. */
  gated: SerafortGatedCredentialSchema.optional(),
  pipelineClientTag: z.string().min(1).max(64).optional(),
  maxClockSkewMs: z.number().int().positive().max(SERAFORT_SIGNATURE_SKEW_MS).default(SERAFORT_SIGNATURE_SKEW_MS),
  /** Must remain true in production; prevents auto-retrying Tier 2/3 requests. */
  failClosed: z.boolean().default(true),
  /** Optional path to atomic JSON state file for durable 202 approvals, tombstones, and containment lock. */
  statePath: z.string().min(1).optional(),
});
export type SerafortConnectorConfig = z.infer<typeof SerafortConnectorConfigSchema>;

export const SerafortSignedHeadersSchema = z.object({
  Authorization: z.string().regex(/^Bearer sft_agt_(?:ro|gated)_[A-Za-z0-9._-]{8,}$/),
  'x-serafort-timestamp': z.string().regex(TIMESTAMP_MS_RE, 'Epoch milliseconds string (10-16 digits)'),
  'x-serafort-nonce': z.string().regex(NONCE_RE, 'Nonce must match [A-Za-z0-9_-]{16,64}'),
  'x-serafort-signature': z.string().regex(ED25519_SIG_RE, 'Ed25519 base64url signature (86 chars)'),
  'X-Tenant-Id': z.string().min(1).max(128),
  'x-pipeline-client': z.string().min(1).max(64).optional(),
});
export type SerafortSignedHeaders = z.infer<typeof SerafortSignedHeadersSchema>;

// ============================================================================
// 2. Changeset IDs & Lineage Envelope
// ============================================================================

export const BlastRadiusRefSchema = z.object({
  simulationId: z.string().regex(/^sim_[A-Za-z0-9_-]+$/, 'simulationId must start with "sim_"'),
  proposalDigest: z.string().regex(SHA256_HEX_RE, 'proposalDigest must be raw lowercase 64-char sha256 hex'),
  windowDays: z.number().int().min(1).max(365),
  approximate: z.boolean(),
  expiresAt: ISO_DATETIME_SCHEMA,
});
export type BlastRadiusRef = z.infer<typeof BlastRadiusRefSchema>;

export const SnapshotSummarySchema = z.object({
  entriesCount: z.number().int().nonnegative(),
  tables: z.array(z.string().min(1)).min(1),
  rollbackOrder: z.literal('LIFO'),
});
export type SnapshotSummary = z.infer<typeof SnapshotSummarySchema>;

export const ChangesetActorSchema = z.object({
  delegatorSub: z.string().min(1),
  agentDid: SerafortDidKeySchema,
});
export type ChangesetActor = z.infer<typeof ChangesetActorSchema>;

export const ChangesetEnvelopeSchema = z.object({
  connectorVersion: z.literal(SERAFORT_CONNECTOR_VERSION),
  tenantId: z.string().min(1).max(128),
  sentinelRunId: z.string().regex(/^run_[A-Za-z0-9_-]+$/),
  sentinelTaskId: z.string().regex(/^task_[A-Za-z0-9_-]+$/),
  changesetId: z.string().regex(/^chg_[A-Za-z0-9_-]+$/),
  parentChangesetId: z.string().regex(/^chg_[A-Za-z0-9_-]+$/).nullable(),
  actor: ChangesetActorSchema,
  tier: z.enum(['tier-2', 'tier-3']),
  reversible: z.boolean(),
  blastRadiusRef: BlastRadiusRefSchema.optional(),
  snapshotSummary: SnapshotSummarySchema.optional(),
});
export type ChangesetEnvelope = z.infer<typeof ChangesetEnvelopeSchema>;

// ============================================================================
// 3. `202` Approval State Machine & Resumption Contract
// ============================================================================

export const ApprovalStatusSchema = z.enum([
  'PENDING',
  'APPROVED',
  'DENIED',
  'EXPIRED',
  'CONTAINED',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalAccepted202Schema = z.object({
  approvalId: z.string().regex(/^apr_[A-Za-z0-9_-]+$/),
  changesetId: z.string().regex(/^chg_[A-Za-z0-9_-]+$/),
  callFingerprint: z.string().regex(SHA256_HEX_RE),
  expiresAt: ISO_DATETIME_SCHEMA,
  streamUrl: z.string().min(1),
});
export type ApprovalAccepted202 = z.infer<typeof ApprovalAccepted202Schema>;

export const ApprovalDecisionEventSchema = z.object({
  approvalId: z.string().regex(/^apr_[A-Za-z0-9_-]+$/),
  status: ApprovalStatusSchema,
  decidedBy: z.string().optional(),
  decidedAt: ISO_DATETIME_SCHEMA.optional(),
  reason: z.string().optional(),
  activationExpiresAt: ISO_DATETIME_SCHEMA.optional(),
});
export type ApprovalDecisionEvent = z.infer<typeof ApprovalDecisionEventSchema>;

export const ApprovalReplayArgsSchema = z.object({
  _approvalId: z.string().regex(/^apr_[A-Za-z0-9_-]+$/),
  changesetId: z.string().regex(/^chg_[A-Za-z0-9_-]+$/),
  callFingerprint: z.string().regex(SHA256_HEX_RE),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});
export type ApprovalReplayArgs = z.infer<typeof ApprovalReplayArgsSchema>;

export const ContainmentEventSchema = z.object({
  event: z.literal('AGENT_TOKEN_CONTAINED'),
  tenantId: z.string().min(1),
  agentDid: SerafortDidKeySchema,
  reason: z.enum(['DENIAL_THRESHOLD_EXCEEDED', 'RATE_LIMIT_THRESHOLD_EXCEEDED', 'MANUAL_CONTAINMENT']),
  denialsInWindow: z.number().int().nonnegative(),
  rateLimitsInWindow: z.number().int().nonnegative(),
  cancelledApprovalIds: z.array(z.string()),
  occurredAt: ISO_DATETIME_SCHEMA,
});
export type ContainmentEvent = z.infer<typeof ContainmentEventSchema>;

// ============================================================================
// 4. Health / Drift Probe & Policy Operations
// ============================================================================

export const SerafortDetailedHealthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'error']),
  security: z.object({
    rlsRoles: z.object({
      ok: z.boolean(),
      runtimeRole: z.string().optional(),
      isSuperuser: z.boolean().optional(),
      bypassRls: z.boolean().optional(),
      driftDetail: z.string().optional(),
    }).optional(),
    redisEviction: z.string().optional(),
  }).optional(),
  anomalies: z.array(z.record(z.string(), z.unknown())).optional(),
  cspReports: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type SerafortDetailedHealth = z.infer<typeof SerafortDetailedHealthSchema>;

export const PolicyApplyProdInputSchema = z.object({
  changesetId: z.string().regex(/^chg_[A-Za-z0-9_-]+$/),
  policyId: z.string().min(1),
  proposal: z.record(z.string(), z.unknown()),
  blastRadiusRef: BlastRadiusRefSchema,
  _approvalId: z.string().regex(/^apr_[A-Za-z0-9_-]+$/).optional(),
});
export type PolicyApplyProdInput = z.infer<typeof PolicyApplyProdInputSchema>;

// ============================================================================
// 5. Exported JSON Schemas (Draft 2020-12 via Zod v4)
// ============================================================================

export const SERAFORT_JSON_SCHEMAS = {
  connectorConfig: z.toJSONSchema(SerafortConnectorConfigSchema),
  signedHeaders: z.toJSONSchema(SerafortSignedHeadersSchema),
  blastRadiusRef: z.toJSONSchema(BlastRadiusRefSchema),
  changesetEnvelope: z.toJSONSchema(ChangesetEnvelopeSchema),
  approvalAccepted202: z.toJSONSchema(ApprovalAccepted202Schema),
  approvalDecisionEvent: z.toJSONSchema(ApprovalDecisionEventSchema),
  approvalReplayArgs: z.toJSONSchema(ApprovalReplayArgsSchema),
  containmentEvent: z.toJSONSchema(ContainmentEventSchema),
  detailedHealth: z.toJSONSchema(SerafortDetailedHealthSchema),
  policyApplyProdInput: z.toJSONSchema(PolicyApplyProdInputSchema),
  policyAndReceipt: POLICY_RECEIPT_JSON_SCHEMA,
} as const;
