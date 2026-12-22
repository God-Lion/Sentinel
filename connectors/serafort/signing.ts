/**
 * Canonical Request Signing & Fingerprinting for `serafort-mcp-sig-v1`.
 *
 * Signs: version, did:key, sha256(token), timestamp, nonce, method, path+query, sha256(body).
 * Enforces ±60 s clock skew (`SERAFORT_SIGNATURE_SKEW_MS`) and strict nonce formatting.
 *
 * IMPORTANT SECURITY BOUNDARY:
 * Client-side signing, skew, and fingerprint checks prevent accidental/malformed requests
 * before leaving Sentinel, but they are NOT a substitute for server-side enforcement.
 * Serafort's gateway remains the sole security authority for:
 *   - Redis `SET NX` nonce uniqueness (150 s TTL) + `noeviction`
 *   - Token-bound `proposalDigest` freshness
 *   - Passkey / Slack HITL approval verification & single-use consumption
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  SERAFORT_SIGNATURE_SKEW_MS,
  SERAFORT_SIGNATURE_VERSION,
  type SerafortSignedHeaders,
} from './schemas.js';

export interface CanonicalSigningInput {
  agentDid: string;
  token: string;
  timestampMs: number;
  nonce: string;
  method: string;
  /** Exact path + query string (e.g. "/api/v1/mcp/tools/call?tenant=arelis") */
  pathAndQuery: string;
  body: string;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateNonce(byteLength = 24): string {
  return randomBytes(byteLength).toString('base64url');
}

/**
 * Deterministic JSON serialization with recursively sorted object keys
 * so `callFingerprint` and `proposalDigest` are invariant to key insertion order.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Computes `sha256:<hex>` digest over a proposal or tool call. */
