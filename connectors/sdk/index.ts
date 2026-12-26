/**
 * Domain-Agnostic Connector SDK (Lego ABI v1.0.0)
 *
 * Defines the minimal contract between Sentinel and external, mountable connectors.
 * Intentionally contains ZERO domain knowledge (no RLS, no tenants, no Serafort, no SaaS specifics).
 * Connectors live outside `src/core/` and are managed dynamically via the Connector Marketplace.
 */
import { z } from 'zod';

export const CONNECTOR_ABI_VERSION = '1.0.0' as const;

// ============================================================================
// 1. Generic Polyvalent Capability Envelope
// ============================================================================

export const CapabilityTierSchema = z.enum(['tier-0', 'tier-1', 'tier-2', 'tier-3']);
export type CapabilityTier = z.infer<typeof CapabilityTierSchema>;

export const ActorIdentitySchema = z.enum(['observer', 'operator']);
export type ActorIdentity = z.infer<typeof ActorIdentitySchema>;

/** Dual-identity split: Observer is restricted to Tier 0/1; Operator may invoke Tier 2/3. */
export function isTierAllowedForIdentity(tier: CapabilityTier, identity: ActorIdentity): boolean {
  if (identity === 'operator') return true;
  return tier === 'tier-0' || tier === 'tier-1';
}

export const ApprovalStateSchema = z.enum([
  'not_required',
  'pending',
  'approved',
  'denied',
  'expired',
  'contained',
]);
export type ApprovalState = z.infer<typeof ApprovalStateSchema>;

/**
 * Normalized capability envelope shared across every domain (finance, media, ops, security, etc.)
 * so Sentinel's board/UI never needs domain-specific special cases.
 */
export const CapabilityEnvelopeSchema = z.object({
  tier: CapabilityTierSchema,
  reversible: z.boolean(),
  blastRadiusRef: z.unknown().optional(),
  approvalState: ApprovalStateSchema,
});
export type CapabilityEnvelope = z.infer<typeof CapabilityEnvelopeSchema>;

// ============================================================================
// 2. Connector Manifest Schema (Zod + JSON Schema)
// ============================================================================

export const ConnectorCapabilitiesSchema = z.object({
  egressHosts: z.array(z.string().min(1)).optional(),
  allowLoopback: z.boolean().optional(),
  requiredEnv: z.array(z.string().min(1)).optional(),
  supportedTiers: z.array(CapabilityTierSchema).optional(),
  supportsApprovalSuspension: z.boolean().optional(),
});
export type ConnectorCapabilities = z.infer<typeof ConnectorCapabilitiesSchema>;

export const ConnectorTrustTierSchema = z.enum([
  'governed',
  'verified',
  'community',
  'experimental',
]);
export type ConnectorTrustTier = z.infer<typeof ConnectorTrustTierSchema>;

export const ConnectorManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/, 'id must match ^[a-z0-9][a-z0-9._-]{1,63}$'),
  name: z.string().min(1).max(120),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'version must be valid semver'),
  abiVersion: z.literal(CONNECTOR_ABI_VERSION),
  category: z.string().min(1).max(64),
  trustTier: ConnectorTrustTierSchema.default('experimental'),
  description: z.string().min(1).max(500),
  author: z.string().min(1).max(120).optional(),
  tags: z.array(z.string().min(1).max(40)).default([]),
  entrypoint: z.string().min(1).default('./index.ts'),
  capabilities: ConnectorCapabilitiesSchema.default({}),
  configJsonSchema: z.record(z.string(), z.unknown()).optional(),
});
export type ConnectorManifest = z.infer<typeof ConnectorManifestSchema>;

export const CONNECTOR_MANIFEST_JSON_SCHEMA = z.toJSONSchema(ConnectorManifestSchema);
export const CAPABILITY_ENVELOPE_JSON_SCHEMA = z.toJSONSchema(CapabilityEnvelopeSchema);

// ============================================================================
// 3. Generic Action Results, Suspension & Triage Work Items
// ============================================================================

export const ConnectorHealthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'error']),
  detail: z.string().optional(),
  checkedAt: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ConnectorHealth = z.infer<typeof ConnectorHealthSchema>;

export interface ConnectorSuspension {
  approvalId: string;
  changesetId?: string;
  callFingerprint: string;
  expiresAt: string;
  streamUrl?: string;
  pollUrl?: string;
}

export interface ConnectorActionResult<T = unknown> {
  status: 'ok' | 'suspended' | 'error';
  httpStatus?: number;
  data?: T;
  error?: string;
  envelope: CapabilityEnvelope;
  suspension?: ConnectorSuspension;
}

export interface ConnectorTriageItem {
  sourceConnectorId: string;
  /** Stable deduplication key, e.g. "<connector>:<tenantId>:<checkKey>:<severity>". */
  dedupeKey?: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  summary: string;
  envelope: CapabilityEnvelope;
  metadata?: Record<string, unknown>;
}

export interface ConnectorToolDescriptor {
  name: string;
  description: string;
  tier: CapabilityTier;
  reversible: boolean;
  inputJsonSchema?: Record<string, unknown>;
  /** Opaque runtime tool object (e.g. ADK FunctionTool) or callable handler */
  handler: unknown;
}

// ============================================================================
// 4. Mountable Connector Lifecycle Contract
// ============================================================================

export interface ConnectorHostContext<TConfig = Record<string, unknown>> {
  readonly connectorId: string;
  readonly config: TConfig;
  readonly signal: AbortSignal;
  readonly fetch: typeof globalThis.fetch;
  /** Registers an agent-callable tool owned by this connector (auto-removed on unmount). */
  registerTool(tool: ConnectorToolDescriptor): () => void;
  /** Publishes a generic event or triage item to Sentinel's bus without coupling to core internals. */
  emit(topic: string, payload: unknown): void;
  /** Scoped structured logger. */
  log(level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void;
}

export interface ConnectorInstance<TApi = unknown> {
  readonly id: string;
  /** Optional typed client/API exposed to callers who explicitly resolve this connector. */
  readonly api?: TApi;
  /** Tools currently registered by this connector. */
  listTools(): ConnectorToolDescriptor[];
  /** Health probe for marketplace status / doctor checks. */
  health(): Promise<ConnectorHealth> | ConnectorHealth;
  /** Cleanly unmounts the connector, releasing timers, streams, sockets, and tools. */
  unmount(): Promise<void> | void;
}

export interface ConnectorModule<TConfig = Record<string, unknown>, TApi = unknown> {
  readonly manifest: ConnectorManifest;
  /** Optional Zod schema used by the marketplace to validate connector config before mount. */
  readonly configSchema?: z.ZodType<TConfig>;
  /** Mounts the connector into the host context and returns a live disposable instance. */
  mount(ctx: ConnectorHostContext<TConfig>): Promise<ConnectorInstance<TApi>> | ConnectorInstance<TApi>;
}

export function validateConnectorManifest(raw: unknown): {
  valid: boolean;
  manifest?: ConnectorManifest;
  errors: string[];
} {
  const parsed = ConnectorManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
    };
  }
  return { valid: true, manifest: parsed.data, errors: [] };
}

export * from './durability.js';
export * from './policy_receipt.js';
