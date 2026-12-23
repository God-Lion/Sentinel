import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConnectorMarketplace } from '../connectors/marketplace/index.js';
import { CONNECTOR_MANIFEST_JSON_SCHEMA, CAPABILITY_ENVELOPE_JSON_SCHEMA } from '../connectors/sdk/index.js';

describe('Connector Marketplace (External Lego Architecture)', () => {
  const connectorsDir = resolve(process.cwd(), 'connectors');
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sentinel-marketplace-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('exports valid JSON Schemas for generic ConnectorManifest and CapabilityEnvelope', () => {
    expect(CONNECTOR_MANIFEST_JSON_SCHEMA).toMatchObject({ type: 'object' });
    expect(CAPABILITY_ENVELOPE_JSON_SCHEMA).toMatchObject({ type: 'object' });
  });

  it('discovers all external connectors from the connectors/ folder and supports search', () => {
    const marketplace = new ConnectorMarketplace({ connectorsDir });
    const discovered = marketplace.discover();
    const ids = discovered.map((e) => e.manifest.id).sort();

    expect(ids).toEqual(['arelis', 'cloud-workspace', 'composio', 'google-sheets', 'serafort']);
    expect(marketplace.search('iam').map((m) => m.id)).toContain('serafort');
    expect(marketplace.search('jobs').map((m) => m.id)).toContain('arelis');
    expect(marketplace.search('spreadsheets').map((m) => m.id)).toContain('google-sheets');
    expect(marketplace.search('saas').map((m) => m.id)).toContain('composio');

    // Trust tiers honestly separate governed connectors from community/experimental ones
    expect(marketplace.filterByTrustTier('governed').map((m) => m.id).sort()).toEqual(['arelis','serafort']);
    expect(marketplace.filterByTrustTier('community').map((m) => m.id)).toEqual(['composio']);
    expect(marketplace.filterByTrustTier('experimental').map((m) => m.id).sort()).toEqual([
      'cloud-workspace',
      'google-sheets',
    ]);
  });

  it('enforces fail-closed Tier 2/3 pre-flight health gate when connector health is degraded', async () => {
    const marketplace = new ConnectorMarketplace({
      connectorsDir,
      fetch: async () =>
        new Response(
          JSON.stringify({
            status: 'ok',
            security: { redisEviction: 'allkeys-lru' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    marketplace.discover();
    await marketplace.install('serafort', {
      config: {
        baseUrl: 'http://127.0.0.1:4100',
        tenantId: 'arelis',
        observer: {
          token: 'sft_agt_ro_1234567890abcdef',
          agentDid: 'did:key:z6MkuNYMHw7Exp3ULQaBKTB8sFfey9rxycutDXxvyuEevDGX',
          privateJwk: {
            kty: 'OKP',
            crv: 'Ed25519',
            d: 'h_pXpIGa4CHQNww9fvE5GPZxHlmNEgQC2AvR8wGcfLc',
            x: '3anWEPh3--eyo3EebfH_zkpPs5nTIoe6cWWlsUtPS-w',
          },
        },
      },
      autoMount: true,
    });

    // Tier 0 observation still allowed, Tier 3 mutation blocked by degraded floor
    const tier0 = await marketplace.checkTierGate('serafort', 'tier-0');
    expect(tier0.allowed).toBe(true);
    const tier3 = await marketplace.checkTierGate('serafort', 'tier-3');
    expect(tier3.allowed).toBe(false);
    expect(tier3.health.status).toBe('degraded');
    expect(tier3.reason).toMatch(/Fail-closed Tier gate/i);
  });

  it('supports install -> mount -> tool registration -> unmount -> uninstall lifecycle', async () => {
    const registered: string[] = [];
    const unregistered: string[] = [];
    const marketplace = new ConnectorMarketplace({
      connectorsDir,
      onRegisterTool: (_id, tool) => {
        registered.push(tool.name);
      },
      onUnregisterTool: (_id, name) => {
        unregistered.push(name);
      },
    });
    marketplace.discover();

    // Mounting before install fails closed
    await expect(marketplace.mount('google-sheets')).rejects.toThrow(/not installed/i);

    // Install and mount
    await marketplace.install('google-sheets', { config: { mockMode: true } });
    expect(marketplace.isInstalled('google-sheets')).toBe(true);
    expect(marketplace.isMounted('google-sheets')).toBe(false);

    const instance = await marketplace.mount('google-sheets');
    expect(marketplace.isMounted('google-sheets')).toBe(true);
    expect(instance.listTools().map((t) => t.name)).toEqual(['sheets_read_range', 'sheets_append_row']);
    expect(registered).toEqual(['sheets_read_range', 'sheets_append_row']);
    expect(marketplace.listActiveTools()).toHaveLength(2);

    const health = await marketplace.health('google-sheets');
    expect(health['google-sheets'].status).toBe('ok');

    // Unmount removes all tools cleanly
    expect(await marketplace.unmount('google-sheets')).toBe(true);
    expect(marketplace.isMounted('google-sheets')).toBe(false);
    expect(marketplace.listActiveTools()).toHaveLength(0);
    expect(unregistered).toEqual(['sheets_read_range', 'sheets_append_row']);

    // Uninstall removes from installed registry
    expect(await marketplace.uninstall('google-sheets')).toBe(true);
    expect(marketplace.isInstalled('google-sheets')).toBe(false);
  });

  it('persists installed connectors across restarts via statePath', async () => {
    const statePath = join(tempDir, 'connectors.json');
    const mp1 = new ConnectorMarketplace({ connectorsDir, statePath });
    mp1.discover();
    await mp1.install('cloud-workspace', { config: { mockMode: true } });

    const mp2 = new ConnectorMarketplace({ connectorsDir, statePath });
    mp2.discover();
    expect(mp2.isInstalled('cloud-workspace')).toBe(true);
    expect(mp2.listInstalled().map((r) => r.id)).toEqual(['cloud-workspace']);

    await mp2.mount('cloud-workspace');
    expect(mp2.isMounted('cloud-workspace')).toBe(true);
    await mp2.uninstall('cloud-workspace');
    expect(mp2.isMounted('cloud-workspace')).toBe(false);
    expect(mp2.isInstalled('cloud-workspace')).toBe(false);
  });

  it('rejects invalid connector config on install (Zod validation)', async () => {
    const marketplace = new ConnectorMarketplace({ connectorsDir });
    marketplace.discover();

    await expect(
      marketplace.install('serafort', {
        config: {
          baseUrl: 'not-a-url',
          tenantId: 'arelis',
          observer: {
            token: 'wrong_prefix_token',
            agentDid: 'not-a-did',
            signingSecret: 'short',
          },
        },
      })
    ).rejects.toThrow(/Invalid configuration for connector "serafort"/);
  });
});
