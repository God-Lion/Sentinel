/**
 * Shared "Policy & Receipt" Schema (Zod v4 + Draft 2020-12 JSON Schema).
 *
 * Mirrored in:
 *   - `@serafort/shared-types` (`policy-receipt.types.ts`)
 *   - Arelis (`src/schemas/policy_receipt.py`)
 */
import { z } from 'zod';

export const PolicyReceiptDecisionSchema = z.enum([
  'PENDING',
  'APPROVED',
  'DENIED',
  'EXPIRED',
  'CONTAINED',
  'CONSUMED',
  'EXECUTED',
]);
export type PolicyReceiptDecision = z.infer<typeof PolicyReceiptDecisionSchema>;

export const ContainmentStateSchema = z.enum([
  'NORMAL',
  'CONTAINED',
  'QUARANTINED',
  'KILL_SWITCH_ACTIVE',
]);
export type ContainmentState = z.infer<typeof ContainmentStateSchema>;

export const PolicyAndReceiptSchema = z.object({
  correlationId: z.string().min(1).max(128),
  simulationDigest: z.string().max(128).nullable(),
  changesetId: z.string().max(128).nullable(),
  approvalId: z.string().max(128).nullable(),
  decision: PolicyReceiptDecisionSchema,
  actorDid: z.string().max(256).nullable(),
  auditHash: z.string().max(128).nullable(),
  containmentState: ContainmentStateSchema,
  tenantId: z.string().max(128).nullable().optional(),
  tool: z.string().max(128).nullable().optional(),
  recordedAt: z.string().nullable().optional(),
});
export type PolicyAndReceipt = z.infer<typeof PolicyAndReceiptSchema>;

export const POLICY_RECEIPT_JSON_SCHEMA = z.toJSONSchema(PolicyAndReceiptSchema);
