/**
 * Microsoft Teams channel adapter with Adaptive Cards for interactive approvals.
 *
 * Formats governance requests with Action.Submit buttons so managers and accountants
 * can approve or reject initiatives directly inside Teams channels without opening a browser.
 */
import { createHmac } from 'node:crypto';
import { safeEqual, verifyHmacSha256 } from '../../security/webhook_auth.js';
import { extractHeaderValue } from '../ingress_admission.js';
import type { ChannelAdapter, InboundMessage, OutboundMessage, InteractiveApprovalCard } from '../types.js';

const SEEN_EVENTS_MAX = 500;

export interface TeamsAdapterOptions {
  webhookUrl?: string;
  appId?: string;
  appPassword?: string;
  signingSecret?: string;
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
  readonly signingSecret?: string;
  private readonly sendHttp: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly seenEvents = new Set<string>();

  readonly sentHistory: Array<{ threadId: string; message: OutboundMessage; adaptiveCard?: any; sentAt: number }> = [];

  constructor(options: TeamsAdapterOptions = {}) {
    this.webhookUrl = options.webhookUrl || process.env.TEAMS_WEBHOOK_URL;
    this.appId = options.appId || process.env.TEAMS_APP_ID;
    this.appPassword = options.appPassword || process.env.TEAMS_APP_PASSWORD;
    this.signingSecret = options.signingSecret || process.env.TEAMS_SIGNING_SECRET;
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
   * Verifies incoming Teams webhook signatures fail-closed.
   * Supports standard Teams Outgoing Webhook `Authorization: HMAC <base64>` (with either raw UTF-8
   * or base64-encoded signing secret) and `X-Teams-Signature: sha256=<hex>`.
   */
  verifyRequest(rawBody: string | Buffer, headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.signingSecret) return false;
    const authHeader = extractHeaderValue(headers, 'authorization');
    if (authHeader && /^HMAC\s+/i.test(authHeader)) {
      const provided = authHeader.replace(/^HMAC\s+/i, '').trim();
      if (!provided) return false;
      const utf8Digest = createHmac('sha256', this.signingSecret).update(rawBody).digest('base64');
      if (safeEqual(utf8Digest, provided)) return true;
      const b64Key = Buffer.from(this.signingSecret, 'base64');
      if (b64Key.length > 0) {
        const b64Digest = createHmac('sha256', b64Key).update(rawBody).digest('base64');
        if (safeEqual(b64Digest, provided)) return true;
      }
      return false;
    }
    const hexSig = extractHeaderValue(headers, 'x-teams-signature') ?? extractHeaderValue(headers, 'x-hub-signature-256');
    if (hexSig) return verifyHmacSha256(this.signingSecret, rawBody, hexSig);
    return false;
  }

  private firstDelivery(eventId: string | undefined): boolean {
    if (!eventId) return true;
    if (this.seenEvents.has(eventId)) return false;
    this.seenEvents.add(eventId);
    if (this.seenEvents.size > SEEN_EVENTS_MAX) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest !== undefined) this.seenEvents.delete(oldest);
    }
    return true;
  }

  /**
   * Handles incoming webhooks from Teams (Bot Framework or Adaptive Card Action.Submit).
   * The caller has already verified the signature (`verifyRequest`).
   */
  async handlePayload(
    payload: unknown,
    headers: Record<string, string | string[] | undefined> = {}
  ): Promise<{ ok: boolean; status?: number; error?: string; deduplicated?: boolean }> {
    const raw = (typeof payload === 'string' ? JSON.parse(payload) : payload) as any;
    const deliveryId =
      extractHeaderValue(headers, 'idempotency-key') ??
      extractHeaderValue(headers, 'x-delivery-id') ??
      (typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined);
    if (!this.firstDelivery(deliveryId)) {
      return { ok: true, status: 200, deduplicated: true };
    }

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
          ...(deliveryId && { idempotencyKey: deliveryId }),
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
      ...(deliveryId && { idempotencyKey: deliveryId }),
    };

    this.onMessage(inbound);
    return { ok: true, status: 200 };
  }
}
