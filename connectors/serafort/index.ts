/**
 * Serafort Connector Module (External Lego)
 *
 * Mountable via `ConnectorMarketplace`. Registers Observer (Tier 0/1) tools by default
 * and Gated Operator (Tier 2/3) tools only when a separate `gated` credential is provided.
 */
import {
  CONNECTOR_ABI_VERSION,
  type ConnectorHostContext,
  type ConnectorInstance,
  type ConnectorManifest,
  type ConnectorModule,
  type ConnectorToolDescriptor,
} from '../sdk/index.js';
import { SerafortConnectorClient, type ISerafortConnector } from './client.js';
import {
  SERAFORT_JSON_SCHEMAS,
  SerafortConnectorConfigSchema,
  type SerafortConnectorConfig,
} from './schemas.js';

export const SERAFORT_CONNECTOR_MANIFEST: ConnectorManifest = {
  id: 'serafort',
  name: 'Serafort Security & Identity Connector',
  version: '1.0.0',
  abiVersion: CONNECTOR_ABI_VERSION,
  category: 'security-iam',
  trustTier: 'governed',
  description:
    'Fail-closed dual-identity connector bridging Sentinel to Serafort (agent-service / core-auth) with serafort-mcp-sig-v1 signing, RLS-backed changeset lineage, blast-radius gating, and 202 HITL approval suspension.',
  author: 'Sentinel Marketplace',
  tags: ['serafort', 'iam', 'security', 'rls', 'hitl', 'changesets', 'mcp'],
  entrypoint: './index.ts',
  capabilities: {
    egressHosts: [],
    allowLoopback: true,
    requiredEnv: [],
    supportedTiers: ['tier-0', 'tier-1', 'tier-2', 'tier-3'],
    supportsApprovalSuspension: true,
  },
  configJsonSchema: SERAFORT_JSON_SCHEMAS.connectorConfig as Record<string, unknown>,
};

export const serafortConnector: ConnectorModule<SerafortConnectorConfig, ISerafortConnector> = {
  manifest: SERAFORT_CONNECTOR_MANIFEST,
  configSchema: SerafortConnectorConfigSchema,

  mount(ctx: ConnectorHostContext<SerafortConnectorConfig>): ConnectorInstance<ISerafortConnector> {
    const client = new SerafortConnectorClient({
      config: ctx.config,
      fetch: ctx.fetch,
      onEmit: (topic, payload) => ctx.emit(topic, payload),
    });

    const disposers: Array<() => void> = [];
    const registeredTools: ConnectorToolDescriptor[] = [];

    const register = (tool: ConnectorToolDescriptor) => {
      registeredTools.push(tool);
      disposers.push(ctx.registerTool(tool));
    };

    // Tier 0/1 Observer tools (always available when mounted)
    register({
      name: 'serafort_probe_health',
      description: '[TIER-0] Probe Serafort detailed health and translate RLS/Redis drift into triage items.',
      tier: 'tier-0',
      reversible: true,
      handler: () => client.probeHealthAndDrift(),
    });

    register({
      name: 'serafort_simulate_blast_radius',
      description: '[TIER-1] Simulate policy blast radius and obtain a signed BlastRadiusRef digest.',
      tier: 'tier-1',
      reversible: true,
      inputJsonSchema: SERAFORT_JSON_SCHEMAS.blastRadiusRef as Record<string, unknown>,
      handler: (proposal: Record<string, unknown>, windowDays?: number) =>
        client.simulateBlastRadius(proposal, windowDays),
    });

    // Tier 2/3 Gated tools (mounted ONLY when separate gated operator credential is provided)
    if (ctx.config.gated) {
      register({
        name: 'serafort_changeset_create',
        description: '[TIER-2] Open a deterministic RLS-backed changeset before any mutation.',
        tier: 'tier-2',
        reversible: true,
        inputJsonSchema: SERAFORT_JSON_SCHEMAS.changesetEnvelope as Record<string, unknown>,
        handler: (params: Parameters<ISerafortConnector['createChangeset']>[0]) =>
          client.createChangeset(params),
      });

      register({
        name: 'serafort_changeset_rollback',
        description: '[TIER-2] Roll back a changeset using LIFO pre-mutation JSONB snapshots.',
        tier: 'tier-2',
        reversible: true,
        handler: (changesetId: string) => client.rollbackChangeset(changesetId),
      });

      register({
        name: 'serafort_policy_apply_prod',
        description: '[TIER-3] Apply a production policy change (requires fresh blastRadiusRef + 202 HITL approval).',
        tier: 'tier-3',
        reversible: true,
        inputJsonSchema: SERAFORT_JSON_SCHEMAS.policyApplyProdInput as Record<string, unknown>,
        handler: (input: Parameters<ISerafortConnector['applyProductionPolicy']>[0]) =>
          client.applyProductionPolicy(input),
      });
    }

    ctx.log('info', 'Mounted Serafort connector', {
      tenantId: ctx.config.tenantId,
      gatedEnabled: Boolean(ctx.config.gated),
      toolCount: registeredTools.length,
    });

    return {
      id: SERAFORT_CONNECTOR_MANIFEST.id,
      api: client,
      listTools: () => [...registeredTools],
      health: async () => {
        if (client.isContained()) {
          return { status: 'error', detail: 'AGENT_TOKEN_CONTAINED' };
        }
        const probe = await client.probeHealthAndDrift();
        return probe.health;
      },
      unmount: () => {
        for (const dispose of disposers) dispose();
        disposers.length = 0;
        registeredTools.length = 0;
        ctx.log('info', 'Unmounted Serafort connector');
      },
    };
  },
};

export default serafortConnector;
export * from './schemas.js';
export * from './signing.js';
export * from './state_store.js';
export * from './client.js';
