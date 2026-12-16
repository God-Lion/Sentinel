import * as crypto from 'crypto';

export const MAX_ALLOWED_JIT_TTL_MS = 300_000; // 5 minutes strictly enforced

export interface JitCredentialPayload {
  tokenId: string;
  subject: string; // userId or agentId
  scopes: string[];
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

export interface JitVerificationContext {
  requiredScope: string;
  currentTimeMs?: number;
  signingSecret: string;
}

export interface JitVerificationResult {
  valid: boolean;
  errorCode?:
    | 'ERR_TOKEN_EXPIRED'
    | 'ERR_TTL_EXCEEDS_POLICY'
    | 'ERR_INVALID_SIGNATURE'
    | 'ERR_INSUFFICIENT_SCOPE'
    | 'ERR_MALFORMED_CLAIM';
  reason?: string;
  remainingTtlMs?: number;
}

export function serializeJitPayload(payload: Omit<JitCredentialPayload, 'signature'>): string {
  const sortedScopes = [...payload.scopes].sort().join(',');
  return `${payload.tokenId}:${payload.subject}:${payload.issuedAt}:${payload.expiresAt}:${sortedScopes}`;
}

export function computeHmacSignature(serialized: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(serialized).digest('hex');
}

export async function validateCryptographicJitCredentials(
  credential: JitCredentialPayload,
  context: JitVerificationContext
): Promise<JitVerificationResult> {
  const currentTime = context.currentTimeMs ?? Date.now();

  // 1. Structural validation
  if (!credential.tokenId || !credential.subject || !Array.isArray(credential.scopes) || !credential.signature) {
    return {
      valid: false,
      errorCode: 'ERR_MALFORMED_CLAIM',
      reason: 'JIT credential payload is malformed or missing required claims.',
    };
  }

  // 2. Policy check: Max TTL <= 300,000ms
  const requestedTtl = credential.expiresAt - credential.issuedAt;
  if (requestedTtl > MAX_ALLOWED_JIT_TTL_MS || requestedTtl <= 0) {
    return {
      valid: false,
      errorCode: 'ERR_TTL_EXCEEDS_POLICY',
      reason: `JIT token TTL (${requestedTtl}ms) violates policy: must be > 0 and <= ${MAX_ALLOWED_JIT_TTL_MS}ms (5 minutes).`,
    };
  }

  // 3. Expiration check
  if (currentTime >= credential.expiresAt) {
    return {
      valid: false,
      errorCode: 'ERR_TOKEN_EXPIRED',
      reason: `Temporary JIT credential expired at ${new Date(credential.expiresAt).toISOString()}.`,
      remainingTtlMs: 0,
    };
  }

  // 4. Scope verification (least privilege: wildcard '*' or explicit match)
  const hasScope = credential.scopes.includes('*') || credential.scopes.includes(context.requiredScope);
  if (!hasScope) {
    return {
      valid: false,
      errorCode: 'ERR_INSUFFICIENT_SCOPE',
      reason: `Scope '${context.requiredScope}' is not granted by JIT token.`,
    };
  }

  // 5. Cryptographic signature check with constant-time comparison
  const canonicalString = serializeJitPayload(credential);
  const expectedSignature = computeHmacSignature(canonicalString, context.signingSecret);

  const sigBuffer = Buffer.from(credential.signature, 'hex');
  const expectedBuffer = Buffer.from(expectedSignature, 'hex');

  if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
    return {
      valid: false,
      errorCode: 'ERR_INVALID_SIGNATURE',
      reason: 'Invalid ZSP Cryptographic Signature. Token payload tampering detected.',
    };
  }

  return {
    valid: true,
    remainingTtlMs: credential.expiresAt - currentTime,
  };
}
