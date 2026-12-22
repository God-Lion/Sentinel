/**
 * Composio SaaS Connector Module (External Lego)
 *
 * Mountable via `ConnectorMarketplace`. Exposes `ComposioClient` & `ComposioAuthManager`
 * and registers Composio actions as tools on mount, cleaning them up on unmount.
 */
import { z } from 'zod';
import {
  CONNECTOR_ABI_VERSION,
  type CapabilityTier,
  type ConnectorHostContext,
  type ConnectorInstance,
  type ConnectorManifest,
  type ConnectorModule,
  type ConnectorToolDescriptor,
} from '../sdk/index.js';
import { ComposioClient } from './client.js';
import { ComposioAuthManager } from './auth_manager.js';
import { buildComposioTools, classifyComposioAction } from './tool_bridge.js';

export const ComposioConnectorConfigSchema = z.object({
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
  defaultEntityId: z.string().optional(),
  mockMode: z.boolean().optional(),
  apps: z.array(z.string().min(1)).optional(),
});
export type ComposioConnectorConfig = z.infer<typeof ComposioConnectorConfigSchema>;

export const COMPOSIO_CONNECTOR_MANIFEST: ConnectorManifest = {
  id: 'composio',
  name: 'Composio SaaS Connector',
  version: '1.0.0',
  abiVersion: CONNECTOR_ABI_VERSION,
  category: 'saas-integration',
  trustTier: 'community',
  description:
    'Connects Sentinel to 400+ SaaS apps (Gmail, Slack, GitHub, Jira, Notion, Linear, Stripe, QuickBooks, Xero) via Composio with OAuth2 management and read/write/act tool classification.',
  author: 'Sentinel Marketplace',
  tags: ['composio', 'saas', 'oauth2', 'gmail', 'slack', 'github', 'jira', 'notion'],
  entrypoint: './index.ts',
  capabilities: {
    egressHosts: ['backend.composio.dev'],
    allowLoopback: false,
    requiredEnv: [],
    supportedTiers: ['tier-0', 'tier-1', 'tier-2'],
    supportsApprovalSuspension: false,
  },
  configJsonSchema: z.toJSONSchema(ComposioConnectorConfigSchema) as Record<string, unknown>,
};

export interface ComposioConnectorApi {
  client: ComposioClient;
  auth: ComposioAuthManager;
}

export const composioConnector: ConnectorModule<ComposioConnectorConfig, ComposioConnectorApi> = {
  manifest: COMPOSIO_CONNECTOR_MANIFEST,
  configSchema: ComposioConnectorConfigSchema,

  async mount(ctx: ConnectorHostContext<ComposioConnectorConfig>): Promise<ConnectorInstance<ComposioConnectorApi>> {
    const client = new ComposioClient({
      apiKey: ctx.config.apiKey,
      baseUrl: ctx.config.baseUrl,
      defaultEntityId: ctx.config.defaultEntityId,
      mockMode: ctx.config.mockMode,
      fetch: ctx.fetch,
      log: (level, msg) => ctx.log(level, msg),
    });
    const auth = new ComposioAuthManager(client);
    const disposers: Array<() => void> = [];
    const registeredTools: ConnectorToolDescriptor[] = [];

    const adkTools = await buildComposioTools(client, ctx.config.apps);
    for (const tool of adkTools) {
      const access = classifyComposioAction(tool.name, tool.description);
      const tier: CapabilityTier = access === 'read' ? 'tier-0' : access === 'write' ? 'tier-1' : 'tier-2';
      const descriptor: ConnectorToolDescriptor = {
        name: tool.name,
        description: tool.description,
        tier,
        reversible: access !== 'act',
        handler: tool,
      };
      registeredTools.push(descriptor);
      disposers.push(ctx.registerTool(descriptor));
    }

    return {
      id: COMPOSIO_CONNECTOR_MANIFEST.id,
      api: { client, auth },
      listTools: () => [...registeredTools],
      health: () => ({
        status: client.isConfigured || ctx.config.mockMode ? 'ok' : 'degraded',
        detail: client.isConfigured
          ? 'Composio API key configured'
          : ctx.config.mockMode
          ? 'Running in mock mode'
          : 'COMPOSIO_API_KEY not configured',
      }),
      unmount: () => {
        for (const dispose of disposers) dispose();
        disposers.length = 0;
        registeredTools.length = 0;
      },
    };
  },
};

export default composioConnector;
export * from './client.js';
export * from './tool_bridge.js';
export * from './auth_manager.js';
