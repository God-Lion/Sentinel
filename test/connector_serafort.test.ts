import { describe, it, expect } from 'vitest';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConnectorMarketplace } from '../connectors/marketplace/index.js';
import {
  SERAFORT_JSON_SCHEMAS,
  SERAFORT_SIGNATURE_SKEW_MS,
  SerafortConnectorClient,
  ChangesetEnvelopeSchema,
  buildCanonicalSigningPayload,
  buildSignedHeaders,
  canonicalJson,
  computeCallFingerprint,
  computeProposalDigest,
  didKeyFromEd25519PublicKey,
  ed25519JwkFromDidKey,
  sha256Hex,
  signCanonicalPayload,
  verifySignedRequest,
  type Ed25519PrivateJwk,
  type ISerafortConnector,
  type SerafortConnectorConfig,
} from '../connectors/serafort/index.js';

function makeEd25519Identity(): { agentDid: string; privateJwk: Ed25519PrivateJwk } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }) as { x: string };
  const priv = privateKey.export({ format: 'jwk' }) as Ed25519PrivateJwk;
  const agentDid = didKeyFromEd25519PublicKey(Buffer.from(pub.x, 'base64url'));
  return { agentDid, privateJwk: priv };
}

const OBSERVER_ID = makeEd25519Identity();
const GATED_ID = makeEd25519Identity();

const OBSERVER_CRED = {
  token: 'sft_agt_ro_1234567890abcdef',
  agentDid: OBSERVER_ID.agentDid,
  privateJwk: OBSERVER_ID.privateJwk,
};

const GATED_CRED = {
  token: 'sft_agt_gated_fedcba0987654321',
  agentDid: GATED_ID.agentDid,
  privateJwk: GATED_ID.privateJwk,
};

const BASE_CONFIG: SerafortConnectorConfig = {
  baseUrl: 'http://127.0.0.1:4100',
  tenantId: 'arelis',
  observer: OBSERVER_CRED,
  gated: GATED_CRED,
  pipelineClientTag: 'sentinel-staging',
  maxClockSkewMs: SERAFORT_SIGNATURE_SKEW_MS,
  failClosed: true,
};

