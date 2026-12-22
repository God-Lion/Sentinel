/**
 * Cloud Workspace & Business SaaS Connector Module (External Lego)
 */
import { z } from 'zod';
import {
  CONNECTOR_ABI_VERSION,
  type ConnectorHostContext,
  type ConnectorInstance,
  type ConnectorManifest,
  type ConnectorModule,
  type ConnectorToolDescriptor,
} from '../sdk/index.js';
import {
  CloudWorkspaceHelper,
  cloudReadFileTool,
  cloudWriteFileTool,
  saasAccountingTool,
  saasProjectManagementTool,
} from './cloud_workspace.js';

export const CloudWorkspaceConnectorConfigSchema = z.object({
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
  defaultEntityId: z.string().optional(),
  mockMode: z.boolean().optional(),
});
export type CloudWorkspaceConnectorConfig = z.infer<typeof CloudWorkspaceConnectorConfigSchema>;

export const CLOUD_WORKSPACE_CONNECTOR_MANIFEST: ConnectorManifest = {
  id: 'cloud-workspace',
  name: 'Cloud Workspace & Business SaaS Connector',
  version: '1.0.0',
  abiVersion: CONNECTOR_ABI_VERSION,
  category: 'productivity',
  trustTier: 'experimental',
  description:
    'Read/write cloud drives (Google Drive, OneDrive, Notion) and query business SaaS platforms (QuickBooks, Xero, Stripe, Jira, Linear, Asana).',
  author: 'Sentinel Marketplace',
  tags: ['cloud-workspace', 'google-drive', 'onedrive', 'notion', 'stripe', 'quickbooks', 'jira', 'linear'],
  entrypoint: './index.ts',
  capabilities: {
    egressHosts: ['backend.composio.dev'],
    allowLoopback: false,
    requiredEnv: [],
    supportedTiers: ['tier-0', 'tier-1', 'tier-2'],
    supportsApprovalSuspension: false,
  },
  configJsonSchema: z.toJSONSchema(CloudWorkspaceConnectorConfigSchema) as Record<string, unknown>,
};

export const cloudWorkspaceConnector: ConnectorModule<CloudWorkspaceConnectorConfig, CloudWorkspaceHelper> = {
  manifest: CLOUD_WORKSPACE_CONNECTOR_MANIFEST,
  configSchema: CloudWorkspaceConnectorConfigSchema,

  mount(ctx: ConnectorHostContext<CloudWorkspaceConnectorConfig>): ConnectorInstance<CloudWorkspaceHelper> {
    const helper = new CloudWorkspaceHelper({
      apiKey: ctx.config.apiKey,
      baseUrl: ctx.config.baseUrl,
      defaultEntityId: ctx.config.defaultEntityId,
      mockMode: ctx.config.mockMode,
      fetch: ctx.fetch,
    });

    const tools: ConnectorToolDescriptor[] = [
      { name: cloudReadFileTool.name, description: cloudReadFileTool.description, tier: 'tier-0', reversible: true, handler: cloudReadFileTool },
      { name: cloudWriteFileTool.name, description: cloudWriteFileTool.description, tier: 'tier-1', reversible: true, handler: cloudWriteFileTool },
      { name: saasAccountingTool.name, description: saasAccountingTool.description, tier: 'tier-0', reversible: true, handler: saasAccountingTool },
      { name: saasProjectManagementTool.name, description: saasProjectManagementTool.description, tier: 'tier-2', reversible: false, handler: saasProjectManagementTool },
    ];
    const disposers = tools.map((t) => ctx.registerTool(t));

    return {
      id: CLOUD_WORKSPACE_CONNECTOR_MANIFEST.id,
      api: helper,
      listTools: () => [...tools],
      health: () => ({ status: 'ok', detail: 'Cloud Workspace connector mounted' }),
      unmount: () => {
        for (const dispose of disposers) dispose();
      },
    };
  },
};

export default cloudWorkspaceConnector;
export * from './cloud_workspace.js';
