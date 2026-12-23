import {
  CONNECTOR_ABI_VERSION,
  type ConnectorHostContext,
  type ConnectorInstance,
  type ConnectorManifest,
  type ConnectorModule,
  type ConnectorToolDescriptor,
} from '../sdk/index.js';
import { ArelisConnectorClient, type IArelisConnector } from './client.js';
import { ARELIS_JSON_SCHEMAS, ArelisConnectorConfigSchema, type ArelisConnectorConfig } from './schemas.js';

export const ARELIS_CONNECTOR_MANIFEST: ConnectorManifest = {
  id: 'arelis',
  name: 'Arelis Scraper & Submission Connector',
  version: '1.0.0',
  abiVersion: CONNECTOR_ABI_VERSION,
  category: 'jobs-automation',
  trustTier: 'governed',
  description:
    'Fail-closed connector bridging Sentinel to Arelis (scraping/automation/health). Tier 0/1 read+health polling with deduped triage; Tier 2/3 live submission gated by scoped worker token, C1/C2 staging attestations, and 202 + callFingerprint approval.',
  author: 'Sentinel Marketplace',
  tags: ['arelis', 'jobs', 'scraping', 'automation', 'hitl', 'worker-token'],
  entrypoint: './index.ts',
  capabilities: {
    egressHosts: [],
    allowLoopback: true,
    requiredEnv: [],
    supportedTiers: ['tier-0', 'tier-1', 'tier-2', 'tier-3'],
    supportsApprovalSuspension: true,
  },
  configJsonSchema: ARELIS_JSON_SCHEMAS.config as Record<string, unknown>,
};

export const arelisConnector: ConnectorModule<ArelisConnectorConfig, IArelisConnector> = {
  manifest: ARELIS_CONNECTOR_MANIFEST,
  configSchema: ArelisConnectorConfigSchema,

  mount(ctx: ConnectorHostContext<ArelisConnectorConfig>): ConnectorInstance<IArelisConnector> {
    const client = new ArelisConnectorClient({
      config: ctx.config,
      fetch: ctx.fetch,
      onEmit: (topic, payload) => ctx.emit(topic, payload),
    });

    const disposers: Array<() => void> = [];
    const registeredTools: ConnectorToolDescriptor[] = [];
    const register = (tool: ConnectorToolDescriptor) => { registeredTools.push(tool); disposers.push(ctx.registerTool(tool)); };

    // Tier 0/1
    register({
      name: 'arelis_probe_health',
      description: '[TIER-0] Probe Arelis /api/health/detailed and emit deduped ConnectorTriageItems on drift/degradation.',
      tier: 'tier-0',
      reversible: true,
      handler: () => client.probeHealthAndDrift(),
    });
    register({
      name: 'arelis_list_jobs',
      description: '[TIER-0] Read-only jobs listing from Arelis (observer).',
      tier: 'tier-0',
      reversible: true,
      handler: (query?: string) => client.invokeObserverRead(`/api/jobs${query ? `?${query}` : ''}`),
    });
    register({
      name: 'arelis_scrape_status',
      description: '[TIER-1] Read scraping session/status (observer credential; Arelis route may also require worker token).',
      tier: 'tier-1',
      reversible: true,
      handler: (sessionId: string | number) => client.invokeObserverRead(`/api/scraping/session/${encodeURIComponent(String(sessionId))}`),
    });

    // Tier 3 (gated + attestations + 202/callFingerprint)
    if (ctx.config.gated) {
      register({
        name: 'arelis_submit_live_application',
        description: '[TIER-3] Submit a live job application (gated scoped worker token + C1/C2 attestations + HITL 202/callFingerprint).',
        tier: 'tier-3',
        reversible: false,
        inputJsonSchema: ARELIS_JSON_SCHEMAS.submitLiveInput as Record<string, unknown>,
        handler: (input: Parameters<IArelisConnector['submitLiveApplication']>[0]) => client.submitLiveApplication(input),
      });
    }

    ctx.log('info', 'Mounted Arelis connector', { tenantId: ctx.config.tenantId, gatedEnabled: Boolean(ctx.config.gated), toolCount: registeredTools.length });

    return {
      id: ARELIS_CONNECTOR_MANIFEST.id,
      api: client,
      listTools: () => [...registeredTools],
      health: async () => {
        if (client.isContained()) return { status: 'error', detail: 'ARELIS_WORKER_TOKEN_CONTAINED' };
        const probe = await client.probeHealthAndDrift();
        return probe.health;
      },
      unmount: () => { for (const d of disposers) d(); disposers.length = 0; registeredTools.length = 0; ctx.log('info', 'Unmounted Arelis connector'); },
    };
  },
};

export default arelisConnector;
export * from './schemas.js';
export * from './state_store.js';
export * from './client.js';