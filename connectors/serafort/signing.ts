/**
 * Canonical Ed25519 `did:key` Request Signing & Fingerprinting for `serafort-mcp-sig-v1`.
 *
 * Byte-for-byte parity with:
 *   - `SeraFort/serafort-auth-service/packages/agent-service/src/services/agents/request_signature.ts`
 *   - `SeraFort/serafort-auth-service/packages/agent-service/src/services/agents/canonical_json.ts`
 *   - `SeraFort/serafort-auth-service/packages/mcp-server/src/signing.mjs`
 *
 * Message format (8 newline-delimited fields):
 *   serafort-mcp-sig-v1\n<did>\n<sha256hex(rawToken)>\n<timestampMs>\n<nonce>\n<METHOD>\n<pathAndQuery>\n<sha256hex(canonical(body ?? {}))>
 *
 * IMPORTANT SECURITY BOUNDARY:
 * Client-side signing, skew, and fingerprint checks prevent accidental/malformed requests
 * before leaving Sentinel, but they are NOT a substitute for server-side enforcement.
 * Serafort's gateway remains the sole security authority for:
 *   - Redis `SET NX` nonce uniqueness (150 s TTL) + `noeviction`
 *   - Token-bound `proposalDigest` freshness
 *   - Passkey / Slack HITL approval verification & single-use consumption
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import {
  SERAFORT_SIGNATURE_SKEW_MS,
  SERAFORT_SIGNATURE_VERSION,
  type Ed25519PrivateJwk,
  type SerafortSignedHeaders,
} from './schemas.js';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const DID_KEY_PREFIX = 'did:key:z';
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/;
const TIMESTAMP_RE = /^\d{10,16}$/;

export interface Ed25519PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
}

export interface CanonicalSigningInput {
  agentDid: string;
  token: string;
  timestampMs: number | string;
  nonce: string;
  method: string;
  /** Exact path + query string (e.g. "/api/v1/mcp/tools/call?tenant=arelis") */
  pathAndQuery: string;
  /** Request body object (or undefined for GET/empty body -> canonicalized as `{}`). */
  body?: unknown;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateNonce(byteLength = 24): string {
  return randomBytes(byteLength).toString('base64url');
}

function base58btcDecode(text: string): Uint8Array | null {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === '1') zeros++;
  let n = 0n;
  for (const ch of text) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
}

/** Decodes an Ed25519 `did:key:z...` into its OKP Ed25519 public JWK, or null if malformed. */
export function ed25519JwkFromDidKey(did: unknown): Ed25519PublicJwk | null {
  if (typeof did !== 'string' || did.length > 100 || !did.startsWith(DID_KEY_PREFIX)) return null;
  const bytes = base58btcDecode(did.slice(DID_KEY_PREFIX.length));
  if (!bytes || bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 0x01) return null;
  return { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(bytes.slice(2)).toString('base64url') };
}

/** Encodes a raw 32-byte Ed25519 public key into a `did:key:z...` identifier. */
export function didKeyFromEd25519PublicKey(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error('An Ed25519 public key must be 32 bytes.');
  const bytes = Uint8Array.from([0xed, 0x01, ...publicKey]);
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = BASE58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return DID_KEY_PREFIX + out;
}

/**
 * Deterministic canonical JSON matching `agent-service/.../canonical_json.ts` and `mcp-server/src/canonical.mjs`:
 * - Recursive object key sort (UTF-16 codepoint order)
 * - `undefined` object properties omitted
 * - `undefined` array elements normalized to `null`
 */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, val]) => val !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, val]) => [k, walk(val)])
      );
    }
    return v ?? null;
  };
  return JSON.stringify(walk(value));
}

/** Computes raw lowercase 64-char SHA-256 hex over a canonicalized proposal (matches gateway `digest()`). */
export function computeProposalDigest(proposal: unknown): string {
  return sha256Hex(canonicalJson(proposal));
}

/**
 * Computes the deterministic raw lowercase 64-char SHA-256 call fingerprint
 * binding a `202` approval to the exact tool name + arguments (excluding `_approvalId`).
 */
