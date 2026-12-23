/**
 * Composio SDK client wrapper.
 *
 * Provides typed access to Composio's 400+ SaaS connectors (Google Workspace,
 * Slack, GitHub, Jira, Notion, Linear, Salesforce, etc.) with OAuth2 token management.
 */
const SECRET_KEY_RE = /(?:api[_-]?key|token|secret|password|authorization|cookie|credential)/i;

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeLogValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : sanitizeLogValue(v, depth + 1);
  }
  return out;
}

export interface ComposioActionParameter {
  name: string;
  type: string;
  description?: string;
  required?: boolean;
}

export interface ComposioActionDefinition {
  name: string;
  appName: string;
  description: string;
  parameters: Record<string, unknown>;
  responseSchema?: Record<string, unknown>;
}

export interface ConnectedAccount {
  id: string;
  appName: string;
  status: 'ACTIVE' | 'INITIATED' | 'FAILED' | 'EXPIRED';
  entityId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ComposioClientOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultEntityId?: string;
  fetch?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  mockMode?: boolean;
}

export interface ExecutionResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  action: string;
  appName: string;
  simulated?: boolean;
}

export class ComposioClient {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly defaultEntityId: string;
  private readonly sendHttp: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly mockMode: boolean;

  constructor(options: ComposioClientOptions = {}) {
    this.apiKey = options.apiKey || process.env.COMPOSIO_API_KEY;
    this.baseUrl = (options.baseUrl || process.env.COMPOSIO_BASE_URL || 'https://backend.composio.dev/api/v1').replace(/\/+$/, '');
    this.defaultEntityId = options.defaultEntityId || process.env.COMPOSIO_DEFAULT_ENTITY_ID || 'default';
    this.sendHttp = options.fetch ?? fetch;
    this.mockMode = options.mockMode ?? (process.env.MOCK_COMPOSIO === 'true');
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[ComposioClient] ${msg}`);
    });
  }

  get isConfigured(): boolean {
    return Boolean(this.apiKey) && !this.mockMode;
  }

  /**
   * Executes an action on a connected SaaS application via Composio.
   */
  async executeAction<T = unknown>(
    actionName: string,
    params: Record<string, unknown> = {},
    entityId: string = this.defaultEntityId
  ): Promise<ExecutionResult<T>> {
    const appName = actionName.split('_')[0]?.toLowerCase() || 'unknown';

    if (this.mockMode) {
      this.log('info', `Simulating Composio action "${actionName}" for app "${appName}" (mock mode)`);
      const upperAction = actionName.toUpperCase();
      const isSheetsRead = upperAction.includes('GET_SPREADSHEET_VALUES');
      const isSheetsAppend = upperAction.includes('APPEND');
      return {
        success: true,
        action: actionName,
        appName,
        data: {
          simulated: true,
          executed: true,
          action: actionName,
          entityId,
          parameters: sanitizeLogValue(params),
          output: `Mock response for ${actionName}`,
          timestamp: new Date().toISOString(),
          values: isSheetsRead ? [['Item', 'Value'], ['Test', '123']] : undefined,
          ...(isSheetsAppend
            ? {
                updates: {
                  updatedRange: String(params.range ?? 'Sheet1!A1'),
                  updatedRows: Array.isArray(params.values) ? params.values.length : 0,
                },
              }
            : {}),
        } as unknown as T,
        simulated: true,
      };
    }

    if (!this.apiKey) {
      return {
        success: false,
        action: actionName,
        appName,
        error: 'NOT_CONFIGURED: COMPOSIO_API_KEY is not set',
      };
    }

    try {
      const url = `${this.baseUrl}/actions/${encodeURIComponent(actionName)}/execute`;
      const res = await this.sendHttp(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey!,
        },
        body: JSON.stringify({
          entityId,
          ...params,
        }),
      });

      if (!res.ok) {
        let errorText = '';
        try {
          if (typeof res.text === 'function') {
            errorText = await res.text();
          } else if (typeof res.json === 'function') {
            const j = (await res.json()) as any;
            errorText = j.error || JSON.stringify(j);
          }
        } catch {
          errorText = `HTTP ${res.status}`;
        }
        this.log('warn', `Action ${actionName} failed with status ${res.status}: ${errorText}`);
        return {
          success: false,
          action: actionName,
          appName,
          error: `Composio action ${actionName} failed (${res.status}): ${errorText}`,
        };
      }

      const responseJson = (await res.json()) as any;
      return {
        success: true,
        action: actionName,
        appName,
        data: responseJson.data ?? responseJson,
      };
    } catch (err: any) {
      this.log('error', `Failed to execute action ${actionName}: ${err?.message ?? err}`);
      return {
        success: false,
        action: actionName,
        appName,
        error: err?.message ?? String(err),
      };
    }
  }

  /**
   * Lists available action definitions, optionally filtered by application.
   */
  async listActions(appName?: string): Promise<ComposioActionDefinition[]> {
    if (this.mockMode) {
      return this.getBuiltInActionCatalog(appName);
    }

    try {
      const query = appName ? `?appName=${encodeURIComponent(appName)}` : '';
      const url = `${this.baseUrl}/actions${query}`;
      const res = await this.sendHttp(url, {
        headers: {
          'x-api-key': this.apiKey!,
        },
      });

      if (!res.ok) {
        this.log('warn', `Failed to list actions: HTTP ${res.status}, falling back to catalog`);
        return this.getBuiltInActionCatalog(appName);
      }

      const json = (await res.json()) as any;
      const items = Array.isArray(json) ? json : json.items || [];
      return items.map((item: any) => ({
        name: item.name,
        appName: item.appName || item.name.split('_')[0]?.toLowerCase() || 'unknown',
        description: item.description || '',
        parameters: item.parameters || {},
        responseSchema: item.responseSchema,
      }));
    } catch {
      return this.getBuiltInActionCatalog(appName);
    }
  }

  /**
   * Lists all statically cataloged built-in actions.
   */
  listBuiltinActions(): ComposioActionDefinition[] {
    return this.getBuiltInActionCatalog();
  }

  /**
   * Retrieves a specific action definition by name from the catalog.
   */
  getAction(name: string): ComposioActionDefinition | undefined {
    const upper = name.toUpperCase();
    return this.getBuiltInActionCatalog().find((a) => a.name.toUpperCase() === upper);
  }

  /**
   * Retrieves active connected accounts for an entity.
   */
  async getConnectedAccounts(entityId: string = this.defaultEntityId): Promise<ConnectedAccount[]> {
    if (this.mockMode) {
      return [
        {
          id: 'acc_mock_gmail',
          appName: 'gmail',
          status: 'ACTIVE',
          entityId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: 'acc_mock_sheets',
          appName: 'google_sheets',
          status: 'ACTIVE',
          entityId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: 'acc_mock_slack',
          appName: 'slack',
          status: 'ACTIVE',
          entityId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ];
    }

    if (!this.apiKey) return [];

    try {
      const url = `${this.baseUrl}/connectedAccounts?entityId=${encodeURIComponent(entityId)}`;
      const res = await this.sendHttp(url, {
        headers: {
          'x-api-key': this.apiKey!,
        },
      });
      if (!res.ok) return [];
      const json = (await res.json()) as any;
      return (json.items || json || []).map((item: any) => ({
        id: item.id,
        appName: item.appName,
        status: item.status || 'ACTIVE',
        entityId: item.entityId || entityId,
        createdAt: item.createdAt || new Date().toISOString(),
        updatedAt: item.updatedAt || new Date().toISOString(),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Initiates an OAuth2 connection flow for a specific app.
   */
  async initiateConnection(
    appName: string,
    entityId: string = this.defaultEntityId,
    redirectUrl?: string
  ): Promise<{ connectionUrl: string }> {
    if (this.mockMode) {
      const redirectQuery = redirectUrl ? `&redirect_uri=${encodeURIComponent(redirectUrl)}` : '';
      return {
        connectionUrl: `https://mock.composio.dev/connect?app=${encodeURIComponent(appName)}&entity=${encodeURIComponent(entityId)}${redirectQuery}`,
      };
    }

    const url = `${this.baseUrl}/connectedAccounts`;
    const res = await this.sendHttp(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey!,
      },
      body: JSON.stringify({
        appName,
        entityId,
        redirectUrl,
      }),
    });

    if (!res.ok) {
      throw new Error(`Failed to initiate Composio connection for ${appName}: HTTP ${res.status}`);
    }

    const json = (await res.json()) as any;
    return {
      connectionUrl: json.connectionUrl || json.redirectUrl || '',
    };
  }

  private getBuiltInActionCatalog(appName?: string): ComposioActionDefinition[] {
    const catalog: ComposioActionDefinition[] = [
      // Gmail
      {
        name: 'GMAIL_LIST_THREADS',
        appName: 'gmail',
        description: 'Lists email threads matching an optional search query in Gmail.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Gmail search query string (e.g. "from:cfo@acme.com is:unread")' },
            maxResults: { type: 'number', description: 'Maximum number of threads to return (default 10)' },
          },
        },
      },
      {
        name: 'GMAIL_FETCH_MESSAGE',
        appName: 'gmail',
        description: 'Fetches details and body content of a specific Gmail message by ID.',
        parameters: {
          type: 'object',
          properties: {
            messageId: { type: 'string', description: 'The unique message ID' },
          },
          required: ['messageId'],
        },
      },
      {
        name: 'GMAIL_CREATE_DRAFT',
        appName: 'gmail',
        description: 'Creates a draft email in Gmail without sending it.',
        parameters: {
          type: 'object',
          properties: {
            recipientEmail: { type: 'string', description: 'Destination email address' },
            subject: { type: 'string', description: 'Email subject line' },
            body: { type: 'string', description: 'Draft body text' },
          },
          required: ['recipientEmail', 'subject', 'body'],
        },
      },
      {
        name: 'GMAIL_SEND_EMAIL',
        appName: 'gmail',
        description: 'Sends an email immediately to the specified recipients.',
        parameters: {
          type: 'object',
          properties: {
            recipientEmail: { type: 'string', description: 'Destination email address' },
            subject: { type: 'string', description: 'Email subject line' },
            body: { type: 'string', description: 'Email body text' },
          },
          required: ['recipientEmail', 'subject', 'body'],
        },
      },
      {
        name: 'GMAIL_SEND_MESSAGE',
        appName: 'gmail',
        description: 'Sends an email message immediately to the specified recipients.',
        parameters: {
          type: 'object',
          properties: {
            recipientEmail: { type: 'string', description: 'Destination email address' },
            subject: { type: 'string', description: 'Email subject line' },
            body: { type: 'string', description: 'Email body text' },
          },
          required: ['recipientEmail', 'subject', 'body'],
        },
      },

      // Google Sheets
      {
        name: 'GOOGLE_SHEETS_GET_SPREADSHEET_VALUES',
        appName: 'google_sheets',
        description: 'Reads data values from a specified range in a Google Sheet.',
        parameters: {
          type: 'object',
          properties: {
            spreadsheetId: { type: 'string', description: 'The Google Sheet spreadsheet ID' },
            range: { type: 'string', description: 'A1 notation range (e.g. "Sheet1!A1:E20")' },
          },
          required: ['spreadsheetId', 'range'],
        },
      },
      {
        name: 'GOOGLE_SHEETS_BATCH_UPDATE',
        appName: 'google_sheets',
        description: 'Updates cell values in a Google Sheet range.',
        parameters: {
          type: 'object',
          properties: {
            spreadsheetId: { type: 'string', description: 'The Google Sheet spreadsheet ID' },
            range: { type: 'string', description: 'Target range to update' },
            values: { type: 'array', description: 'Matrix of row values' },
          },
          required: ['spreadsheetId', 'range', 'values'],
        },
      },
      {
        name: 'GOOGLE_SHEETS_APPEND_VALUES',
        appName: 'google_sheets',
        description: 'Appends one or more rows to the end of a table in a Google Sheet.',
        parameters: {
          type: 'object',
          properties: {
            spreadsheetId: { type: 'string', description: 'The Google Sheet spreadsheet ID' },
            range: { type: 'string', description: 'A1 notation range anchoring the target table (e.g. "Sheet1!A1")' },
            values: { type: 'array', description: 'Matrix of row values to append' },
            valueInputOption: { type: 'string', description: 'RAW or USER_ENTERED' },
            insertDataOption: { type: 'string', description: 'INSERT_ROWS or OVERWRITE' },
          },
          required: ['spreadsheetId', 'range', 'values'],
        },
      },

      // Slack
      {
        name: 'SLACK_CONVERSATIONS_LIST',
        appName: 'slack',
        description: 'Lists accessible Slack channels and conversations.',
        parameters: {
          type: 'object',
          properties: {
            types: { type: 'string', description: 'public_channel,private_channel' },
          },
        },
      },
      {
        name: 'SLACK_CHAT_POST_MESSAGE',
        appName: 'slack',
        description: 'Posts a chat message to a Slack channel.',
        parameters: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Channel ID or name' },
            text: { type: 'string', description: 'Message text to send' },
          },
          required: ['channel', 'text'],
        },
      },

      // GitHub
      {
        name: 'GITHUB_LIST_REPOSITORIES',
        appName: 'github',
        description: 'Lists repositories accessible to the authenticated account.',
        parameters: {
          type: 'object',
          properties: {
            visibility: { type: 'string', description: 'all | public | private' },
          },
        },
      },
      {
        name: 'GITHUB_CREATE_PULL_REQUEST',
        appName: 'github',
        description: 'Creates a new pull request in a GitHub repository.',
        parameters: {
          type: 'object',
          properties: {
            owner: { type: 'string', description: 'Repository owner' },
            repo: { type: 'string', description: 'Repository name' },
            title: { type: 'string', description: 'PR title' },
            head: { type: 'string', description: 'Branch to merge' },
            base: { type: 'string', description: 'Base branch (e.g. main)' },
            body: { type: 'string', description: 'PR description' },
          },
          required: ['owner', 'repo', 'title', 'head', 'base'],
        },
      },

      // Jira
      {
        name: 'JIRA_SEARCH_ISSUES',
        appName: 'jira',
        description: 'Searches Jira issues using JQL query string.',
        parameters: {
          type: 'object',
          properties: {
            jql: { type: 'string', description: 'Jira Query Language string (e.g. "project = PROJ AND status = Open")' },
            maxResults: { type: 'number', description: 'Max results to return' },
          },
          required: ['jql'],
        },
      },
      {
        name: 'JIRA_CREATE_ISSUE',
        appName: 'jira',
        description: 'Creates a new ticket or issue in a Jira project.',
        parameters: {
          type: 'object',
          properties: {
            projectKey: { type: 'string', description: 'Project key (e.g. "PROJ")' },
            summary: { type: 'string', description: 'Issue summary or title' },
            issueType: { type: 'string', description: 'Task, Bug, Story, etc.' },
            description: { type: 'string', description: 'Issue description' },
          },
          required: ['projectKey', 'summary', 'issueType'],
        },
      },

      // Notion
      {
        name: 'NOTION_SEARCH',
        appName: 'notion',
        description: 'Searches pages and databases in Notion workspace.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search keywords' },
          },
        },
      },
      {
        name: 'NOTION_CREATE_PAGE',
        appName: 'notion',
        description: 'Creates a new page in a Notion database or workspace.',
        parameters: {
          type: 'object',
          properties: {
            parentId: { type: 'string', description: 'Parent page or database ID' },
            title: { type: 'string', description: 'Page title' },
            content: { type: 'string', description: 'Markdown or plain text body' },
          },
          required: ['parentId', 'title'],
        },
      },
    ];

    if (!appName) return catalog;
    const norm = appName.toLowerCase().replace(/[^a-z0-9]/g, '');
    return catalog.filter((c) => c.appName.toLowerCase().replace(/[^a-z0-9]/g, '') === norm);
  }
}
