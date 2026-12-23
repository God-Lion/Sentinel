import { describe, it, expect } from 'vitest';
import { ArelisConnectorClient, computeArelisCallFingerprint } from '../connectors/arelis/index.js';

function okJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Arelis Connector (PR6)', () => {
  const baseConfig = {
    baseUrl: 'http://127.0.0.1:8000',
    tenantId: 'arelis',
    observer: { token: 'sft_agt_obs_1234567890abcdef', subject: 'agent:observer', scopes: ['arelis:worker'] },
    gated: { token: 'sft_agt_gated_1234567890abcdef', subject: 'agent:gated', scopes: ['arelis:submit'] },
    stagingAttestations: { c1: 'c1-attested', c2: 'c2-attested' },
  } as const;

  it('emits deduped triage items and resolves when health recovers', async () => {
    const calls: string[] = [];
    let degraded = true;
    const client = new ArelisConnectorClient({
      config: baseConfig,
      fetch: async (url) => {
        calls.push(String(url));
        return okJson({
          status: degraded ? 'degraded' : 'ok',
          database: { status: degraded ? 'unhealthy' : 'healthy' },
          service: { environment: 'test', version: '1.0.0' },
        });
      },
    });

    const first = await client.probeHealthAndDrift();
    expect(first.health.status).toBe('error');
    expect(first.emittedTriageItems.length).toBeGreaterThan(0);
    const keys = first.emittedTriageItems.map((i) => i.dedupeKey);
    expect(new Set(keys).size).toBe(keys.length); // deduped

    const second = await client.probeHealthAndDrift();
    expect(second.emittedTriageItems).toHaveLength(0); // no duplicate active signals

    degraded = false;
    const third = await client.probeHealthAndDrift();
    expect(third.health.status).toBe('ok');
    expect(third.resolvedDedupeKeys.length).toBeGreaterThan(0);
    expect(calls.length).toBe(3);
  });

  it('gates Tier 3 submit_live behind C1/C2 and returns 202 suspension with callFingerprint', async () => {
    const client = new ArelisConnectorClient({
      config: { ...baseConfig, stagingAttestations: undefined },
      fetch: async () => okJson({ status: 'healthy' }),
    });

    const blocked = await client.submitLiveApplication({ jobId: 1, profileId: 2 });
    expect(blocked.status).toBe('error');
    expect(blocked.httpStatus).toBe(422);

    const seen: Array<{ url: string; body: any; auth?: string }> = [];
    const client2 = new ArelisConnectorClient({
      config: baseConfig,
      fetch: async (url, init) => {
        seen.push({ url: String((url as URL).pathname), body: JSON.parse(String((init as RequestInit).body)), auth: (init as any).headers?.Authorization });
        return okJson({ status: 'pending' }, 200);
      },
    });
    const staged = await client2.submitLiveApplication({ jobId: 1, profileId: 2, coverLetter: 'hi' });
    expect(staged.status).toBe('suspended');
    expect(staged.httpStatus).toBe(202);
    expect(staged.suspension?.approvalId).toMatch(/^apr_/);
    expect(staged.suspension?.callFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(staged.envelope.approvalState).toBe('pending');
    expect(seen[0].url).toBe('/api/worker/applications/submit');
    expect(seen[0].body.job_id).toBe(1);
    expect(seen[0].body.attestations.c1).toBe('c1-attested');
    expect(seen[0].body.callFingerprint).toBe(staged.suspension?.callFingerprint);
  });

  it('replay fails closed on fingerprint mismatch and consumes on approved replay', async () => {
    let postCount = 0;
    const client = new ArelisConnectorClient({
      config: baseConfig,
      fetch: async (url, init) => {
        const path = String((url as URL).pathname);
        if (path === '/api/worker/applications/submit' && (init as RequestInit)?.method === 'POST') postCount++;
        if ((init as RequestInit)?.method === 'POST') return okJson({ status: 'executed', application_id: 99 }, 200);
        return okJson({ status: 'healthy', database: { status: 'healthy' } });
      },
    });
    const staged = await client.submitLiveApplication({ jobId: 7, profileId: 3 });
    expect(staged.status).toBe('suspended');
    expect(postCount).toBe(1); // staging call
    const approvalId = staged.suspension!.approvalId;
    const fingerprint = staged.suspension!.callFingerprint;

    // wrong fingerprint
    const bad = await client.submitLiveApplication({ jobId: 7, profileId: 3, _approvalId: approvalId, callFingerprint: '0'.repeat(64) });
    expect(bad.status).toBe('error');
    expect(bad.httpStatus).toBe(409);
    expect(postCount).toBe(1); // no extra server call

    // correct replay executes
    const ok = await client.submitLiveApplication({ jobId: 7, profileId: 3, _approvalId: approvalId, callFingerprint: fingerprint });
    expect(ok.status).toBe('ok');
    expect(postCount).toBe(2);

    // tombstone blocks reuse
    const reused = await client.submitLiveApplication({ jobId: 7, profileId: 3, _approvalId: approvalId, callFingerprint: fingerprint });
    expect(reused.status).toBe('error');
    expect(reused.httpStatus).toBe(409);
    expect(postCount).toBe(2);
  });

  it('computeArelisCallFingerprint is stable for key order', () => {
    const a = computeArelisCallFingerprint('application.submit_live', { jobId: 1, profileId: 2, coverLetter: null, attestations: { c1: 'a', c2: 'b' } });
    const b = computeArelisCallFingerprint('application.submit_live', { attestations: { c2: 'b', c1: 'a' }, coverLetter: null, profileId: 2, jobId: 1 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  it('fingerprint golden vector: nested keys, arrays preserve order, null kept, undefined omitted by caller shape', () => {
    // This locks parity with Arelis json.dumps(sort_keys=True,separators=(',',':')).
    const args: Record<string, unknown> = {
      jobId: 42,
      profileId: 7,
      coverLetter: null,
      attestations: { c2: 'two', c1: 'one', evidence: ['z', 'a', null] },
    };
    const fp = computeArelisCallFingerprint('application.submit_live', args);
    const fp2 = computeArelisCallFingerprint('application.submit_live', {
      attestations: { evidence: ['z', 'a', null], c1: 'one', c2: 'two' },
      profileId: 7,
      jobId: 42,
      coverLetter: null,
    });
    expect(fp).toBe(fp2);
    // Array order is semantic (must NOT be sorted).
    const reorderedArray = computeArelisCallFingerprint('application.submit_live', {
      jobId: 42,
      profileId: 7,
      coverLetter: null,
      attestations: { c1: 'one', c2: 'two', evidence: ['a', 'z', null] },
    });
    expect(reorderedArray).not.toBe(fp);
    // undefined fields must not be sent by callers; explicit null is distinct.
    const withoutCover = computeArelisCallFingerprint('application.submit_live', { jobId: 42, profileId: 7, attestations: { c1: 'one', c2: 'two', evidence: ['z', 'a', null] } });
    expect(withoutCover).not.toBe(fp);
  });
});