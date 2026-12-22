import { describe, it, expect, vi } from 'vitest';
import {
  ComposioClient,
  ComposioAuthManager,
  classifyComposioAction,
  composioActionToTool,
  buildComposioTools,
} from '../connectors/composio/index.js';
import {
  GoogleSheetsHelper,
  sheetsReadRangeTool,
  sheetsAppendRowTool,
} from '../connectors/google-sheets/index.js';

describe('Phase 2: Composio & SaaS Connectors', () => {
  describe('classifyComposioAction', () => {
    it('correctly classifies read-only actions', () => {
      expect(classifyComposioAction('GMAIL_LIST_MESSAGES', 'List messages in user inbox')).toBe('read');
      expect(classifyComposioAction('GOOGLE_SHEETS_GET_SPREADSHEET_VALUES', 'Get values from range')).toBe('read');
      expect(classifyComposioAction('SLACK_SEARCH_MESSAGES', 'Search public channels')).toBe('read');
      expect(classifyComposioAction('GITHUB_GET_REPOSITORY', 'Fetch repo metadata')).toBe('read');
      expect(classifyComposioAction('JIRA_FIND_ISSUES', 'Query Jira issues using JQL')).toBe('read');
      expect(classifyComposioAction('NOTION_QUERY_DATABASE', 'Query Notion database rows')).toBe('read');
    });

    it('correctly classifies write/draft actions', () => {
      expect(classifyComposioAction('GMAIL_CREATE_DRAFT', 'Create draft email')).toBe('write');
      expect(classifyComposioAction('GOOGLE_SHEETS_BATCH_UPDATE', 'Batch update spreadsheet cells')).toBe('write');
      expect(classifyComposioAction('SLACK_SET_TOPIC', 'Set channel topic')).toBe('write');
      expect(classifyComposioAction('GITHUB_UPDATE_ISSUE', 'Update title or labels of issue')).toBe('write');
    });

    it('correctly classifies high-risk / act actions', () => {
      expect(classifyComposioAction('GMAIL_SEND_MESSAGE', 'Send an email to recipients')).toBe('act');
      expect(classifyComposioAction('SLACK_SEND_MESSAGE', 'Post a message to a channel')).toBe('act');
      expect(classifyComposioAction('GITHUB_CREATE_PULL_REQUEST', 'Create a new PR')).toBe('act');
      expect(classifyComposioAction('GITHUB_DELETE_BRANCH', 'Delete remote git branch')).toBe('act');
      expect(classifyComposioAction('JIRA_DELETE_ISSUE', 'Permanently remove an issue')).toBe('act');
    });

    it('falls back to act on unknown actions for zero-trust safety', () => {
      expect(classifyComposioAction('STRIPE_CHARGE_CUSTOMER', 'Execute financial transaction')).toBe('act');
      expect(classifyComposioAction('CUSTOM_MYSTERY_ACTION', 'Do something completely undefined')).toBe('act');
    });
  });

  describe('ComposioClient', () => {
    it('initializes and lists built-in action catalog', () => {
      const client = new ComposioClient({ mockMode: true });
      const allActions = client.listBuiltinActions();

      expect(allActions.length).toBeGreaterThan(10);
      const apps = new Set(allActions.map(a => a.appName));
      expect(apps.has('gmail')).toBe(true);
      expect(apps.has('google_sheets')).toBe(true);
      expect(apps.has('slack')).toBe(true);
      expect(apps.has('github')).toBe(true);
      expect(apps.has('jira')).toBe(true);
      expect(apps.has('notion')).toBe(true);
    });

    it('filters actions by app name', async () => {
      const client = new ComposioClient({ mockMode: true });
      const sheetsActions = await client.listActions('google_sheets');

      expect(sheetsActions.length).toBeGreaterThan(0);
      sheetsActions.forEach(a => expect(a.appName).toBe('google_sheets'));
      expect(sheetsActions.some(a => a.name === 'GOOGLE_SHEETS_GET_SPREADSHEET_VALUES')).toBe(true);
      expect(sheetsActions.some(a => a.name === 'GOOGLE_SHEETS_BATCH_UPDATE')).toBe(true);
    });

    it('executes actions in mock mode with expected fallback payloads', async () => {
      const client = new ComposioClient({ mockMode: true });

      // Read values mock
      const readRes = await client.executeAction('GOOGLE_SHEETS_GET_SPREADSHEET_VALUES', {
        spreadsheetId: 'sheet-123',
        range: 'A1:C5',
      });
      expect(readRes.success).toBe(true);
      expect(readRes.data).toBeDefined();
      expect(Array.isArray((readRes.data as any).values)).toBe(true);

      // Write mock
      const writeRes = await client.executeAction('GOOGLE_SHEETS_BATCH_UPDATE', {
        spreadsheetId: 'sheet-123',
        range: 'A1:B2',
        values: [['Hello', 'World']],
      });
      expect(writeRes.success).toBe(true);

      // Generic act mock
      const actRes = await client.executeAction('SLACK_SEND_MESSAGE', {
        channel: '#general',
        text: 'Deploy complete',
      });
      expect(actRes.success).toBe(true);
      expect((actRes.data as any).executed).toBe(true);
    });

    it('sends HTTP requests using injected fetch when API key is provided', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { messageId: 'msg_98765' },
        }),
      });

      const client = new ComposioClient({
        apiKey: 'comp_test_key_123',
        fetch: mockFetch as any,
        mockMode: false,
      });

      const res = await client.executeAction('GMAIL_SEND_MESSAGE', {
        to: 'boss@example.com',
        subject: 'Quarterly OKRs',
        body: 'Here is the report.',
      });

      expect(res.success).toBe(true);
      expect(res.data).toEqual({ messageId: 'msg_98765' });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, req] = mockFetch.mock.calls[0];
      expect(url).toContain('/actions/GMAIL_SEND_MESSAGE/execute');
      expect(req.method).toBe('POST');
      expect(req.headers['x-api-key']).toBe('comp_test_key_123');
      expect(JSON.parse(req.body)).toEqual({
        entityId: 'default',
        to: 'boss@example.com',
        subject: 'Quarterly OKRs',
        body: 'Here is the report.',
      });
    });

    it('handles remote API errors gracefully', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({
          error: 'Forbidden: Insufficient OAuth scope',
        }),
      });

      const client = new ComposioClient({
        apiKey: 'comp_test_key',
        fetch: mockFetch as any,
        mockMode: false,
      });

      const res = await client.executeAction('GMAIL_SEND_MESSAGE', { to: 'nobody@example.com' });
      expect(res.success).toBe(false);
      expect(res.error).toContain('Forbidden: Insufficient OAuth scope');
    });

    it('queries connected accounts', async () => {
      const client = new ComposioClient({ mockMode: true });
      const accounts = await client.getConnectedAccounts();

      expect(Array.isArray(accounts)).toBe(true);
      expect(accounts.length).toBeGreaterThan(0);
      expect(accounts[0].status).toBe('ACTIVE');
    });
  });

  describe('ComposioAuthManager', () => {
    it('checks active connection status', async () => {
      const client = new ComposioClient({ mockMode: true });
      const auth = new ComposioAuthManager(client);

      const isConnected = await auth.checkConnection('google_sheets');
      expect(isConnected).toBe(true);

      const fakeConnected = await auth.checkConnection('nonexistent_app_xyz');
      expect(fakeConnected).toBe(false);
    });

    it('initiates OAuth flow with redirect URI', async () => {
      const client = new ComposioClient({ mockMode: true });
      const auth = new ComposioAuthManager(client);

      const flow = await auth.initiateOAuth('slack', 'https://agent.local/auth/callback');
      expect(flow.connectionId).toBeDefined();
      expect(flow.redirectUrl).toContain('slack');
      expect(flow.redirectUrl).toContain('callback');
    });

    it('waits for connection activation', async () => {
      const client = new ComposioClient({ mockMode: true });
      const auth = new ComposioAuthManager(client);

      const active = await auth.waitForConnection('google_sheets', 500, 100);
      expect(active).toBe(true);
    });
  });

  describe('GoogleSheetsHelper', () => {
    it('reads 2D matrix range from spreadsheet', async () => {
      const helper = new GoogleSheetsHelper({ mockMode: true });
      const values = await helper.readRange('sheet-456', 'Sheet1!A1:C2');

      expect(Array.isArray(values)).toBe(true);
      expect(values.length).toBeGreaterThan(0);
    });

    it('updates range with new values', async () => {
      const helper = new GoogleSheetsHelper({ mockMode: true });
      const res = await helper.updateRange('sheet-456', 'Sheet1!A1:B2', [
        ['Item', 'Cost'],
        ['Server', '$250'],
      ]);

      expect(res.success).toBe(true);
    });

    it('appends rows to spreadsheet', async () => {
      const helper = new GoogleSheetsHelper({ mockMode: true });
      const res = await helper.appendRow('sheet-456', 'Transactions', ['2026-10-03', 'Subscription', 49.99]);

      expect(res.success).toBe(true);
    });

    it('executes sheetsReadRangeTool and sheetsAppendRowTool', async () => {
      const prevMock = process.env.MOCK_COMPOSIO;
      process.env.MOCK_COMPOSIO = 'true';
      try {
        const readResult = await (sheetsReadRangeTool as any).execute({
          spreadsheetId: 'sheet-789',
          range: 'Q3!A1:D10',
        });
        expect(readResult.success).toBe(true);
        expect(readResult.values).toBeDefined();

        const appendResult = await (sheetsAppendRowTool as any).execute({
          spreadsheetId: 'sheet-789',
          sheetName: 'AuditLog',
          row: ['Task #101', 'Approved', 'godlion'],
        });
        expect(appendResult.success).toBe(true);
      } finally {
        if (prevMock === undefined) delete process.env.MOCK_COMPOSIO;
        else process.env.MOCK_COMPOSIO = prevMock;
      }
    });

    it('fails loudly with NOT_CONFIGURED when ComposioClient has no API key and mockMode is not enabled', async () => {
      const prevKey = process.env.COMPOSIO_API_KEY;
      const prevMock = process.env.MOCK_COMPOSIO;
      delete process.env.COMPOSIO_API_KEY;
      delete process.env.MOCK_COMPOSIO;
      try {
        const client = new ComposioClient();
        const res = await client.executeAction('SLACK_SEND_MESSAGE', { channel: '#ops', text: 'hi' });
        expect(res.success).toBe(false);
        expect(res.error).toContain('NOT_CONFIGURED');
      } finally {
        if (prevKey !== undefined) process.env.COMPOSIO_API_KEY = prevKey;
        if (prevMock !== undefined) process.env.MOCK_COMPOSIO = prevMock;
      }
    });
  });

  describe('ADK Tool Bridge', () => {
    it('converts ComposioActionDefinition to an ADK FunctionTool with governance tags', async () => {
      const client = new ComposioClient({ mockMode: true });
      const action = client.getAction('GMAIL_SEND_MESSAGE')!;
      expect(action).toBeDefined();

      const tool = composioActionToTool(action, client);
      expect(tool.name).toBe('composio_gmail_send_message');
      expect(tool.description).toContain('[GMAIL - ACT]');

      const runResult = await (tool as any).execute({
        to: 'partner@example.com',
        subject: 'Contract Approval',
      });
      expect(runResult.success).toBe(true);
      expect(runResult.access).toBe('act');
      expect(runResult.appName).toBe('gmail');
    });

    it('builds tools for a subset of connected apps', async () => {
      const client = new ComposioClient({ mockMode: true });
      const tools = await buildComposioTools(client, ['slack', 'github']);

      expect(tools.length).toBeGreaterThan(0);
      const names = tools.map(t => t.name);
      expect(names.some(n => n.includes('slack'))).toBe(true);
      expect(names.some(n => n.includes('github'))).toBe(true);
      expect(names.some(n => n.includes('sheets'))).toBe(false);
    });
  });
});
