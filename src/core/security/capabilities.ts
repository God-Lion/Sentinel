/**
 * Attenuated Capability-Based Agent Permissions (JIT) & WebAuthn/Passkey Step-Up Gate.
 *
 * Extends TAT v2 HMAC sealing (`seal.ts`) and JIT TTL enforcement (`jitCredentials.ts`)
 * so every spawned subagent receives a cryptographically signed, monotonically attenuated
 * capability token scoping: filesystem globs, egress domains, read/write mode, token budget,
 * and TTL. High-risk actions require a fresh WebAuthn/passkey step-up assertion.
 */
import { createHmac, randomBytes, timingSafeEqual, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { posix as pathPosix } from 'node:path';
import { MAX_ALLOWED_JIT_TTL_MS } from './jitCredentials.js';

export const CAPABILITY_VERSION = 2;

export type CapabilityMode = 'read' | 'write';

export type HighRiskAction = 'git_push' | 'external_spend' | 'secret_access' | 'prod_mutation';

export const HIGH_RISK_ACTIONS: ReadonlySet<HighRiskAction> = new Set([
  'git_push',
  'external_spend',
  'secret_access',
  'prod_mutation',
]);

export interface CapabilityClaims {
  v: typeof CAPABILITY_VERSION;
  tokenId: string;
  parentTokenId?: string;
  agentId: string;
  fsGlobs: string[];
  egressDomains: string[];
  mode: CapabilityMode;
  maxTokens: number;
  issuedAt: number;
  expiresAt: number;
  stepUpVerifiedAt?: number;
}

export interface SignedCapabilityToken extends CapabilityClaims {
  signature: string;
}

export interface CapabilityIssueInput {
  agentId: string;
  fsGlobs: string[];
  egressDomains: string[];
  mode: CapabilityMode;
  maxTokens: number;
  ttlMs?: number;
  nowMs?: number;
  stepUpVerifiedAt?: number;
}

export interface CapabilityActionRequest {
  kind: 'fs_read' | 'fs_write' | 'egress' | HighRiskAction;
  path?: string;
  domain?: string;
  tokensRequested?: number;
  nowMs?: number;
  stepUpMaxAgeMs?: number;
}

export type CapabilityCheckResult =
  | { ok: true; remainingTtlMs: number }
  | {
      ok: false;
      code:
        | 'INVALID_SIGNATURE'
        | 'EXPIRED'
        | 'TTL_EXCEEDS_POLICY'
        | 'MODE_DENIED'
        | 'PATH_DENIED'
        | 'DOMAIN_DENIED'
        | 'BUDGET_EXCEEDED'
        | 'STEP_UP_REQUIRED';
      error: string;
    };

function canonicalCapability(c: CapabilityClaims): string {
  return JSON.stringify({
    v: c.v,
    tokenId: c.tokenId,
    parentTokenId: c.parentTokenId ?? '',
    agentId: c.agentId,
    fsGlobs: [...c.fsGlobs].sort(),
    egressDomains: [...c.egressDomains].map((d) => d.toLowerCase()).sort(),
    mode: c.mode,
    maxTokens: c.maxTokens,
    issuedAt: c.issuedAt,
    expiresAt: c.expiresAt,
    stepUpVerifiedAt: c.stepUpVerifiedAt ?? 0,
  });
}

function signClaims(claims: CapabilityClaims, secret: string): string {
  return createHmac('sha256', secret).update(canonicalCapability(claims)).digest('hex');
}

function verifySignature(token: SignedCapabilityToken, secret: string): boolean {
  if (!token.signature) return false;
  const expected = signClaims(token, secret);
  const a = Buffer.from(token.signature, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Matches a normalized POSIX-style path against a simple glob (`*`, `**`, `?`). Rejects `..` escapes. */
export function matchGlob(pattern: string, targetPath: string): boolean {
  const normPat = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const rawPath = targetPath.replace(/\\/g, '/');
  const normPath = pathPosix.normalize(rawPath).replace(/^\.\//, '');
  if (!normPat.startsWith('/') && (normPath === '..' || normPath.startsWith('../') || normPath.startsWith('/'))) {
    return false;
  }
  const regexStr = normPat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${regexStr}$`).test(normPath);
}

/** Conservative check ensuring `childGlob` cannot widen `parentGlob`. */
function isGlobSubsetOf(childGlob: string, parentGlob: string): boolean {
  if (parentGlob === childGlob) return true;
  const c = childGlob.replace(/\\/g, '/').replace(/^\.\//, '');
  const p = parentGlob.replace(/\\/g, '/').replace(/^\.\//, '');
  if (c === p) return true;
  if (c.split('/').includes('..')) return false;
  if (c.includes('**') && !p.includes('**')) return false;
  if ((c.includes('*') || c.includes('?')) && !p.includes('*') && !p.includes('?')) return false;
  const probes: Array<[string, string, string]> = [
    ['a/b', 'x', 'x'],
    ['a/b/c/d', 'foo_bar', 'z'],
    ['', '0', '9'],
  ];
  return probes.every(([ds, st, q]) =>
    matchGlob(p, c.replace(/\*\*/g, ds).replace(/\*/g, st).replace(/\?/g, q))
  );
}

/** Issues a root signed JIT capability token (TTL strictly <= MAX_ALLOWED_JIT_TTL_MS). */
export function issueCapabilityToken(input: CapabilityIssueInput, secret: string): SignedCapabilityToken {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? MAX_ALLOWED_JIT_TTL_MS;
  if (ttlMs <= 0 || ttlMs > MAX_ALLOWED_JIT_TTL_MS) {
    throw new Error(`Capability TTL (${ttlMs}ms) must be > 0 and <= ${MAX_ALLOWED_JIT_TTL_MS}ms`);
  }
  const claims: CapabilityClaims = {
    v: CAPABILITY_VERSION,
    tokenId: `cap_${randomBytes(12).toString('hex')}`,
    agentId: input.agentId,
    fsGlobs: [...new Set(input.fsGlobs)],
    egressDomains: [...new Set(input.egressDomains.map((d) => d.toLowerCase()))],
    mode: input.mode,
    maxTokens: Math.max(0, Math.floor(input.maxTokens)),
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
    ...(input.stepUpVerifiedAt !== undefined ? { stepUpVerifiedAt: input.stepUpVerifiedAt } : {}),
  };
  return { ...claims, signature: signClaims(claims, secret) };
}

/**
 * Monotonically attenuates a parent capability token for a child subagent.
 * A child can NEVER widen fsGlobs, add egress domains, escalate `read` -> `write`,
 * increase `maxTokens`, or extend `expiresAt` past the parent.
 */
export function attenuateCapabilityToken(
  parent: SignedCapabilityToken,
  child: {
    agentId: string;
    fsGlobs?: string[];
    egressDomains?: string[];
    mode?: CapabilityMode;
    maxTokens?: number;
    ttlMs?: number;
    nowMs?: number;
  },
  secret: string
): SignedCapabilityToken {
  if (!verifySignature(parent, secret)) {
    throw new Error('Cannot attenuate capability token with invalid parent signature');
  }
  const nowMs = child.nowMs ?? Date.now();
  if (nowMs >= parent.expiresAt) {
    throw new Error('Cannot attenuate an expired parent capability token');
  }

  // Mode can only stay same or drop from write -> read
  if (parent.mode === 'read' && child.mode === 'write') {
    throw new Error('Capability attenuation violation: cannot escalate mode from read to write');
  }
  const mode: CapabilityMode = child.mode ?? parent.mode;

  // Domains must be a subset of parent egressDomains
  const parentDomains = new Set(parent.egressDomains.map((d) => d.toLowerCase()));
  const requestedDomains = (child.egressDomains ?? parent.egressDomains).map((d) => d.toLowerCase());
  for (const d of requestedDomains) {
    if (!parentDomains.has(d)) {
      throw new Error(`Capability attenuation violation: domain "${d}" is not allowed by parent token`);
    }
  }

  // Every child glob must be conservatively proven a subset of at least one parent glob
  const requestedGlobs = child.fsGlobs ?? parent.fsGlobs;
  for (const g of requestedGlobs) {
    if (!parent.fsGlobs.some((pg) => isGlobSubsetOf(g, pg))) {
      throw new Error(`Capability attenuation violation: glob "${g}" widens parent fsGlobs`);
    }
  }

  const maxTokens = Math.min(parent.maxTokens, Math.max(0, Math.floor(child.maxTokens ?? parent.maxTokens)));
  const requestedExp = child.ttlMs !== undefined ? nowMs + child.ttlMs : parent.expiresAt;
  const expiresAt = Math.min(parent.expiresAt, requestedExp);
  if (expiresAt <= nowMs) {
    throw new Error('Attenuated capability token has non-positive remaining TTL');
  }

  const claims: CapabilityClaims = {
    v: CAPABILITY_VERSION,
    tokenId: `cap_${randomBytes(12).toString('hex')}`,
    parentTokenId: parent.tokenId,
    agentId: child.agentId,
    fsGlobs: [...new Set(requestedGlobs)],
    egressDomains: [...new Set(requestedDomains)],
    mode,
    maxTokens,
    issuedAt: nowMs,
    expiresAt,
    // Step-up approval is NEVER inherited by spawned subagents
  };
  return { ...claims, signature: signClaims(claims, secret) };
}

/** Verifies whether a signed capability token authorizes the requested action. */
export function verifyCapabilityAction(
  token: SignedCapabilityToken,
  req: CapabilityActionRequest,
  secret: string
): CapabilityCheckResult {
  const nowMs = req.nowMs ?? Date.now();
  if (!verifySignature(token, secret)) {
    return { ok: false, code: 'INVALID_SIGNATURE', error: 'Capability token signature verification failed' };
  }
  if (token.expiresAt - token.issuedAt > MAX_ALLOWED_JIT_TTL_MS) {
    return { ok: false, code: 'TTL_EXCEEDS_POLICY', error: 'Capability token TTL exceeds policy limit' };
  }
  if (nowMs >= token.expiresAt) {
    return { ok: false, code: 'EXPIRED', error: 'Capability token has expired' };
  }
  if (req.tokensRequested !== undefined && req.tokensRequested > token.maxTokens) {
    return {
      ok: false,
      code: 'BUDGET_EXCEEDED',
      error: `Requested token budget (${req.tokensRequested}) exceeds capability limit (${token.maxTokens})`,
    };
  }
  if (req.kind === 'fs_write' && token.mode !== 'write') {
    return { ok: false, code: 'MODE_DENIED', error: 'Capability token is read-only' };
  }
  if (req.kind === 'fs_read' || req.kind === 'fs_write') {
    if (!req.path || !req.path.trim()) {
      return { ok: false, code: 'PATH_DENIED', error: `Capability check for "${req.kind}" requires a non-empty path` };
    }
    if (!token.fsGlobs.some((g) => matchGlob(g, req.path!))) {
      return { ok: false, code: 'PATH_DENIED', error: `Path "${req.path}" is outside allowed capability globs` };
    }
  }
  if (req.kind === 'egress') {
    if (!req.domain || !req.domain.trim()) {
      return { ok: false, code: 'DOMAIN_DENIED', error: 'Capability check for "egress" requires a non-empty domain' };
    }
    const dom = req.domain.toLowerCase();
    if (!token.egressDomains.includes(dom)) {
      return { ok: false, code: 'DOMAIN_DENIED', error: `Egress domain "${dom}" is not allowlisted` };
    }
  }
  if (HIGH_RISK_ACTIONS.has(req.kind as HighRiskAction)) {
    const maxAge = req.stepUpMaxAgeMs ?? 60_000;
    if (!token.stepUpVerifiedAt || nowMs - token.stepUpVerifiedAt > maxAge) {
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        error: `High-risk action "${req.kind}" requires a fresh WebAuthn/passkey step-up verification`,
      };
    }
  }

  return { ok: true, remainingTtlMs: token.expiresAt - nowMs };
}

/**
 * Single-use WebAuthn / Passkey Step-Up Challenge Gate for high-risk actions.
 * Issues short-lived cryptographic challenges and verifies Ed25519/ES256 passkey assertions.
 */
export class WebAuthnStepUpGate {
  private readonly challenges = new Map<string, { action: HighRiskAction; expiresAt: number }>();

  issueChallenge(action: HighRiskAction, ttlMs = 60_000, nowMs = Date.now()): { challenge: string; expiresAt: number } {
    for (const [key, entry] of this.challenges) {
      if (nowMs > entry.expiresAt) this.challenges.delete(key);
    }
    if (this.challenges.size >= 1000) {
      const oldest = this.challenges.keys().next().value;
      if (oldest !== undefined) this.challenges.delete(oldest);
    }
    const challenge = randomBytes(32).toString('base64url');
    const expiresAt = nowMs + ttlMs;
    this.challenges.set(challenge, { action, expiresAt });
    return { challenge, expiresAt };
  }

  verifyAssertion(params: {
    challenge: string;
    action: HighRiskAction;
    signature: Buffer | Uint8Array;
    publicKey: KeyObject;
    nowMs?: number;
  }): { ok: boolean; verifiedAt?: number; error?: string } {
    const nowMs = params.nowMs ?? Date.now();
    const record = this.challenges.get(params.challenge);
    if (!record) return { ok: false, error: 'Unknown or already consumed step-up challenge' };
    this.challenges.delete(params.challenge); // single-use
    if (nowMs > record.expiresAt) return { ok: false, error: 'Step-up challenge expired' };
    if (record.action !== params.action) return { ok: false, error: 'Step-up challenge action mismatch' };

    const signedData = Buffer.from(`${params.action}:${params.challenge}`, 'utf8');
    const valid = cryptoVerify(null, signedData, params.publicKey, params.signature);
    if (!valid) return { ok: false, error: 'Invalid passkey step-up signature' };
    return { ok: true, verifiedAt: nowMs };
  }
}
