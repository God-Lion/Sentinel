#!/usr/bin/env tsx
/**
 * CI Contract Verification Gate for External Connectors & `serafort-mcp-sig-v1`.
 *
 * Verifies:
 * 1. Byte-for-byte parity against `connectors/serafort/serafort-contract-vectors.json`:
 *    - `did:key` <-> Ed25519 public JWK decoding
 *    - `tokenHash`, `bodyCanonical`, `bodyHash`, `canonicalMessage`, `signatureBase64Url`
 *    - Positive skew boundaries (±60,000 ms)
 *    - All stateless negative tamper vectors
 *    - Stateful nonce replay rejection
 *    - Digest vectors (`proposalCanonical`, `proposalDigestHex`, `callFingerprintHex`)
 * 2. Every `connectors/<id>/connector.manifest.json` validates against Connector ABI v1.0.0.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONNECTOR_ABI_VERSION, validateConnectorManifest } from '../connectors/sdk/index.js';
import {
  buildCanonicalSigningPayload,
  buildSignedHeaders,
  canonicalJson,
  computeCallFingerprint,
  computeProposalDigest,
  ed25519JwkFromDidKey,
  sha256Hex,
  signCanonicalPayload,
  verifySignedRequest,
} from '../connectors/serafort/signing.js';

const ROOT = process.cwd();
const VECTORS_PATH = resolve(ROOT, 'connectors/serafort/serafort-contract-vectors.json');
const CONNECTORS_DIR = resolve(ROOT, 'connectors');
const RESERVED_DIRS = new Set(['sdk', 'marketplace', 'node_modules', 'dist']);

function verifySerafortVectors(): { positive: number; negative: number; boundaries: number } {
  const vectors = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'));
  const { input, publicJwk, privateJwk, expected, positiveSkewBoundary, negativeStateless } =
    vectors.signing;

  // 1. did:key <-> publicJwk parity
  assert.deepEqual(ed25519JwkFromDidKey(input.agentDid), publicJwk, 'did:key JWK mismatch');

  // 2. Canonical digests & signature
  assert.equal(sha256Hex(input.rawToken), input.tokenHash, 'tokenHash mismatch');
  assert.equal(canonicalJson(input.body), expected.bodyCanonical, 'bodyCanonical mismatch');
  assert.equal(sha256Hex(canonicalJson(input.body)), expected.bodyHash, 'bodyHash mismatch');

  const canonicalMsg = buildCanonicalSigningPayload({
    agentDid: input.agentDid,
    token: input.rawToken,
    timestampMs: input.timestampMs,
    nonce: input.nonce,
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    body: input.body,
  });
  assert.equal(canonicalMsg, expected.canonicalMessage, 'canonicalMessage mismatch');

  const signature = signCanonicalPayload(canonicalMsg, privateJwk);
  assert.equal(signature, expected.signatureBase64Url, 'signatureBase64Url mismatch');

  const baseHeaders = buildSignedHeaders({
    token: input.rawToken,
    agentDid: input.agentDid,
    privateJwk,
    tenantId: 'arelis',
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    body: input.body,
    timestampMs: input.timestampMs,
    nonce: input.nonce,
  });
  assert.equal(
    baseHeaders['x-serafort-signature'],
    expected.signatureBase64Url,
    'buildSignedHeaders signature mismatch'
  );

  const ok = verifySignedRequest({
    headers: baseHeaders,
    expectedToken: input.rawToken,
    expectedAgentDid: input.agentDid,
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    body: input.body,
    nowMs: input.timestampMs,
  });
  assert.equal(ok.ok, true, `golden vector verification failed: ${ok.error}`);

  // 3. Positive skew boundaries (±60,000 ms)
  for (const boundary of positiveSkewBoundary) {
    const bMsg = buildCanonicalSigningPayload({
      agentDid: input.agentDid,
      token: input.rawToken,
      timestampMs: boundary.timestampMs,
      nonce: input.nonce,
      method: input.method,
      pathAndQuery: input.pathAndQuery,
      body: input.body,
    });
    assert.equal(bMsg, boundary.canonicalMessage, `boundary "${boundary.name}" canonical mismatch`);
    const bSig = signCanonicalPayload(bMsg, privateJwk);
    assert.equal(bSig, boundary.signatureBase64Url, `boundary "${boundary.name}" signature mismatch`);

    const bVerify = verifySignedRequest({
      headers: {
        ...baseHeaders,
        'x-serafort-timestamp': String(boundary.timestampMs),
        'x-serafort-signature': bSig,
      },
      expectedToken: input.rawToken,
      expectedAgentDid: input.agentDid,
      method: input.method,
      pathAndQuery: input.pathAndQuery,
      body: input.body,
      nowMs: boundary.nowMs,
    });
    assert.equal(bVerify.ok, true, `boundary "${boundary.name}" failed: ${bVerify.error}`);
  }

  // 4. Stateless negative vectors
  for (const neg of negativeStateless) {
    const m = neg.mutate;
    const headers = {
      ...baseHeaders,
      ...(m.timestampMs !== undefined ? { 'x-serafort-timestamp': String(m.timestampMs) } : {}),
      ...(m.nonce !== undefined ? { 'x-serafort-nonce': m.nonce } : {}),
      ...(m.signatureBase64Url !== undefined ? { 'x-serafort-signature': m.signatureBase64Url } : {}),
    };
    const res = verifySignedRequest({
      headers,
      expectedToken: m.rawToken ?? input.rawToken,
      expectedAgentDid: m.agentDid ?? input.agentDid,
      method: m.method ?? input.method,
      pathAndQuery: m.pathAndQuery ?? input.pathAndQuery,
      body: m.body ?? input.body,
      nowMs: m.nowMs ?? input.timestampMs,
    });
    assert.equal(res.ok, false, `negative vector "${neg.name}" unexpectedly passed`);
  }

  // 5. Stateful nonce replay rejection
  const seenNonces = new Set<string>();
  const first = verifySignedRequest({
    headers: baseHeaders,
    expectedToken: input.rawToken,
    expectedAgentDid: input.agentDid,
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    body: input.body,
    nowMs: input.timestampMs,
    seenNonces,
  });
  assert.equal(first.ok, true, `initial replay check failed: ${first.error}`);
  const replay = verifySignedRequest({
    headers: baseHeaders,
    expectedToken: input.rawToken,
    expectedAgentDid: input.agentDid,
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    body: input.body,
    nowMs: input.timestampMs,
    seenNonces,
  });
  assert.equal(replay.ok, false, 'nonce replay unexpectedly passed');

  // 6. Digest vectors
  assert.equal(
    canonicalJson(vectors.digests.proposal),
    vectors.digests.proposalCanonical,
    'proposalCanonical mismatch'
  );
  assert.equal(
    computeProposalDigest(vectors.digests.proposal),
    vectors.digests.proposalDigestHex,
    'proposalDigestHex mismatch'
  );
  assert.equal(
    computeCallFingerprint(
      vectors.digests.callFingerprintInput.tool,
      vectors.digests.callFingerprintInput.args
    ),
    vectors.digests.callFingerprintHex,
    'callFingerprintHex mismatch'
  );

  return {
    positive: 1,
    boundaries: positiveSkewBoundary.length,
    negative: negativeStateless.length + 1,
  };
}

function verifyConnectorManifests(): string[] {
  const verified: string[] = [];
  for (const entry of readdirSync(CONNECTORS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || RESERVED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
      continue;
    }
    const manifestPath = join(CONNECTORS_DIR, entry.name, 'connector.manifest.json');
    if (!existsSync(manifestPath)) continue;
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const result = validateConnectorManifest(raw);
    assert.equal(
      result.valid,
      true,
      `Invalid connector manifest ${manifestPath}: ${result.errors.join('; ')}`
    );
    assert.equal(
      result.manifest!.abiVersion,
      CONNECTOR_ABI_VERSION,
      `Manifest ${manifestPath} abiVersion mismatch`
    );
    verified.push(`${result.manifest!.id}@${result.manifest!.version} (${result.manifest!.trustTier})`);
  }
  assert.ok(verified.length > 0, 'No connector manifests discovered under connectors/');
  return verified.sort();
}

function main(): void {
  const vectorStats = verifySerafortVectors();
  const manifests = verifyConnectorManifests();
  console.log(
    `[verify_serafort_contracts] OK: serafort-mcp-sig-v1 ` +
      `(positive=${vectorStats.positive}, boundaries=${vectorStats.boundaries}, negative=${vectorStats.negative})`
  );
  console.log(
    `[verify_serafort_contracts] OK: ${manifests.length} connector manifest(s) validated against ABI ${CONNECTOR_ABI_VERSION}: ${manifests.join(', ')}`
  );
}

main();