const VECTOR_PATH = resolve(process.cwd(), 'connectors/serafort/serafort-contract-vectors.json');
const CONTRACT_VECTORS = JSON.parse(readFileSync(VECTOR_PATH, 'utf8'));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Serafort External Connector Contract & Schemas (Ed25519 did:key)', () => {
  it('exports JSON Schemas for all Serafort contract artifacts', () => {
    expect(SERAFORT_JSON_SCHEMAS.connectorConfig).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.signedHeaders).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.changesetEnvelope).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.approvalAccepted202).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.containmentEvent).toMatchObject({ type: 'object' });
  });

  it('validates the deterministic ChangesetEnvelope schema with raw-hex proposalDigest', () => {
    const proposal = { allowlist: ['10.0.0.0/8'] };
    const digestHex = computeProposalDigest(proposal);
    expect(digestHex).toMatch(/^[a-f0-9]{64}$/);

    const envelope = ChangesetEnvelopeSchema.parse({
      connectorVersion: '1.0.0',
      tenantId: 'arelis',
      sentinelRunId: 'run_01JXYZ',
      sentinelTaskId: 'task_01JXYZ',
      changesetId: 'chg_01JXYZ',
      parentChangesetId: null,
      actor: {
        delegatorSub: 'usr_admin',
        agentDid: GATED_CRED.agentDid,
      },
      tier: 'tier-3',
      reversible: true,
      blastRadiusRef: {
        simulationId: 'sim_01JXYZ',
        proposalDigest: digestHex,
        windowDays: 14,
        approximate: true,
        expiresAt: '2026-12-22T22:00:00Z',
      },
      snapshotSummary: {
        entriesCount: 2,
        tables: ['auth_org_saml_connections', 'access_policies'],
        rollbackOrder: 'LIFO',
      },
    });
    expect(envelope.snapshotSummary?.rollbackOrder).toBe('LIFO');
  });

  it('matches serafort-contract-vectors.json byte-for-byte (positive, ±60s boundary, stateless negatives, and digests)', () => {
    const { input, publicJwk, privateJwk, expected, positiveSkewBoundary, negativeStateless } =
      CONTRACT_VECTORS.signing;

    // 1. did:key <-> publicJwk parity
    expect(ed25519JwkFromDidKey(input.agentDid)).toEqual(publicJwk);

    // 2. tokenHash, bodyCanonical, bodyHash, canonicalMessage, signatureBase64Url
    expect(sha256Hex(input.rawToken)).toBe(input.tokenHash);
    expect(canonicalJson(input.body)).toBe(expected.bodyCanonical);
    expect(sha256Hex(canonicalJson(input.body))).toBe(expected.bodyHash);

    const msg = buildCanonicalSigningPayload({
      agentDid: input.agentDid,
      token: input.rawToken,
      timestampMs: input.timestampMs,
      nonce: input.nonce,
      method: input.method,
      pathAndQuery: input.pathAndQuery,
      body: input.body,
    });
    expect(msg).toBe(expected.canonicalMessage);

    const sig = signCanonicalPayload(msg, privateJwk);
    expect(sig).toBe(expected.signatureBase64Url);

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
    expect(baseHeaders['x-serafort-signature']).toBe(expected.signatureBase64Url);

    const ok = verifySignedRequest({
      headers: baseHeaders,
      expectedToken: input.rawToken,
      expectedAgentDid: input.agentDid,
      method: input.method,
      pathAndQuery: input.pathAndQuery,
      body: input.body,
      nowMs: input.timestampMs,
    });
    expect(ok.ok).toBe(true);

    // 3. Positive skew boundary (±60000 ms == PASS)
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
      expect(bMsg).toBe(boundary.canonicalMessage);
      const bSig = signCanonicalPayload(bMsg, privateJwk);
      expect(bSig).toBe(boundary.signatureBase64Url);
      const res = verifySignedRequest({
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
      expect(res.ok, boundary.name).toBe(true);
    }

    // 4. All stateless negative vectors must fail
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
      expect(res.ok, `negative vector "${neg.name}" should fail`).toBe(false);
    }

    // 5. Digest parity (raw lowercase hex, no sha256: prefix)
    expect(canonicalJson(CONTRACT_VECTORS.digests.proposal)).toBe(CONTRACT_VECTORS.digests.proposalCanonical);
    expect(computeProposalDigest(CONTRACT_VECTORS.digests.proposal)).toBe(
      CONTRACT_VECTORS.digests.proposalDigestHex
    );
    expect(
      computeCallFingerprint(
        CONTRACT_VECTORS.digests.callFingerprintInput.tool,
        CONTRACT_VECTORS.digests.callFingerprintInput.args
      )
    ).toBe(CONTRACT_VECTORS.digests.callFingerprintHex);
  });

  it('CI drift gate: vendored serafort-contract-vectors.json SHA-256 matches SeraFort copies when present', () => {
    const sentinelHash = createHash('sha256').update(readFileSync(VECTOR_PATH)).digest('hex');
    const siblingPaths = [
      resolve(process.cwd(), '../SeraFort/serafort-auth-service/packages/mcp-gateway/tests/fixtures/serafort-contract-vectors.json'),
      resolve(process.cwd(), '../SeraFort/serafort-auth-service/packages/mcp-server/tests/fixtures/serafort-contract-vectors.json'),
    ];
    for (const sibling of siblingPaths) {
      if (existsSync(sibling)) {
        const siblingHash = createHash('sha256').update(readFileSync(sibling)).digest('hex');
        expect(siblingHash, `Vector drift detected at ${sibling}`).toBe(sentinelHash);
      }
    }
  });

  it('enforces nonce replay protection when a stateful nonce set is provided', () => {
    const now = 1_797_974_400_000;
    const headers = buildSignedHeaders({
      token: OBSERVER_CRED.token,
      agentDid: OBSERVER_CRED.agentDid,
      privateJwk: OBSERVER_CRED.privateJwk,
      tenantId: 'arelis',
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=arelis',
      body: {},
      timestampMs: now,
    });

    const seenNonces = new Set<string>();
    const first = verifySignedRequest({
      headers,
      expectedToken: OBSERVER_CRED.token,
      expectedAgentDid: OBSERVER_CRED.agentDid,
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=arelis',
      body: {},
      nowMs: now + 5_000,
      seenNonces,
    });
    expect(first.ok).toBe(true);

    const replay = verifySignedRequest({
      headers,
      expectedToken: OBSERVER_CRED.token,
      expectedAgentDid: OBSERVER_CRED.agentDid,
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=arelis',
      body: {},
      nowMs: now + 5_000,
      seenNonces,
    });
    expect(replay.ok).toBe(false);
    expect(replay.error).toMatch(/Replay detected/i);
  });

  it('enforces dual-identity split: observer-only connector fails closed on Tier 2/3 mutations', async () => {
    const observerOnly = new SerafortConnectorClient({
      config: { ...BASE_CONFIG, gated: undefined },
      fetch: async () => jsonResponse({ ok: true }),
    });

    const res = await observerOnly.invokeGatedTool('webhook.set_active', { id: 'wh_1', active: false }, {
      tier: 'tier-2',
      reversible: true,
    });
    expect(res.status).toBe('error');
    expect(res.httpStatus).toBe(403);
    expect(res.error).toMatch(/Observer-only connector cannot invoke Tier 2\/3/i);
  });

  it('translates RLS role drift and Redis eviction drift into deduplicated Sentinel triage items', async () => {
    const events: Array<{ topic: string; payload: any }> = [];
    let drifted = true;
    const client = new SerafortConnectorClient({
      config: BASE_CONFIG,
      onEmit: (topic, payload) => events.push({ topic, payload }),
      fetch: async () =>
        jsonResponse({
          status: 'ok',
          security: {
            rlsRoles: { ok: !drifted, runtimeRole: drifted ? 'postgres' : 'app_runtime' },
            redisEviction: drifted ? 'allkeys-lru' : 'noeviction',
          },
        }),
    });

    const p1 = await client.probeHealthAndDrift();
    expect(p1.health.status).toBe('degraded');
    expect(p1.emittedTriageItems).toHaveLength(2);

    const p2 = await client.probeHealthAndDrift();
    expect(p2.triageItems).toHaveLength(2);
    expect(p2.emittedTriageItems).toHaveLength(0);

    drifted = false;
    const p3 = await client.probeHealthAndDrift();
    expect(p3.health.status).toBe('ok');
    expect(p3.resolvedDedupeKeys).toHaveLength(2);
    expect(events.filter((e) => e.topic === 'connector.triage')).toHaveLength(2);
    expect(events.filter((e) => e.topic === 'connector.triage_resolved')).toHaveLength(2);
  });

  it('rejects policy.apply_prod with 422 on blast-radius digest mismatch or expiry', async () => {
    const now = Date.parse('2026-12-22T21:00:00Z');
    const client = new SerafortConnectorClient({
      config: BASE_CONFIG,
      now: () => now,
      fetch: async () => jsonResponse({ ok: true }),
    });

    const mismatch = await client.applyProductionPolicy({
      changesetId: 'chg_01J',
      policyId: 'pol_1',
      proposal: { effect: 'deny' },
      blastRadiusRef: {
        simulationId: 'sim_01J',
        proposalDigest: computeProposalDigest({ effect: 'allow' }),
        windowDays: 14,
        approximate: true,
        expiresAt: '2026-12-22T22:00:00Z',
      },
    });
    expect(mismatch.status).toBe('error');
    expect(mismatch.httpStatus).toBe(422);

    const expired = await client.applyProductionPolicy({
      changesetId: 'chg_01J',
      policyId: 'pol_1',
      proposal: { effect: 'deny' },
      blastRadiusRef: {
        simulationId: 'sim_01J',
        proposalDigest: computeProposalDigest({ effect: 'deny' }),
        windowDays: 14,
        approximate: true,
        expiresAt: '2026-12-22T20:00:00Z',
      },
    });
    expect(expired.status).toBe('error');
    expect(expired.httpStatus).toBe(422);
  });

  it('handles 202 approval suspension, rejects mutated replay args, and survives restart without persisting privateJwk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-serafort-state-'));
    try {
      const statePath = join(dir, 'serafort-state.json');
      const now = Date.parse('2026-12-22T21:00:00Z');
      const proposal = { rule: 'require_passkey' };
      const input = {
        changesetId: 'chg_durable_01',
        policyId: 'pol_auth',
        proposal,
        blastRadiusRef: {
          simulationId: 'sim_durable_01',
          proposalDigest: computeProposalDigest(proposal),
          windowDays: 14,
          approximate: true,
          expiresAt: '2026-12-22T22:00:00Z',
        },
      };

      const fakeFetch: typeof fetch = async (url, init) => {
        expect(String(url)).toMatch(/\/api\/v1\/mcp\/execute$/);
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        expect(parsed.intent).toBe(parsed.tool);
        expect(parsed.params).toBeDefined();
        expect(parsed.args).toBeUndefined();
        if (!parsed.approvalId) {
          return jsonResponse(
            {
              approvalId: 'apr_durable_01',
              changesetId: 'chg_durable_01',
              callFingerprint: computeCallFingerprint('policy.apply_prod', parsed.params),
              expiresAt: '2026-12-22T21:15:00Z',
              streamUrl: '/api/v1/mcp/approvals/apr_durable_01/events',
            },
            202
          );
        }
        return jsonResponse({ applied: true, approvalId: parsed.approvalId }, 200);
      };

      const client1 = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now,
        fetch: fakeFetch,
      });
      const staged = await client1.applyProductionPolicy(input);
      expect(staged.status).toBe('suspended');

      // Security invariant: raw privateJwk must NEVER be written to JsonSerafortStateStore
      const persistedRaw = readFileSync(statePath, 'utf8');
      expect(persistedRaw).not.toContain(GATED_CRED.privateJwk.d);
      expect(persistedRaw).not.toContain(OBSERVER_CRED.privateJwk.d);

      // Restart from statePath
      const client2 = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now + 60_000,
        fetch: fakeFetch,
      });

      const mutated = await client2.replayApprovedCall('apr_durable_01', 'policy.apply_prod', {
        ...input,
        proposal: { rule: 'allow_all' },
      });
      expect(mutated.status).toBe('error');
      expect(mutated.httpStatus).toBe(422);

      const replayed = await client2.replayApprovedCall<{ applied: boolean }>('apr_durable_01', 'policy.apply_prod', input);
      expect(replayed.status).toBe('ok');
      expect(replayed.data?.applied).toBe(true);
      expect(client2.getApprovalTombstone('apr_durable_01')?.status).toBe('CONSUMED');

      const duplicate = await client2.replayApprovedCall('apr_durable_01', 'policy.apply_prod', input);
      expect(duplicate.status).toBe('error');
      expect(duplicate.httpStatus).toBe(409);

      // Remote containment persists across restarts until gated token rotates
      const containedClient = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now + 120_000,
        fetch: async () => jsonResponse({ error: 'AGENT_TOKEN_CONTAINED' }, 403),
      });
      await containedClient.invokeGatedTool('webhook.set_active', {}, { tier: 'tier-2', reversible: true });
      expect(containedClient.isContained()).toBe(true);

      let networkCalls = 0;
      const restartedSame = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now + 180_000,
        fetch: async () => {
          networkCalls++;
          return jsonResponse({ ok: true });
        },
      });
      expect(restartedSame.isContained()).toBe(true);
      await restartedSame.invokeGatedTool('webhook.set_active', {}, { tier: 'tier-2', reversible: true });
      expect(networkCalls).toBe(0);

      const restartedRotated = new SerafortConnectorClient({
        config: {
          ...BASE_CONFIG,
          statePath,
          gated: { ...GATED_CRED, token: 'sft_agt_gated_rotated_99999999' },
        },
        now: () => now + 190_000,
        fetch: async () => jsonResponse({ ok: true }),
      });
      expect(restartedRotated.isContained()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers AGENT_TOKEN_CONTAINED after 8 denials in 5 minutes and blocks further mutations', async () => {
    const emitted: Array<{ topic: string; payload: any }> = [];
    const client = new SerafortConnectorClient({
      config: BASE_CONFIG,
      onEmit: (topic, payload) => emitted.push({ topic, payload }),
      fetch: async () => jsonResponse({ error: 'forbidden' }, 403),
    });

    for (let i = 0; i < 8; i++) {
      await client.invokeGatedTool('policy.apply_prod', { idx: i }, { tier: 'tier-3', reversible: true });
    }

    expect(client.isContained()).toBe(true);
    const containment = emitted.find((e) => e.topic === 'connector.containment');
    expect(containment?.payload.event).toBe('AGENT_TOKEN_CONTAINED');
    expect(containment?.payload.reason).toBe('DENIAL_THRESHOLD_EXCEEDED');
  });

  it('sends observer and gated MCP tool calls to POST /api/v1/mcp/execute with top-level approvalId/reason', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new SerafortConnectorClient({
      config: BASE_CONFIG,
      fetch: async (url, init) => {
        calls.push({
          url: String(url),
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return jsonResponse({ ok: true });
      },
    });

    const obs = await client.invokeObserverTool('tenant.inspect_status', { includeMetrics: true });
    expect(obs.status).toBe('ok');

    const gated = await client.invokeGatedTool(
      'changeset.apply',
      { changesetId: 'chg_01', _approvalId: 'apr_01', _reason: 'Approved rollout' },
      { tier: 'tier-2', reversible: true }
    );
    expect(gated.status).toBe('ok');

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toMatch(/\/api\/v1\/mcp\/execute$/);
    expect(calls[0].body).toEqual({
      tool: 'tenant.inspect_status',
      intent: 'tenant.inspect_status',
      params: { includeMetrics: true },
    });
    expect(calls[1].url).toMatch(/\/api\/v1\/mcp\/execute$/);
    expect(calls[1].body).toEqual({
      tool: 'changeset.apply',
      intent: 'changeset.apply',
      params: { changesetId: 'chg_01' },
      approvalId: 'apr_01',
      reason: 'Approved rollout',
    });
  });

  it('mounts and unmounts cleanly as a Lego connector in the Marketplace', async () => {
    const marketplace = new ConnectorMarketplace({
      connectorsDir: resolve(process.cwd(), 'connectors'),
      fetch: async () => jsonResponse({ status: 'ok' }),
    });
    marketplace.discover();

    await marketplace.install('serafort', {
      config: { ...BASE_CONFIG, gated: undefined },
    });
    const observerInstance = await marketplace.mount<ISerafortConnector>('serafort');
    expect(observerInstance.listTools().map((t) => t.name)).toEqual([
      'serafort_probe_health',
      'serafort_simulate_blast_radius',
    ]);
    await marketplace.unmount('serafort');
    expect(marketplace.listActiveTools()).toHaveLength(0);

    const gatedInstance = await marketplace.mount<ISerafortConnector>('serafort', BASE_CONFIG as unknown as Record<string, unknown>);
    expect(gatedInstance.listTools()).toHaveLength(5);
    await marketplace.uninstall('serafort');
    expect(marketplace.isMounted('serafort')).toBe(false);
  });
});
