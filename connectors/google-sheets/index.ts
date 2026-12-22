/**
 * Google Sheets Connector Module (External Lego)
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
import { GoogleSheetsHelper, sheetsAppendRowTool, sheetsReadRangeTool } from './sheets.js';

export const GoogleSheetsConnectorConfigSchema = z.object({
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
  defaultEntityId: z.string().optional(),
  mockMode: z.boolean().optional(),
});
export type GoogleSheetsConnectorConfig = z.infer<typeof GoogleSheetsConnectorConfigSchema>;

export const GOOGLE_SHEETS_CONNECTOR_MANIFEST: ConnectorManifest = {
  id: 'google-sheets',
  name: 'Google Sheets Connector',
  version: '1.0.0',
  abiVersion: CONNECTOR_ABI_VERSION,
  category: 'productivity',
  trustTier: 'experimental',
  description: 'Structured read, write, and append operations for Google Sheets spreadsheets using A1 notation.',
  author: 'Sentinel Marketplace',
  tags: ['google-sheets', 'spreadsheets', 'productivity', 'google-workspace'],
  entrypoint: './index.ts',
  capabilities: {
    egressHosts: ['backend.composio.dev'],
    allowLoopback: false,
    requiredEnv: [],
    supportedTiers: ['tier-0', 'tier-1'],
    supportsApprovalSuspension: false,
  },
  configJsonSchema: z.toJSONSchema(GoogleSheetsConnectorConfigSchema) as Record<string, unknown>,
};

export const googleSheetsConnector: ConnectorModule<GoogleSheetsConnectorConfig, GoogleSheetsHelper> = {
  manifest: GOOGLE_SHEETS_CONNECTOR_MANIFEST,
  configSchema: GoogleSheetsConnectorConfigSchema,

  mount(ctx: ConnectorHostContext<GoogleSheetsConnectorConfig>): ConnectorInstance<GoogleSheetsHelper> {
    const helper = new GoogleSheetsHelper({
      apiKey: ctx.config.apiKey,
      baseUrl: ctx.config.baseUrl,
      defaultEntityId: ctx.config.defaultEntityId,
      mockMode: ctx.config.mockMode,
      fetch: ctx.fetch,
    });

    const tools: ConnectorToolDescriptor[] = [
      {
        name: sheetsReadRangeTool.name,
        description: sheetsReadRangeTool.description,
        tier: 'tier-0',
        reversible: true,
        handler: sheetsReadRangeTool,
      },
      {
        name: sheetsAppendRowTool.name,
        description: sheetsAppendRowTool.description,
        tier: 'tier-1',
        reversible: true,
        handler: sheetsAppendRowTool,
      },
    ];
    const disposers = tools.map((t) => ctx.registerTool(t));

    return {
      id: GOOGLE_SHEETS_CONNECTOR_MANIFEST.id,
      api: helper,
      listTools: () => [...tools],
      health: () => ({ status: 'ok', detail: 'Google Sheets connector mounted' }),
      unmount: () => {
        for (const dispose of disposers) dispose();
      },
    };
  },
};

export default googleSheetsConnector;
export * from './sheets.js';
