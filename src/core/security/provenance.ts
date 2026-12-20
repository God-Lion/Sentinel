/**
 * Typed Input Provenance, Write-Scope Admission Gate, Fail-Closed Production
 * Boundary Checks, and Strict Payload Bounds.
 *
 * Ensures background jobs, inter-session relays, webhooks, and self-improvement
 * proposals cannot masquerade as verified user intent or mutate protected
 * session/policy state, and ensures production deployments fail closed when
 * authentication or signing secrets are disabled or missing.
 */

export type StateWriteOrigin =
  | 'external_user'
  | 'inter_session'
  | 'internal_system'
  | 'autopilot'
  | 'idle_work';

export type ProtectedWriteScope =
  | 'session_message'
  | 'session_handoff'
  | 'session_config'
  | 'policy'
  | 'approval'
  | 'self_improvement';

export interface WriteProvenance {
  origin: StateWriteOrigin;
  verified: boolean;
  actor?: string;
  sourceSessionId?: string;
  principalSubject?: string;
  tenantId?: string;
  recordedAt?: number;
}

export interface AdmissionResult {
  admitted: boolean;
  reason?: string;
}

export class ProvenanceAdmissionError extends Error {
  constructor(
    message: string,
    readonly scope: ProtectedWriteScope,
    readonly provenance: WriteProvenance,
    readonly status: number = 403
  ) {
    super(message);
    this.name = 'ProvenanceAdmissionError';
  }
}

export class PayloadBoundsError extends Error {
  constructor(
    message: string,
    readonly label: string,
    readonly actualBytes: number,
    readonly maxBytes: number,
    readonly status: number = 413
  ) {
    super(message);
    this.name = 'PayloadBoundsError';
  }
}

export const VALID_WRITE_ORIGINS: ReadonlySet<StateWriteOrigin> = new Set([
  'external_user',
  'inter_session',
  'internal_system',
  'autopilot',
  'idle_work',
]);

const PROTECTED_SCOPES: ReadonlySet<ProtectedWriteScope> = new Set([
  'session_config',
  'policy',
  'approval',
  'self_improvement',
]);

const MIN_SECRET_CHARS = 16;

export const PAYLOAD_BOUNDS = {
  maxCardBytes: 65_536,
  maxWidgetBytes: 131_072,
  maxArtifactBytes: 524_288,
  maxAttachmentBytes: 2_097_152,
  maxReferenceArtifacts: 32,
  maxReferenceArtifactIdChars: 128,
  maxProvenanceBytes: 4_096,
  maxContentChars: 100_000,
} as const;

/** True when running in non-dev / production mode (`NODE_ENV=production` or `PIPELINE_ENV=production`). */
export function isProductionMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
  const pipelineEnv = env.PIPELINE_ENV?.trim().toLowerCase();
  return nodeEnv === 'production' || pipelineEnv === 'production';
}

const isTruthyEnv = (value: string | undefined): boolean =>
  /^(1|true|yes|on)$/i.test(value?.trim() ?? '');

const isDisabledEnv = (value: string | undefined): boolean =>
  /^(off|0|false|no|disabled?)$/i.test(value?.trim() ?? '');

/**
 * Fail-closed startup/runtime boundary validation.
 * In production mode, refuses disabled API auth, unsigned webhooks, missing/short
 * A2A or approval signing secrets, and unguarded self-improvement auto-apply.
 */
export function assertProductionSecurityBoundaries(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionMode(env)) return;

  const violations: string[] = [];

  if (isDisabledEnv(env.PIPELINE_API_AUTH)) {
    violations.push('PIPELINE_API_AUTH cannot be disabled in production mode.');
  }
  if (isTruthyEnv(env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED)) {
    violations.push('PIPELINE_WEBHOOK_ALLOW_UNSIGNED cannot be enabled in production mode.');
  }
  const a2aSecret = env.PIPELINE_A2A_CONTEXT_SECRET?.trim() ?? '';
  if (a2aSecret.length < MIN_SECRET_CHARS) {
    violations.push(`PIPELINE_A2A_CONTEXT_SECRET must be set (>= ${MIN_SECRET_CHARS} chars) in production mode.`);
  }
  const approvalSecret = env.PIPELINE_APPROVAL_SIGNING_SECRET?.trim() ?? '';
  if (approvalSecret.length < MIN_SECRET_CHARS) {
    violations.push(`PIPELINE_APPROVAL_SIGNING_SECRET must be set (>= ${MIN_SECRET_CHARS} chars) in production mode.`);
  }
  if (isTruthyEnv(env.PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY)) {
    violations.push(
      'PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY cannot be enabled in production mode: protected policy/code changes require verified human approval.'
    );
  }

  if (violations.length > 0) {
    throw new Error(`Security boundary check failed (fail-closed):\n- ${violations.join('\n- ')}`);
  }
}

