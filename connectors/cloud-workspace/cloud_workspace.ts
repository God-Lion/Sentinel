/**
 * Cloud Workspace & Business SaaS Connector Helpers.
 *
 * Enables agents to read and write directly to cloud drives (Google Drive,
 * Microsoft OneDrive, Notion), cloud spreadsheets/docs/slides, and query
 * SaaS business platforms (QuickBooks, Xero, Stripe, Jira, Linear, Asana).
 */
import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { ComposioClient, type ComposioClientOptions } from '../composio/client.js';

export interface CloudDocument {
  id: string;
  name: string;
  mimeType: string;
  content: string;
  webViewLink?: string;
  updatedAt?: string;
}

export class CloudWorkspaceHelper {
  private readonly composio: ComposioClient;

  constructor(composio?: ComposioClient | ComposioClientOptions) {
    if (composio instanceof ComposioClient) {
      this.composio = composio;
    } else {
      this.composio = new ComposioClient(composio);
    }
  }

  // ==========================================================================
  // Cloud Drive Operations (Google Drive, OneDrive, Notion)
  // ==========================================================================

  /**
   * Reads the text or structured content of a cloud-hosted document, sheet, or file.
   */
  async readCloudFile(fileId: string, provider: 'google_drive' | 'onedrive' | 'notion' = 'google_drive'): Promise<CloudDocument> {
    const action = provider === 'onedrive'
      ? 'ONEDRIVE_GET_FILE'
      : provider === 'notion'
      ? 'NOTION_RETRIEVE_PAGE'
      : 'GOOGLE_DRIVE_GET_FILE_CONTENT';

    const result = await this.composio.executeAction(action, { fileId, pageId: fileId });
    if (!result.success) {
      throw new Error(`Failed to read cloud file ${fileId} via ${provider}: ${result.error}`);
    }

    const data = (result.data || {}) as any;
    return {
      id: fileId,
      name: data.name || data.title || fileId,
      mimeType: data.mimeType || 'text/plain',
      content: data.content || data.body || JSON.stringify(data),
      webViewLink: data.webViewLink || data.url,
      updatedAt: data.updatedAt || new Date().toISOString(),
    };
  }

  /**
   * Writes or exports content directly to a cloud document or spreadsheet.
   */
  async writeCloudFile(
    title: string,
    content: string,
    fileType: 'doc' | 'sheet' | 'slide' = 'doc',
    provider: 'google_workspace' | 'microsoft_365' = 'google_workspace'
  ): Promise<{ success: boolean; fileId: string; url?: string }> {
    let action = 'GOOGLE_DOCS_CREATE_DOCUMENT';
    if (provider === 'microsoft_365') {
      action = fileType === 'sheet' ? 'EXCEL_CREATE_WORKBOOK' : 'ONEDRIVE_CREATE_FILE';
    } else {
      if (fileType === 'sheet') action = 'GOOGLE_SHEETS_CREATE_SPREADSHEET';
      if (fileType === 'slide') action = 'GOOGLE_SLIDES_CREATE_PRESENTATION';
    }

    const result = await this.composio.executeAction(action, { title, content });
    if (!result.success) {
      throw new Error(`Failed to write cloud file "${title}" via ${provider}: ${result.error}`);
    }

    const data = (result.data || {}) as any;
    return {
      success: true,
      fileId: data.id || data.fileId || `cloud-${Date.now()}`,
      url: data.webViewLink || data.url || `https://drive.google.com/open?id=${data.id || 'mock'}`,
    };
  }

  // ==========================================================================
  // Accounting SaaS (QuickBooks, Xero, Stripe)
  // ==========================================================================

  async queryAccounting(
    system: 'quickbooks' | 'xero' | 'stripe',
    operation: string,
    params: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const actionMap: Record<string, string> = {
      'quickbooks:balance_sheet': 'QUICKBOOKS_GET_BALANCE_SHEET',
      'quickbooks:invoices': 'QUICKBOOKS_LIST_INVOICES',
      'xero:invoices': 'XERO_GET_INVOICES',
      'xero:bank_transactions': 'XERO_GET_BANK_TRANSACTIONS',
      'stripe:charges': 'STRIPE_LIST_CHARGES',
      'stripe:balance': 'STRIPE_GET_BALANCE',
    };

    const action = actionMap[`${system}:${operation}`] || `${system.toUpperCase()}_EXECUTE`;
    const result = await this.composio.executeAction(action, params);
    if (!result.success) {
      throw new Error(`Failed to query ${system} ${operation}: ${result.error}`);
    }
    return (result.data || {}) as Record<string, unknown>;
  }

