/**
 * Microsoft Teams channel adapter with Adaptive Cards for interactive approvals.
 *
 * Formats governance requests with Action.Submit buttons so managers and accountants
 * can approve or reject initiatives directly inside Teams channels without opening a browser.
 */
import type { ChannelAdapter, InboundMessage, OutboundMessage, InteractiveApprovalCard } from '../types.js';

export interface TeamsAdapterOptions {
  webhookUrl?: string;
  appId?: string;
  appPassword?: string;
  fetch?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class TeamsAdapter implements ChannelAdapter {
  readonly id = 'teams' as const;
  readonly name = 'Microsoft Teams Bot';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void = () => {};

  readonly webhookUrl?: string;
  readonly appId?: string;
  readonly appPassword?: string;
  private readonly sendHttp: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

  readonly sentHistory: Array<{ threadId: string; message: OutboundMessage; adaptiveCard?: any; sentAt: number }> = [];

  constructor(options: TeamsAdapterOptions = {}) {
    this.webhookUrl = options.webhookUrl || process.env.TEAMS_WEBHOOK_URL;
    this.appId = options.appId || process.env.TEAMS_APP_ID;
    this.appPassword = options.appPassword || process.env.TEAMS_APP_PASSWORD;
    this.sendHttp = options.fetch ?? fetch;
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[TeamsAdapter] ${msg}`);
    });
  }

  get connected(): boolean {
    return this._connected;
  }

  async start(): Promise<void> {
    this._connected = true;
    this.log('info', 'Teams adapter started');
  }

  async stop(): Promise<void> {
    this._connected = false;
  }

  /**
   * Formats an interactive approval card into a Microsoft Teams Adaptive Card.
   */
  static formatAdaptiveCard(card: InteractiveApprovalCard, text: string): Record<string, unknown> {
    return {
      type: 'AdaptiveCard',
      version: '1.4',
      body: [
        {
          type: 'TextBlock',
          text: `🛡️ Governance Checkpoint: ${card.title}`,
          weight: 'Bolder',
          size: 'Medium',
          wrap: true,
        },
        {
          type: 'TextBlock',
          text: card.summary || text,
          wrap: true,
        },
        {
          type: 'FactSet',
          facts: [
            { title: 'Approver Role:', value: card.approverRole || 'Human Reviewer' },
            { title: 'Impact:', value: (card.impact || 'high').toUpperCase() },
            { title: 'Projected Cost:', value: card.budgetImpact || 'Nominal' },
            { title: 'Initiative ID:', value: card.initiativeId },
          ],
        },
      ],
      actions: card.actions.map((act) => ({
        type: 'Action.Submit',
        title: act.label,
        style: act.style === 'danger' ? 'destructive' : act.style === 'primary' ? 'positive' : 'default',
        data: {
          action: act.id,
          initiativeId: card.initiativeId,
        },
      })),
    };
  }

  async send(threadId: string, message: OutboundMessage): Promise<void> {
    const adaptiveCard = message.card
      ? TeamsAdapter.formatAdaptiveCard(message.card, message.text)
      : undefined;

    this.sentHistory.push({
      threadId,
      message,
      adaptiveCard,
      sentAt: Date.now(),
    });

    const targetUrl = this.webhookUrl;
    if (!targetUrl) {
      this.log('info', `Outbound Teams message recorded for thread "${threadId}" (simulated mode)`);
      return;
    }

    try {
      const payload: Record<string, unknown> = adaptiveCard
        ? {
            type: 'message',
            attachments: [
              {
                contentType: 'application/vnd.microsoft.card.adaptive',
                contentUrl: null,
                content: adaptiveCard,
              },
            ],
          }
        : {
            text: message.text,
          };

      const res = await this.sendHttp(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        this.log('warn', `Teams webhook returned status ${res.status}`);
      }
    } catch (err: any) {
      this.log('error', `Failed to send message to Teams: ${err?.message ?? err}`);
      throw err;
    }
  }

  /**
   * Handles incoming webhooks from Teams (Bot Framework or Adaptive Card Action.Submit).
   */
  async handlePayload(payload: unknown): Promise<{ ok: boolean; status?: number; error?: string }> {
    const raw = (typeof payload === 'string' ? JSON.parse(payload) : payload) as any;

    // Check for Adaptive Card submit action
    const data = raw?.value || raw?.data;
    if (data?.initiativeId && data?.action) {
      const decision = String(data.action).toLowerCase();
      const initiativeId = String(data.initiativeId);
      const sender = raw?.from?.name || 'teams_user';
      const threadId = raw?.conversation?.id || 'teams_channel';

      if (decision === 'approve' || decision === 'reject' || decision === 'revise') {
        const guidance = typeof data.guidance === 'string' ? data.guidance.trim() : '';
        const text =
          decision === 'revise'
            ? `/revise ${initiativeId}${guidance ? ` ${guidance}` : ''}`
            : `/${decision} ${initiativeId} Authorized via Microsoft Teams card by ${sender}`;
        const inbound: InboundMessage = {
          channel: 'teams',
          threadId,
          userId: String(raw?.from?.id || 'teams_user'),
          userName: sender,
          text,
          kind: 'command',
          raw: payload,
          timestamp: Date.now(),
          commandSource: 'teams',
          trustTier: 'T2_AUTHENTICATED_USER',
        };
        this.onMessage(inbound);
        return { ok: true, status: 200 };
      }
    }

    // Standard message
    const text = typeof raw?.text === 'string' ? raw.text : '';
    const threadId = String(raw?.conversation?.id || 'teams_channel');
    const userId = String(raw?.from?.id || 'teams_user');
    const userName = raw?.from?.name;

    const inbound: InboundMessage = {
      channel: 'teams',
      threadId,
      userId,
      userName,
      text,
      kind: text.startsWith('/') ? 'command' : 'text',
      raw: payload,
      timestamp: Date.now(),
      commandSource: 'teams',
      trustTier: 'T2_AUTHENTICATED_USER',
    };

    this.onMessage(inbound);
    return { ok: true, status: 200 };
  }
}
