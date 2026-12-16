/**
 * Zero Standing Privilege (ZSP) Continuous Verification & JIT Credential Validator.
 * Enforces ephemeral just-in-time credentials with strict TTL, user/task contextual binding,
 * cryptographic HMAC attestation, and scope adherence under a Zero-Trust architecture.
 */
import * as crypto from 'crypto';

export const MAX_ALLOWED_ZSP_TTL_MS = 300_000; // 5 minutes strictly enforced per policy

export interface JitCredentialClaim {
  sessionId: string;
  userId: string;
  taskId: string;
  requiredScope: string;
  credentialTtlMs?: number;
  signature?: string;
  signingSecret?: string;
}

export interface ZspSessionRecord {
  sessionId: string;
  userId: string;
  taskId: string;
  scopes: string[];
  expiresAt: number;
  revoked: boolean;
}

export interface ZspValidationResult {
  valid: boolean;
  reason?: string;
  remainingTtlSeconds?: number;
  revocationEnforced?: boolean;
}

export interface ZspSessionStore {
  getSession(sessionId: string): Promise<ZspSessionRecord | undefined> | ZspSessionRecord | undefined;
  revokeSession(sessionId: string): Promise<void> | void;
}

/**
 * Pure function: Canonical string representation for cryptographic HMAC signing of JIT credential claims.
 */
export function serializeZspClaim(
  claim: Pick<JitCredentialClaim, 'sessionId' | 'userId' | 'taskId' | 'requiredScope'>
): string {
  return `${claim.sessionId}:${claim.userId}:${claim.taskId}:${claim.requiredScope}`;
}

/**
 * Pure function: Computes HMAC-SHA256 signature for a serialized ZSP claim.
 */
export function signZspClaim(serializedClaim: string, signingSecret: string): string {
  return crypto.createHmac('sha256', signingSecret).update(serializedClaim).digest('hex');
}

/**
 * Pure function: Constructs and cryptographically signs a compliant JIT credential claim.
 */
export function createZspJitClaim(params: {
  sessionId: string;
  userId: string;
  taskId: string;
  requiredScope: string;
  credentialTtlMs?: number;
  signingSecret?: string;
}): JitCredentialClaim {
  const claim: JitCredentialClaim = {
    sessionId: params.sessionId,
    userId: params.userId,
    taskId: params.taskId,
    requiredScope: params.requiredScope,
    credentialTtlMs: params.credentialTtlMs ?? MAX_ALLOWED_ZSP_TTL_MS,
    signingSecret: params.signingSecret,
  };

  if (params.signingSecret) {
    const serialized = serializeZspClaim(claim);
    claim.signature = signZspClaim(serialized, params.signingSecret);
  }

  return claim;
}

/**
 * Pure predicate: Checks whether a session record has expired against the given time.
 */
export function isZspSessionExpired(session: ZspSessionRecord, currentTimeMs: number = Date.now()): boolean {
  return currentTimeMs >= session.expiresAt;
}

/**
 * Helper: Revokes a JIT session in either a Map or an asynchronous ZspSessionStore.
 */
export async function revokeZspSession(
  sessionId: string,
  sessionStore: ZspSessionStore | Map<string, ZspSessionRecord>
): Promise<void> {
  if (sessionStore instanceof Map) {
    const session = sessionStore.get(sessionId);
    if (session) {
      session.revoked = true;
    }
  } else {
    await sessionStore.revokeSession(sessionId);
  }
}

/**
 * Validates Zero Standing Privilege (ZSP) JIT credential claims against a session store.
 * Operates fail-closed: if the session does not exist, is expired, has an invalid TTL,
 * fails cryptographic attestation, or has a scope/context mismatch, access is denied
 * and expired sessions are automatically revoked.
 */
export async function validateZspJitCredentials(
  claim: JitCredentialClaim,
  sessionStore: ZspSessionStore | Map<string, ZspSessionRecord>,
  currentTimeMs: number = Date.now()
): Promise<ZspValidationResult> {
  // 1. Policy check: requested TTL must not exceed max allowed policy (5 minutes / 300,000ms)
  if (claim.credentialTtlMs !== undefined) {
    if (claim.credentialTtlMs <= 0 || claim.credentialTtlMs > MAX_ALLOWED_ZSP_TTL_MS) {
      return {
        valid: false,
        reason: `Zero Standing Privilege: Requested credential TTL (${claim.credentialTtlMs}ms) violates policy: must be > 0 and <= ${MAX_ALLOWED_ZSP_TTL_MS}ms (5 minutes).`,
      };
    }
  }

  // 2. Cryptographic signature check if signature is provided
  if (claim.signature) {
    if (!claim.signingSecret) {
      return {
        valid: false,
        reason: 'Zero Standing Privilege: Cryptographic signature provided without signingSecret for verification',
      };
    }
    const serialized = serializeZspClaim(claim);
    const expectedSig = signZspClaim(serialized, claim.signingSecret);
    const sigBuf = Buffer.from(claim.signature, 'hex');
    const expBuf = Buffer.from(expectedSig, 'hex');

    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return {
        valid: false,
        reason: 'Zero Standing Privilege: Cryptographic signature verification failed (tampering detected)',
      };
    }
  }

  // 3. Session lookup helper
  const getSession = (id: string): Promise<ZspSessionRecord | undefined> | ZspSessionRecord | undefined => {
    if (sessionStore instanceof Map) {
      return sessionStore.get(id);
    }
    return sessionStore.getSession(id);
  };

  const session = await getSession(claim.sessionId);

  if (!session) {
    return {
      valid: false,
      reason: 'Zero Standing Privilege: JIT session does not exist',
    };
  }

  if (session.revoked) {
    return {
      valid: false,
      reason: 'Zero Standing Privilege: JIT session has been revoked',
    };
  }

  if (session.userId !== claim.userId || session.taskId !== claim.taskId) {
    return {
      valid: false,
      reason: 'Zero Standing Privilege: Contextual claim mismatch (userId/taskId)',
    };
  }

  if (isZspSessionExpired(session, currentTimeMs)) {
    await revokeZspSession(claim.sessionId, sessionStore);
    return {
      valid: false,
      reason: 'Zero Standing Privilege: Temporary credential expired',
      revocationEnforced: true,
    };
  }

  const hasAuthorizedScope = session.scopes.includes('*') || session.scopes.includes(claim.requiredScope);
  if (!hasAuthorizedScope) {
    return {
      valid: false,
      reason: `Zero Standing Privilege: Scope '${claim.requiredScope}' not authorized in session`,
    };
  }

  const remainingTtlSeconds = Math.max(0, Math.floor((session.expiresAt - currentTimeMs) / 1000));

  return {
    valid: true,
    remainingTtlSeconds,
  };
}