export function computeProposalDigest(proposal: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(proposal))}`;
}

/**
 * Computes the deterministic call fingerprint used to bind a `202` approval
 * to the exact tool name + arguments (excluding `_approvalId`).
 */
export function computeCallFingerprint(toolName: string, args: Record<string, unknown>): string {
  const sanitized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === '_approvalId') continue;
    sanitized[k] = v;
  }
  return `sha256:${sha256Hex(canonicalJson({ tool: toolName, args: sanitized }))}`;
}

/**
 * Builds the canonical newline-delimited signing payload for `serafort-mcp-sig-v1`.
 */
export function buildCanonicalSigningPayload(input: CanonicalSigningInput): string {
  return [
    SERAFORT_SIGNATURE_VERSION,
    input.agentDid,
    sha256Hex(input.token),
    String(input.timestampMs),
    input.nonce,
    input.method.toUpperCase(),
    input.pathAndQuery,
    sha256Hex(input.body),
  ].join('\n');
}

/**
 * Signs a canonical request payload using HMAC-SHA256 keyed by the credential's signing secret,
 * returning the prefixed `serafort-mcp-sig-v1:<base64url>` header value.
 */
export function signCanonicalPayload(payload: string, signingSecret: string): string {
  const mac = createHmac('sha256', signingSecret).update(payload, 'utf8').digest('base64url');
  return `${SERAFORT_SIGNATURE_VERSION}:${mac}`;
}

/**
 * Builds the complete set of signed headers for a Serafort connector request.
 */
export function buildSignedHeaders(params: {
  token: string;
  agentDid: string;
  signingSecret: string;
  tenantId: string;
  method: string;
  pathAndQuery: string;
  body?: string;
  timestampMs?: number;
  nonce?: string;
  pipelineClientTag?: string;
}): SerafortSignedHeaders {
  const timestampMs = params.timestampMs ?? Date.now();
  const nonce = params.nonce ?? generateNonce();
  const body = params.body ?? '';
  const payload = buildCanonicalSigningPayload({
    agentDid: params.agentDid,
    token: params.token,
    timestampMs,
    nonce,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    body,
  });

  const headers: SerafortSignedHeaders = {
    Authorization: `Bearer ${params.token}`,
    'x-serafort-timestamp': String(timestampMs),
    'x-serafort-nonce': nonce,
    'x-serafort-signature': signCanonicalPayload(payload, params.signingSecret),
    'X-Tenant-Id': params.tenantId,
  };
  if (params.pipelineClientTag) {
    headers['x-pipeline-client'] = params.pipelineClientTag;
  }
  return headers;
}

/**
 * Verifies a `serafort-mcp-sig-v1` signature, clock skew (±60 s), and optional nonce replay store.
 * Useful for both connector self-tests and gateway-side verification.
 */
export function verifySignedRequest(params: {
  headers: Record<string, string | undefined>;
  expectedToken: string;
  expectedAgentDid: string;
  signingSecret: string;
  method: string;
  pathAndQuery: string;
  body?: string;
  nowMs?: number;
  maxSkewMs?: number;
  seenNonces?: Set<string>;
}): { ok: boolean; error?: string } {
  const nowMs = params.nowMs ?? Date.now();
  const maxSkewMs = params.maxSkewMs ?? SERAFORT_SIGNATURE_SKEW_MS;

  const auth = params.headers['Authorization'] ?? params.headers['authorization'];
  const tsRaw = params.headers['x-serafort-timestamp'];
  const nonce = params.headers['x-serafort-nonce'];
  const sig = params.headers['x-serafort-signature'];

  if (!auth || auth !== `Bearer ${params.expectedToken}`) {
    return { ok: false, error: 'Unauthorized: token mismatch' };
  }
  if (!tsRaw || !/^\d{13}$/.test(tsRaw)) {
    return { ok: false, error: 'Invalid x-serafort-timestamp' };
  }
  const ts = Number(tsRaw);
  if (Math.abs(nowMs - ts) > maxSkewMs) {
    return { ok: false, error: `Clock skew exceeded (${Math.abs(nowMs - ts)}ms > ${maxSkewMs}ms)` };
  }
  if (!nonce || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) {
    return { ok: false, error: 'Invalid x-serafort-nonce format' };
  }
  if (params.seenNonces?.has(nonce)) {
    return { ok: false, error: 'Replay detected: nonce already used' };
  }
  if (!sig) {
    return { ok: false, error: 'Missing x-serafort-signature' };
  }

  const expectedPayload = buildCanonicalSigningPayload({
    agentDid: params.expectedAgentDid,
    token: params.expectedToken,
    timestampMs: ts,
    nonce,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    body: params.body ?? '',
  });
  const expectedSig = signCanonicalPayload(expectedPayload, params.signingSecret);

  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, error: 'Signature verification failed' };
  }

  params.seenNonces?.add(nonce);
  return { ok: true };
}

/**
 * Shared golden contract test vector for cross-repo verification between
 * Sentinel (`connectors/serafort/signing.ts`) and Serafort's gateway (`serafort-auth-service`).
 * Both sides must produce identical canonical payload, signature, proposalDigest, and callFingerprint.
 */
export const SERAFORT_CONTRACT_VECTORS = (() => {
  const input: CanonicalSigningInput = {
    agentDid: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
    token: 'sft_agt_ro_golden_vector_token_001',
    timestampMs: 1_797_974_400_000,
    nonce: 'golden_nonce_0123456789abcdef',
    method: 'POST',
    pathAndQuery: '/api/v1/mcp/tools/call?tenant=arelis',
    body: '{"args":{"windowDays":14},"tool":"policy.simulate_blast_radius"}',
  };
  const signingSecret = 'golden-vector-signing-secret-0123456789';
  const canonicalPayload = buildCanonicalSigningPayload(input);
  const signature = signCanonicalPayload(canonicalPayload, signingSecret);
  const proposal = { zKey: 2, aKey: 1, nested: { b: true, a: false } };
  const proposalDigest = computeProposalDigest(proposal);
  const callFingerprint = computeCallFingerprint('policy.apply_prod', {
    policyId: 'pol_1',
    proposal,
    _approvalId: 'apr_ignored_in_fingerprint',
  });
  return {
    input,
    signingSecret,
    canonicalPayload,
    signature,
    proposal,
    proposalDigest,
    callFingerprint,
  } as const;
})();
