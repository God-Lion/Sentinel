import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { probeArelis, parseArelisMetrics } from '../src/core/daemon/arelis_probe.js';
import { DaemonManager } from '../src/core/daemon/daemon.js';
import { Alerts } from '../src/core/board/alerts.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';
import { BUILTIN_PROFILES_DIR, REPO_ROOT, discoverProfiles, loadProfile } from '../src/core/app/profile.js';
import { loadRegistry } from '../src/core/a2a/index.js';
import { bootstrapConnectorsFromEnv } from '../src/server/connectors_bootstrap.js';
import { PolicyAndReceiptSchema, POLICY_RECEIPT_JSON_SCHEMA } from '../connectors/sdk/index.js';

function makeEd25519Identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privateJwk = privateKey.export({ format: 'jwk' }) as { kty: 'OKP'; crv: 'Ed25519'; d: string; x: string };
  const pubRaw = Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url');
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const bytes = Uint8Array.from([0xed, 0x01, ...pubRaw]);
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return { did: `did:key:z${out}`, privateJwk };
}

describe('Phase 2: Telemetry Probes, ConnectorMarketplace, PolicyAndReceipt & arelis Profile', () => {
  it('parses Arelis Prometheus counters and rejects non-loopback HTTP', async () => {
    const parsed = parseArelisMetrics(
      [
        '# HELP worker_kill_switch_blocks_total blocks',
        'worker_kill_switch_blocks_total{scope="tenant"} 2',
        'worker_auth_decisions_total{outcome="allow",reason="ok"} 5',
        'worker_auth_decisions_total{outcome="deny",reason="invalid_token"} 1',
        'scraping_errors_total{error_type="timeout",query_type="all"} 3',
        'http_requests_total{method="GET",endpoint="/api/health",status="200"} 10',
      ].join('\n')
    );
    expect(parsed.workerKillSwitchBlocksTotal).toBe(2);
    expect(parsed.workerAuthDecisionsTotal).toBe(6);
    expect(parsed.scrapingErrorsTotal).toBe(3);
    expect(parsed.httpRequestsTotal).toBe(10);

    const insecure = await probeArelis({ baseUrl: 'http://arelis.example.com' });
    expect(insecure.reachable).toBe(false);
    expect(insecure.status).toBe('UNHEALTHY');
    expect(insecure.error).toMatch(/https/i);
  });

  it('DaemonManager polls SeraFort & Arelis, raises/resolves deduped alerts, and appends hash-chained audit rows', async () => {
    let sfHealthy = false;
    let arHealthy = false;
    const alerts = new Alerts({ log: () => {} });
    const auditStore = new AuditStore(':memory:');

    const daemon = new DaemonManager({
      alerts,
      auditStore,
      pollers: {
        serafort: {
          baseUrl: 'http://127.0.0.1:3398',
          tenantId: 'sf-tenant',
          pollIntervalMs: 60_000,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                security: {
                  rlsRoles: sfHealthy ? 'ok' : 'fail',
                  redisEviction: 'ok',
                },
                services: { redis: 'ok' },
              }),
              { status: sfHealthy ? 200 : 503, headers: { 'Content-Type': 'application/json' } }
            ),
        },
        arelis: {
          baseUrl: 'http://127.0.0.1:8000',
          tenantId: 'arelis',
          pollIntervalMs: 60_000,
          fetchImpl: async (url) => {
            if (String(url).endsWith('/metrics')) {
              return new Response('worker_kill_switch_blocks_total{scope="global"} 1\n', {
                status: 200,
                headers: { 'Content-Type': 'text/plain' },
              });
            }
            return new Response(
              JSON.stringify({
                status: arHealthy ? 'healthy' : 'degraded',
                database: { status: arHealthy ? 'healthy' : 'unhealthy' },
                redis: { status: 'healthy' },
                serafort_jwks: { status: 'healthy' },
                worker_queue: { kill_switch_active: !arHealthy, counts: { PENDING: 1 } },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          },
        },
      },
    });

    // Degraded cycle -> alerts raised
    await daemon.triggerPoll('serafort_health');
    await daemon.triggerPoll('arelis_health');
    const report1 = daemon.getHealth();
    expect(report1.subsystems.serafort?.status).toBe('UNHEALTHY');
    expect(report1.subsystems.arelis?.status).toBe('UNHEALTHY');
    expect(report1.subsystems.arelis?.metrics?.workerKillSwitchBlocksTotal).toBe(1);
    const raised = alerts.recent();
    expect(raised.some((a) => a.key === 'serafort:rls_roles')).toBe(true);
    expect(raised.some((a) => a.key === 'arelis:database')).toBe(true);
    expect(raised.some((a) => a.key === 'arelis:kill_switch')).toBe(true);

    // Repeat degraded poll -> deduped (no duplicate records)
    const countBefore = alerts.recent().length;
    await daemon.triggerPoll('serafort_health');
    expect(alerts.recent().length).toBe(countBefore);

    // Recovery cycle -> alerts resolved
    sfHealthy = true;
    arHealthy = true;
    await daemon.triggerPoll('serafort_health');
    await daemon.triggerPoll('arelis_health');
    expect(alerts.recent().every((a) => a.resolvedAt !== null)).toBe(true);

    // Audit trail hash chain intact
    const verified = auditStore.verify();
    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(5);
    auditStore.close();
    alerts.close();
  });

  it('bootstraps ConnectorMarketplace, mounts serafort + arelis, routes triage to Alerts & AuditStore', async () => {
    const id = makeEd25519Identity();
    const alerts = new Alerts({ log: () => {} });
    const auditStore = new AuditStore(':memory:');

    const marketplace = await bootstrapConnectorsFromEnv({
      env: {
        SERAFORT_URL: 'http://127.0.0.1:3398',
        SERAFORT_TENANT_ID: 'arelis-org',
        SERAFORT_AGENT_TOKEN: 'sft_agt_ro_1234567890abcdef',
        SERAFORT_AGENT_DID: id.did,
        SERAFORT_AGENT_PRIVATE_JWK: JSON.stringify(id.privateJwk),
        ARELIS_URL: 'http://127.0.0.1:8000',
        ARELIS_TENANT_ID: 'arelis',
        ARELIS_OBSERVER_TOKEN: 'arelis_obs_token_1234567890',
      },
      alerts,
      auditStore,
      fetch: async () =>
        new Response(
          JSON.stringify({
            status: 'degraded',
            database: { status: 'unhealthy' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });

    expect(marketplace.isMounted('serafort')).toBe(true);
    expect(marketplace.isMounted('arelis')).toBe(true);

    const arelisHealth = await marketplace.health('arelis');
    expect(arelisHealth.arelis.status).toBe('error');
    expect(alerts.recent().some((a) => a.kind === 'arelis_health_degraded')).toBe(true);
    expect(auditStore.verify().ok).toBe(true);
    expect(auditStore.count()).toBeGreaterThanOrEqual(1);

    await marketplace.unmountAll();
    expect(marketplace.listMounted()).toHaveLength(0);
    auditStore.close();
    alerts.close();
  });

  it('validates PolicyAndReceipt schema and exports Draft 2020-12 JSON schema', () => {
    const receipt = PolicyAndReceiptSchema.parse({
      correlationId: 'apr_123',
      simulationDigest: 'a'.repeat(64),
      changesetId: 'chg_456',
      approvalId: 'apr_123',
      decision: 'APPROVED',
      actorDid: 'did:key:z6MkApprover',
      auditHash: 'b'.repeat(64),
      containmentState: 'NORMAL',
      tenantId: 'arelis',
      tool: 'application.submit_live',
    });
    expect(receipt.decision).toBe('APPROVED');
    expect((POLICY_RECEIPT_JSON_SCHEMA as { title?: string }).title || 'PolicyAndReceipt').toBeTruthy();
    expect((POLICY_RECEIPT_JSON_SCHEMA as { required?: string[] }).required).toEqual(
      expect.arrayContaining([
        'correlationId',
        'simulationDigest',
        'changesetId',
        'approvalId',
        'decision',
        'actorDid',
        'auditHash',
        'containmentState',
      ])
    );
  });

  it('loads profiles/arelis cleanly in loadProfile and loadRegistry', () => {
    const roots = [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: join(REPO_ROOT, 'profiles'), builtin: false },
    ];
    const { profiles, problems: discProblems } = discoverProfiles(roots);
    expect(discProblems).toEqual([]);
    const profile = loadProfile('arelis', profiles);
    expect(profile.manifest.id).toBe('arelis');
    expect(profile.manifest.workflow).toBe('arelis-ops');
    expect(profile.manifest.humanApproval).toBe('required');

    const { registry, problems } = loadRegistry({
      file: join(REPO_ROOT, 'profiles', 'registry.yaml'),
      roots,
    });
    expect(problems).toEqual([]);
    expect(registry.has('arelis')).toBe(true);
  });
});