export function computeCallFingerprint(toolName: string, args: Record<string, unknown>): string {
  const sanitized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === '_approvalId') continue;
    sanitized[k] = v;
  }
  return sha256Hex(canonicalJson({ tool: toolName, args: sanitized }));
}

/**
 * Builds the 8-field newline-delimited canonical signing message for `serafort-mcp-sig-v1`.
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
    sha256Hex(canonicalJson(input.body ?? {})),
  ].join('\n');
}

/**
 * Signs a canonical request message using the agent's Ed25519 private JWK,
 * returning the 86-char base64url signature matching `x-serafort-signature`.
 */
export function signCanonicalPayload(payload: string, privateJwk: Ed25519PrivateJwk): string {
  const key = createPrivateKey({ key: privateJwk, format: 'jwk' });
  return sign(null, Buffer.from(payload, 'utf8'), key).toString('base64url');
}

/**
 * Builds the complete set of Ed25519-signed headers for a Serafort connector request.
 */
export function buildSignedHeaders(params: {
  token: string;
  agentDid: string;
  privateJwk: Ed25519PrivateJwk;
  tenantId: string;
  method: string;
  pathAndQuery: string;
  body?: unknown;
  timestampMs?: number;
  nonce?: string;
  pipelineClientTag?: string;
}): SerafortSignedHeaders {
  const timestampMs = params.timestampMs ?? Date.now();
  const nonce = params.nonce ?? generateNonce();
  const payload = buildCanonicalSigningPayload({
    agentDid: params.agentDid,
    token: params.token,
    timestampMs,
    nonce,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    body: params.body ?? {},
  });

  const headers: SerafortSignedHeaders = {
    Authorization: `Bearer ${params.token}`,
    'x-serafort-timestamp': String(timestampMs),
    'x-serafort-nonce': nonce,
    'x-serafort-signature': signCanonicalPayload(payload, params.privateJwk),
    'X-Tenant-Id': params.tenantId,
  };
  if (params.pipelineClientTag) {
    headers['x-pipeline-client'] = params.pipelineClientTag;
  }
  return headers;
}

/**
 * Verifies an Ed25519 `serafort-mcp-sig-v1` signature against `expectedAgentDid`,
 * enforcing ±60 s clock skew (`abs(now - ts) > maxSkewMs` fails; `== maxSkewMs` passes)
 * and optional in-memory nonce replay tracking (for unit/contract testing).
 */
export function verifySignedRequest(params: {
  headers: Record<string, string | undefined>;
  expectedToken: string;
  expectedAgentDid: string;
  method: string;
  pathAndQuery: string;
  body?: unknown;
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
  const jwk = ed25519JwkFromDidKey(params.expectedAgentDid);
  if (!jwk) {
    return { ok: false, error: 'Invalid Ed25519 did:key' };
  }
  if (!tsRaw || !TIMESTAMP_RE.test(tsRaw)) {
    return { ok: false, error: 'Invalid x-serafort-timestamp' };
  }
  const ts = Number(tsRaw);
  if (Math.abs(nowMs - ts) > maxSkewMs) {
    return { ok: false, error: `Clock skew exceeded (${Math.abs(nowMs - ts)}ms > ${maxSkewMs}ms)` };
  }
  if (!nonce || !NONCE_RE.test(nonce)) {
    return { ok: false, error: 'Invalid x-serafort-nonce format' };
  }
  if (params.seenNonces?.has(nonce)) {
    return { ok: false, error: 'Replay detected: nonce already used' };
  }
  if (!sig || !SIGNATURE_RE.test(sig)) {
    return { ok: false, error: 'Invalid x-serafort-signature format' };
  }

  const expectedPayload = buildCanonicalSigningPayload({
    agentDid: params.expectedAgentDid,
    token: params.expectedToken,
    timestampMs: tsRaw,
    nonce,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    body: params.body ?? {},
  });

  const valid = verify(
    null,
    Buffer.from(expectedPayload, 'utf8'),
    createPublicKey({ key: jwk, format: 'jwk' }),
    Buffer.from(sig, 'base64url')
  );
  if (!valid) {
    return { ok: false, error: 'Signature verification failed' };
  }

  params.seenNonces?.add(nonce);
  return { ok: true };
}
