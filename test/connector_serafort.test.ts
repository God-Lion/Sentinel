import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConnectorMarketplace } from '../connectors/marketplace/index.js';
import {
  SERAFORT_CONTRACT_VECTORS,
  SERAFORT_JSON_SCHEMAS,
  SERAFORT_SIGNATURE_SKEW_MS,
  SerafortConnectorClient,
  ChangesetEnvelopeSchema,
  buildSignedHeaders,
  computeCallFingerprint,
  computeProposalDigest,
  verifySignedRequest,
  type ISerafortConnector,
  type SerafortConnectorConfig,
} from '../connectors/serafort/index.js';

const OBSERVER_CRED = {
  token: 'sft_agt_ro_1234567890abcdef',
  agentDid: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
  signingSecret: 'observer-secret-key-0123456789abcdef',
};

const GATED_CRED = {
  token: 'sft_agt_gated_fedcba0987654321',
  agentDid: 'did:key:z6MknGc3ocHs3zdPiJbnaaqDi58NGb4dk1VZ98xRoAnwWsdv',
  signingSecret: 'gated-secret-key-fedcba0987654321',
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Serafort External Connector Contract & Schemas', () => {
  it('exports JSON Schemas for all Serafort contract artifacts', () => {
    expect(SERAFORT_JSON_SCHEMAS.connectorConfig).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.signedHeaders).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.changesetEnvelope).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.approvalAccepted202).toMatchObject({ type: 'object' });
    expect(SERAFORT_JSON_SCHEMAS.containmentEvent).toMatchObject({ type: 'object' });
  });

  it('validates the deterministic ChangesetEnvelope schema', () => {
    const proposal = { allowlist: ['10.0.0.0/8'] };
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
        proposalDigest: computeProposalDigest(proposal),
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

  it('enforces serafort-mcp-sig-v1 signing, ±60s clock skew, query-string integrity, and nonce replay protection', () => {
    const now = 1_797_974_400_000;
    const headers = buildSignedHeaders({
      token: OBSERVER_CRED.token,
      agentDid: OBSERVER_CRED.agentDid,
      signingSecret: OBSERVER_CRED.signingSecret,
      tenantId: 'arelis',
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=arelis',
      body: '',
      timestampMs: now,
    });

    const seenNonces = new Set<string>();
    const valid = verifySignedRequest({
      headers,
      expectedToken: OBSERVER_CRED.token,
      expectedAgentDid: OBSERVER_CRED.agentDid,
      signingSecret: OBSERVER_CRED.signingSecret,
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=arelis',
      nowMs: now + 5_000,
      seenNonces,
    });
    expect(valid.ok).toBe(true);

    // Replay inside TTL fails
    const replay = verifySignedRequest({
      headers,
      expectedToken: OBSERVER_CRED.token,
      expectedAgentDid: OBSERVER_CRED.agentDid,
      signingSecret: OBSERVER_CRED.signingSecret,
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=arelis',
      nowMs: now + 5_000,
      seenNonces,
    });
    expect(replay.ok).toBe(false);
    expect(replay.error).toMatch(/Replay detected/i);

    // ±61 s clock skew fails closed
    const skewed = verifySignedRequest({
      headers,
      expectedToken: OBSERVER_CRED.token,
      expectedAgentDid: OBSERVER_CRED.agentDid,
      signingSecret: OBSERVER_CRED.signingSecret,
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=arelis',
      nowMs: now + 61_000,
    });
    expect(skewed.ok).toBe(false);
    expect(skewed.error).toMatch(/Clock skew/i);

    // Query-string tampering fails
    const tampered = verifySignedRequest({
      headers,
      expectedToken: OBSERVER_CRED.token,
      expectedAgentDid: OBSERVER_CRED.agentDid,
      signingSecret: OBSERVER_CRED.signingSecret,
      method: 'GET',
      pathAndQuery: '/api/health/detailed?tenant=other',
      nowMs: now,
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.error).toMatch(/Signature verification failed/i);
  });

  it('enforces dual-identity split: observer-only connector fails closed on Tier 2/3 mutations', async () => {
    const observerOnly = new SerafortConnectorClient({
      config: {
        ...BASE_CONFIG,
        gated: undefined,
      },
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

  it('translates RLS role drift and Redis eviction drift into Sentinel triage items', async () => {
    const emitted: Array<{ topic: string; payload: unknown }> = [];
    const client = new SerafortConnectorClient({
      config: BASE_CONFIG,
      onEmit: (topic, payload) => emitted.push({ topic, payload }),
      fetch: async () =>
        jsonResponse({
          status: 'ok',
          security: {
            rlsRoles: { ok: false, runtimeRole: 'postgres', isSuperuser: true, bypassRls: true },
            redisEviction: 'allkeys-lru',
          },
        }),
    });

    const probe = await client.probeHealthAndDrift();
    expect(probe.health.status).toBe('degraded');
    expect(probe.triageItems).toHaveLength(2);
    expect(emitted.filter((e) => e.topic === 'connector.triage')).toHaveLength(2);
  });

  it('rejects policy.apply_prod with 422 on blast-radius digest mismatch or expiry', async () => {
    const now = Date.parse('2026-12-22T21:00:00Z');
    const client = new SerafortConnectorClient({
      config: BASE_CONFIG,
      now: () => now,
      fetch: async () => jsonResponse({ ok: true }),
    });

    // Digest mismatch -> 422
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

    // Expired simulation -> 422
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

  it('handles 202 approval suspension, rejects mutated replay args, and succeeds on identical replay', async () => {
    const now = Date.parse('2026-12-22T21:00:00Z');
    const proposal = { rule: 'require_passkey' };
    const input = {
      changesetId: 'chg_01J',
      policyId: 'pol_auth',
      proposal,
      blastRadiusRef: {
        simulationId: 'sim_01J',
        proposalDigest: computeProposalDigest(proposal),
        windowDays: 14,
        approximate: true,
        expiresAt: '2026-12-22T22:00:00Z',
      },
    };

    const client = new SerafortConnectorClient({
      config: BASE_CONFIG,
      now: () => now,
      fetch: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (!parsed.args?._approvalId) {
          return jsonResponse(
            {
              approvalId: 'apr_01J',
              changesetId: 'chg_01J',
              callFingerprint: computeCallFingerprint('policy.apply_prod', parsed.args),
              expiresAt: '2026-12-22T21:15:00Z',
              streamUrl: '/api/v1/mcp/approvals/apr_01J/events',
            },
            202
          );
        }
        return jsonResponse({ applied: true, approvalId: parsed.args._approvalId }, 200);
      },
    });

    // 1. Initial call returns 202 suspended
    const first = await client.applyProductionPolicy(input);
    expect(first.status).toBe('suspended');
    expect(first.httpStatus).toBe(202);
    expect(first.suspension?.approvalId).toBe('apr_01J');

    // 2. Replaying with mutated arguments is rejected (422)
    const mutated = await client.replayApprovedCall('apr_01J', 'policy.apply_prod', {
      ...input,
      proposal: { rule: 'allow_all' },
    });
    expect(mutated.status).toBe('error');
    expect(mutated.httpStatus).toBe(422);
    expect(mutated.error).toMatch(/mutated after 202 staging/i);

    // 3. Replaying identical arguments succeeds (200)
    const replayed = await client.replayApprovedCall<{ applied: boolean }>('apr_01J', 'policy.apply_prod', input);
    expect(replayed.status).toBe('ok');
    expect(replayed.data?.applied).toBe(true);
    expect(replayed.envelope.approvalState).toBe('approved');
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

    const blocked = await client.invokeGatedTool('webhook.set_active', {}, { tier: 'tier-2', reversible: true });
    expect(blocked.status).toBe('error');
    expect(blocked.envelope.approvalState).toBe('contained');
  });

  it('mounts and unmounts cleanly as a Lego connector in the Marketplace', async () => {
    const marketplace = new ConnectorMarketplace({
      connectorsDir: resolve(process.cwd(), 'connectors'),
      fetch: async () => jsonResponse({ status: 'ok' }),
    });
    marketplace.discover();

    // Observer-only mount registers only Tier 0/1 tools (2 tools)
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

    // Gated mount registers all 5 tools
    const gatedInstance = await marketplace.mount<ISerafortConnector>('serafort', BASE_CONFIG as unknown as Record<string, unknown>);
    expect(gatedInstance.listTools()).toHaveLength(5);
    await marketplace.uninstall('serafort');
    expect(marketplace.isMounted('serafort')).toBe(false);
    expect(marketplace.isInstalled('serafort')).toBe(false);
  });

  it('survives crash/restart for 202 approvals, enforces terminal tombstones, and persists containment until token rotation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-serafort-state-'));
    try {
      const statePath = join(dir, 'serafort-state.json');
      const now = Date.parse('2026-12-22T21:00:00Z');
      const proposal = { rule: 'enforce_rls' };
      const input = {
        changesetId: 'chg_durable_01',
        policyId: 'pol_rls',
        proposal,
        blastRadiusRef: {
          simulationId: 'sim_durable_01',
          proposalDigest: computeProposalDigest(proposal),
          windowDays: 14,
          approximate: true,
          expiresAt: '2026-12-22T22:00:00Z',
        },
      };

      const fakeFetch: typeof fetch = async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (!parsed.args?._approvalId) {
          return jsonResponse(
            {
              approvalId: 'apr_durable_01',
              changesetId: 'chg_durable_01',
              callFingerprint: computeCallFingerprint('policy.apply_prod', parsed.args),
              expiresAt: '2026-12-22T21:15:00Z',
              streamUrl: '/api/v1/mcp/approvals/apr_durable_01/events',
            },
            202
          );
        }
        return jsonResponse({ applied: true }, 200);
      };

      // Instance 1 stages 202 approval and then "crashes"
      const client1 = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now,
        fetch: fakeFetch,
      });
      const staged = await client1.applyProductionPolicy(input);
      expect(staged.status).toBe('suspended');

      // Instance 2 restarts from the same statePath and replays cleanly
      const client2 = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now + 60_000,
        fetch: fakeFetch,
      });
      const replayed = await client2.replayApprovedCall('apr_durable_01', 'policy.apply_prod', input);
      expect(replayed.status).toBe('ok');
      expect(client2.getApprovalTombstone('apr_durable_01')?.status).toBe('CONSUMED');

      // Duplicate replay of a CONSUMED tombstone is refused
      const duplicate = await client2.replayApprovedCall('apr_durable_01', 'policy.apply_prod', input);
      expect(duplicate.status).toBe('error');
      expect(duplicate.httpStatus).toBe(409);
      expect(duplicate.error).toMatch(/tombstoned.*CONSUMED/i);

      // Remote AGENT_TOKEN_CONTAINED immediately poisons token across restarts
      const remoteContainedClient = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now + 120_000,
        fetch: async () => jsonResponse({ error: 'AGENT_TOKEN_CONTAINED' }, 403),
      });
      await remoteContainedClient.invokeGatedTool('webhook.set_active', {}, { tier: 'tier-2', reversible: true });
      expect(remoteContainedClient.isContained()).toBe(true);

      // Restart with SAME token remains contained (no 401/403 hammering)
      let networkCalls = 0;
      const restartedSameToken = new SerafortConnectorClient({
        config: { ...BASE_CONFIG, statePath },
        now: () => now + 180_000,
        fetch: async () => {
          networkCalls++;
          return jsonResponse({ ok: true });
        },
      });
      expect(restartedSameToken.isContained()).toBe(true);
      const blocked = await restartedSameToken.invokeGatedTool('webhook.set_active', {}, { tier: 'tier-2', reversible: true });
      expect(blocked.envelope.approvalState).toBe('contained');
      expect(networkCalls).toBe(0);

      // Restart with ROTATED gated token cleanly unlocks
      const restartedRotatedToken = new SerafortConnectorClient({
        config: {
          ...BASE_CONFIG,
          statePath,
          gated: { ...GATED_CRED, token: 'sft_agt_gated_rotated_99999999' },
        },
        now: () => now + 190_000,
        fetch: async () => jsonResponse({ ok: true }),
      });
      expect(restartedRotatedToken.isContained()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates triage drift alerts across repeated polls and emits resolution when cleared', async () => {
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

    // Poll 1: emits 2 triage items
    const p1 = await client.probeHealthAndDrift();
    expect(p1.emittedTriageItems).toHaveLength(2);

    // Poll 2 (same outage): 0 new emissions (deduplicated)
    const p2 = await client.probeHealthAndDrift();
    expect(p2.triageItems).toHaveLength(2);
    expect(p2.emittedTriageItems).toHaveLength(0);

    // Poll 3 (remediated): emits 2 resolution events
    drifted = false;
    const p3 = await client.probeHealthAndDrift();
    expect(p3.health.status).toBe('ok');
    expect(p3.resolvedDedupeKeys).toHaveLength(2);
    expect(events.filter((e) => e.topic === 'connector.triage')).toHaveLength(2);
    expect(events.filter((e) => e.topic === 'connector.triage_resolved')).toHaveLength(2);
  });

  it('verifies the shared SERAFORT_CONTRACT_VECTORS golden signing fixture', () => {
    const v = SERAFORT_CONTRACT_VECTORS;
    const verified = verifySignedRequest({
      headers: {
        Authorization: `Bearer ${v.input.token}`,
        'x-serafort-timestamp': String(v.input.timestampMs),
        'x-serafort-nonce': v.input.nonce,
        'x-serafort-signature': v.signature,
      },
      expectedToken: v.input.token,
      expectedAgentDid: v.input.agentDid,
      signingSecret: v.signingSecret,
      method: v.input.method,
      pathAndQuery: v.input.pathAndQuery,
      body: v.input.body,
      nowMs: v.input.timestampMs,
    });
    expect(verified.ok).toBe(true);
    expect(v.proposalDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(v.callFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});