  // ==========================================================================
  // Project Management SaaS (Jira, Linear, Asana)
  // ==========================================================================

  async syncProjectManagement(
    system: 'jira' | 'linear' | 'asana',
    operation: 'list' | 'create',
    payload: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const actionName = `${system.toUpperCase()}_${operation.toUpperCase()}_ISSUE`;
    const result = await this.composio.executeAction(actionName, payload);
    if (!result.success) {
      throw new Error(`Failed ${system} ${operation}: ${result.error}`);
    }
    return (result.data || {}) as Record<string, unknown>;
  }
}

// ============================================================================
// ADK Function Tools for Business Agents
// ============================================================================

export const cloudReadFileTool = new FunctionTool({
  name: 'cloud_read_file',
  description: '[READ] Reads documents, sheets, or pages from cloud drives (Google Drive, Microsoft OneDrive, Notion).',
  parameters: z.object({
    fileId: z.string().describe('Cloud file or page ID to retrieve'),
    provider: z.enum(['google_drive', 'onedrive', 'notion']).default('google_drive').describe('Target cloud storage provider'),
  }),
  execute: async ({ fileId, provider }: { fileId: string; provider: 'google_drive' | 'onedrive' | 'notion' }) => {
    const helper = new CloudWorkspaceHelper();
    try {
      const doc = await helper.readCloudFile(fileId, provider);
      return { success: true, ...doc };
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) };
    }
  },
});

export const cloudWriteFileTool = new FunctionTool({
  name: 'cloud_write_file',
  description: '[WRITE] Writes outputs directly to cloud documents, spreadsheets, or slides in Google Workspace or Microsoft 365.',
  parameters: z.object({
    title: z.string().describe('Title of the document, sheet, or presentation'),
    content: z.string().describe('Markdown, text, or formatted content payload'),
    fileType: z.enum(['doc', 'sheet', 'slide']).default('doc').describe('Document artifact format'),
    provider: z.enum(['google_workspace', 'microsoft_365']).default('google_workspace').describe('Cloud workspace platform'),
  }),
  execute: async ({ title, content, fileType, provider }: { title: string; content: string; fileType: 'doc' | 'sheet' | 'slide'; provider: 'google_workspace' | 'microsoft_365' }) => {
    const helper = new CloudWorkspaceHelper();
    try {
      const res = await helper.writeCloudFile(title, content, fileType, provider);
      return res;
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) };
    }
  },
});

export const saasAccountingTool = new FunctionTool({
  name: 'saas_accounting_query',
  description: '[READ] Queries financial statements, invoices, and bank transactions from QuickBooks, Xero, or Stripe.',
  parameters: z.object({
    system: z.enum(['quickbooks', 'xero', 'stripe']).describe('Accounting/billing platform'),
    operation: z.string().describe('Operation to run (e.g. balance_sheet, invoices, bank_transactions, charges)'),
    params: z.record(z.string(), z.unknown()).default({}).describe('Filter or query parameters'),
  }),
  execute: async ({ system, operation, params }: { system: 'quickbooks' | 'xero' | 'stripe'; operation: string; params: Record<string, unknown> }) => {
    const helper = new CloudWorkspaceHelper();
    try {
      const data = await helper.queryAccounting(system, operation, params);
      return { success: true, data };
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) };
    }
  },
});

export const saasProjectManagementTool = new FunctionTool({
  name: 'saas_project_sync',
  description: '[INTEGRATION] Reads issues or creates deliverables in Jira, Linear, or Asana.',
  parameters: z.object({
    system: z.enum(['jira', 'linear', 'asana']).describe('PM tool platform'),
    operation: z.enum(['list', 'create']).describe('Action operation: list or create'),
    payload: z.record(z.string(), z.unknown()).default({}).describe('Issue or milestone payload data'),
  }),
  execute: async ({ system, operation, payload }: { system: 'jira' | 'linear' | 'asana'; operation: 'list' | 'create'; payload: Record<string, unknown> }) => {
    const helper = new CloudWorkspaceHelper();
    try {
      const data = await helper.syncProjectManagement(system, operation, payload);
      return { success: true, data };
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) };
    }
  },
});