/** Normalizes and validates a `WriteProvenance` object. */
export function normalizeProvenance(
  provenance: Partial<WriteProvenance> | undefined,
  fallbackOrigin: StateWriteOrigin = 'internal_system',
  now: () => number = Date.now
): WriteProvenance {
  const origin =
    provenance?.origin && VALID_WRITE_ORIGINS.has(provenance.origin)
      ? provenance.origin
      : fallbackOrigin;
  return {
    origin,
    verified: Boolean(provenance?.verified),
    ...(provenance?.actor ? { actor: provenance.actor.slice(0, 128) } : {}),
    ...(provenance?.sourceSessionId ? { sourceSessionId: provenance.sourceSessionId.slice(0, 128) } : {}),
    ...(provenance?.principalSubject ? { principalSubject: provenance.principalSubject.slice(0, 128) } : {}),
    ...(provenance?.tenantId ? { tenantId: provenance.tenantId.slice(0, 128) } : {}),
    recordedAt: typeof provenance?.recordedAt === 'number' ? provenance.recordedAt : now(),
  };
}

/**
 * Evaluates whether a write with `provenance` is permitted to mutate `scope`.
 * Protected scopes (`policy`, `approval`, `session_config`, `self_improvement`) reject
 * unverified writes as well as background/inter-session origins (`inter_session`,
 * `autopilot`, `idle_work`).
 */
export function admitStateWrite(scope: ProtectedWriteScope, provenance: WriteProvenance): AdmissionResult {
  if (!VALID_WRITE_ORIGINS.has(provenance.origin)) {
    return { admitted: false, reason: `Unknown state write origin "${String(provenance.origin)}"` };
  }
  if (PROTECTED_SCOPES.has(scope)) {
    if (!provenance.verified) {
      return {
        admitted: false,
        reason: `Unverified ${provenance.origin} write refused for protected scope "${scope}"`,
      };
    }
    if (provenance.origin !== 'external_user' && provenance.origin !== 'internal_system') {
      return {
        admitted: false,
        reason: `Origin "${provenance.origin}" is not permitted to mutate protected scope "${scope}"`,
      };
    }
  }
  return { admitted: true };
}

/** Throws `ProvenanceAdmissionError` (HTTP 403) when `admitStateWrite` rejects the mutation. */
export function assertStateWriteAdmitted(scope: ProtectedWriteScope, provenance: WriteProvenance): void {
  const result = admitStateWrite(scope, provenance);
  if (!result.admitted) {
    throw new ProvenanceAdmissionError(
      result.reason ?? `Write refused for scope "${scope}"`,
      scope,
      provenance,
      403
    );
  }
}

/** Serializes a JSON payload and throws `PayloadBoundsError` (HTTP 413) if it exceeds `maxBytes`. */
export function assertPayloadWithinBounds(label: string, payload: unknown, maxBytes: number): string {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const actualBytes = Buffer.byteLength(serialized, 'utf8');
  if (actualBytes > maxBytes) {
    throw new PayloadBoundsError(
      `${label} payload exceeds maximum size (${actualBytes} > ${maxBytes} bytes)`,
      label,
      actualBytes,
      maxBytes,
      413
    );
  }
  return serialized;
}

/** Enforces count and ID-length bounds on attached reference artifacts. */
export function assertReferenceArtifactBounds(ids: readonly string[] | undefined): void {
  if (!ids || ids.length === 0) return;
  if (ids.length > PAYLOAD_BOUNDS.maxReferenceArtifacts) {
    throw new PayloadBoundsError(
      `referenceArtifactIds exceeds maximum count (${ids.length} > ${PAYLOAD_BOUNDS.maxReferenceArtifacts})`,
      'referenceArtifactIds',
      ids.length,
      PAYLOAD_BOUNDS.maxReferenceArtifacts,
      413
    );
  }
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || id.length > PAYLOAD_BOUNDS.maxReferenceArtifactIdChars) {
      throw new PayloadBoundsError(
        `Invalid referenceArtifactId length (must be 1..${PAYLOAD_BOUNDS.maxReferenceArtifactIdChars} chars)`,
        'referenceArtifactIds',
        typeof id === 'string' ? id.length : 0,
        PAYLOAD_BOUNDS.maxReferenceArtifactIdChars,
        413
      );
    }
  }
}

/** Verifies provenance / production boundary rules for applying a self-improvement proposal. */
export function checkImprovementApplyAllowed(options: { decidedBy?: string; provenance?: WriteProvenance }): string | null {
  if (options.provenance) {
    const res = admitStateWrite('self_improvement', options.provenance);
    return res.admitted ? null : (res.reason ?? 'Protected self-improvement mutation refused.');
  }
  if (options.decidedBy === 'autonomous-auto-apply' && isProductionMode()) {
    return 'Autonomous self-improvement auto-apply is refused in production mode.';
  }
  return null;
}
