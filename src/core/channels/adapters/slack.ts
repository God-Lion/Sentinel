/**
 * Slack channel adapter with Block Kit interactive approval cards.
 *
 * Supports inbound message events and interactive block action payloads (button clicks).
 * Formats outbound approval requests with Slack Block Kit buttons for one-click Approve/Reject.
 */
import { createHmac } from 'node:crypto';
import type { ChannelAdapter, InboundMessage, OutboundMessage, InteractiveApprovalCard } from '../types.js';
import { safeEqual } from '../../security/webhook_auth.js';

/** Slack signs each request with a timestamp; one older than this is a replay and is refused. */
const SLACK_MAX_SKEW_SECONDS = 5 * 60;
/** How many recent event ids are remembered to drop the duplicates Slack sends (retries, a message that is also a mention). */
const SEEN_EVENTS_MAX = 500;

export interface SlackAdapterOptions {
  botToken?: string;
  signingSecret?: string;
  webhookUrl?: string;
  fetch?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class SlackAdapter implements ChannelAdapter {
  readonly id = 'slack' as const;
  readonly name = 'Slack Workspace Bot';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void = () => {};

  readonly botToken?: string;
  readonly signingSecret?: string;
  readonly webhookUrl?: string;
  private readonly sendHttp: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

  private readonly seenEvents = new Set<string>();

  readonly sentHistory: Array<{ threadId: string; message: OutboundMessage; blocks?: any[]; sentAt: number }> = [];

  constructor(options: SlackAdapterOptions = {}) {
    this.botToken = options.botToken || process.env.SLACK_BOT_TOKEN;
    this.signingSecret = options.signingSecret || process.env.SLACK_SIGNING_SECRET;
    this.webhookUrl = options.webhookUrl || process.env.SLACK_WEBHOOK_URL;
    this.sendHttp = options.fetch ?? fetch;
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[SlackAdapter] ${msg}`);
    });
  }

  get connected(): boolean {
    return this._connected;
  }

  async start(): Promise<void> {
    this._connected = true;
    this.log('info', 'Slack adapter started');
  }

  async stop(): Promise<void> {
    this._connected = false;
  }

  /**
   * Formats an interactive approval card into Slack Block Kit blocks.
   */
  static formatBlockKitCard(card: InteractiveApprovalCard, text: string): Record<string, unknown>[] {
    const blocks: Record<string, unknown>[] = [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: `🛡️ Governance Checkpoint: ${card.title}`,
          emoji: true,
        },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: card.summary || text,
        },
      },
      {
        type: 'section',
        fields: [
          {
            type: 'mrkdwn',
            text: `*Approver Role:*\n${card.approverRole || 'Human Reviewer'}`,
          },
          {
            type: 'mrkdwn',
            text: `*Impact Level:*\n${(card.impact || 'high').toUpperCase()}`,
          },
          {
            type: 'mrkdwn',
            text: `*Projected Budget:*\n${card.budgetImpact || 'Nominal'}`,
          },
          {
            type: 'mrkdwn',
            text: `*Initiative ID:*\n\`${card.initiativeId}\``,
          },
        ],
      },
      {
        type: 'actions',
        block_id: `approval_actions_${card.initiativeId}`,
        elements: card.actions.map((act) => ({
          type: 'button',
          action_id: `${act.id}_initiative_${card.initiativeId}`,
          text: {
            type: 'plain_text',
            text: act.label,
            emoji: true,
          },
          ...(act.style === 'danger' ? { style: 'danger' } : act.style === 'primary' ? { style: 'primary' } : {}),
          value: JSON.stringify({ initiativeId: card.initiativeId, action: act.id }),
        })),
      },
    ];

    if (card.mutatedFiles?.length) {
      const files = card.mutatedFiles.slice(0, 5).map((f) => `\`${f}\``).join(', ');
      const extra = card.mutatedFiles.length > 5 ? ` (+${card.mutatedFiles.length - 5} more)` : '';
      blocks.splice(3, 0, {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `*Changed files:* ${files}${extra}` }],
      });
    }

    return blocks;
  }

  async send(threadId: string, message: OutboundMessage): Promise<void> {
    const blocks = message.card
      ? SlackAdapter.formatBlockKitCard(message.card, message.text)
      : undefined;

    this.sentHistory.push({
      threadId,
      message,
      blocks,
      sentAt: Date.now(),
    });

    const targetUrl = this.webhookUrl;
    if (!targetUrl && !this.botToken) {
      this.log('info', `Outbound Slack message recorded for thread "${threadId}" (simulated mode)`);
      return;
    }

    try {
      const endpoint = targetUrl || 'https://slack.com/api/chat.postMessage';
      const body = targetUrl
        ? JSON.stringify({
            text: message.text,
            blocks,
            thread_ts: threadId || undefined,
          })
        : JSON.stringify({
            channel: threadId,
            text: message.text,
            blocks,
            thread_ts: message.replyTo,
          });

      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (!targetUrl && this.botToken) {
        headers.authorization = `Bearer ${this.botToken}`;
      }

      const res = await this.sendHttp(endpoint, {
        method: 'POST',
        headers,
        body,
      });

      if (!res.ok) {
        this.log('warn', `Slack API returned status ${res.status}`);
      } else if (!targetUrl) {
        // chat.postMessage answers 200 even when it refused the message ({ ok: false, error: 'not_in_channel' | 'channel_not_found' | ... })
        const result = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
        if (result && result.ok === false) this.log('warn', `Slack refused the message to "${threadId}": ${result.error ?? 'unknown error'}`);
      }
    } catch (err: any) {
      this.log('error', `Failed to send message to Slack: ${err?.message ?? err}`);
      throw err;
    }
  }

  /**
   * Checks `X-Slack-Signature` (`v0=` + HMAC-SHA256 of `v0:<timestamp>:<raw body>` made with the signing secret) and that the
   * timestamp is recent. False when no signing secret is configured: there is nothing to check the request against.
   */
  verifyRequest(rawBody: string | Buffer, headers: Record<string, string | string[] | undefined>, nowMs: number = Date.now()): boolean {
    if (!this.signingSecret) return false;
    const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
    const timestamp = one(headers['x-slack-request-timestamp']);
    const signature = one(headers['x-slack-signature']);
    if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
    if (Math.abs(nowMs / 1000 - Number(timestamp)) > SLACK_MAX_SKEW_SECONDS) return false;
    const expected = 'v0=' + createHmac('sha256', this.signingSecret).update(`v0:${timestamp}:`).update(rawBody).digest('hex');
    return safeEqual(expected, signature);
  }

  /** True the first time an event id is seen; Slack redelivers, and a mention in a channel arrives as both `message` and `app_mention`. */
  private firstDelivery(eventId: unknown): boolean {
    if (typeof eventId !== 'string' || !eventId) return true;
    if (this.seenEvents.has(eventId)) return false;
    this.seenEvents.add(eventId);
    if (this.seenEvents.size > SEEN_EVENTS_MAX) this.seenEvents.delete(this.seenEvents.values().next().value as string);
    return true;
  }

  /** One interactive button click (Approve/Reject) as an inbound command, or `null` when it names no recognised decision. */
  private actionToInbound(act: any, raw: any, payload: unknown): InboundMessage | null {
    let initiativeId = '';
    let decision = '';
    try {
      const val = JSON.parse(act.value || '{}');
      initiativeId = val.initiativeId || '';
      decision = val.action || '';
    } catch {
      if (act.action_id?.startsWith('approve')) decision = 'approve';
      if (act.action_id?.startsWith('reject')) decision = 'reject';
      if (act.action_id?.startsWith('revise')) decision = 'revise';
      initiativeId = act.action_id?.split('_').pop() || '';
    }
    if (!initiativeId || (decision !== 'approve' && decision !== 'reject' && decision !== 'revise')) return null;

    const sender = raw.user?.name || raw.user?.username || raw.user?.id || 'slack_user';
    const threadId = raw.channel?.id || raw.container?.channel_id || 'default';
    const cmdText = decision === 'revise' ? `/revise ${initiativeId}` : `/${decision} ${initiativeId} Authorized via Slack interactive card by ${sender}`;
    return {
      channel: 'slack',
      threadId,
      userId: String(raw.user?.id || 'slack_user'),
      userName: sender,
      text: cmdText,
      kind: 'command',
      raw: payload,
      timestamp: Date.now(),
      commandSource: 'slack',
      trustTier: 'T2_AUTHENTICATED_USER',
    };
  }

  /** A standard message event as an inbound message, or `null` when it should be acked but not acted on. */
  private messageEventToInbound(raw: any, payload: unknown): InboundMessage | null {
    const event = raw?.event || raw;
    // The bot's own replies, other bots, edits and joins are not people talking to it (answering them would loop)
    if (event?.bot_id || event?.subtype) return null;
    if (raw?.event && event.type !== 'message' && event.type !== 'app_mention') return null;
    if (!this.firstDelivery(raw?.event_id)) return null;
    const text = (typeof event?.text === 'string' ? event.text : '').replace(/^\s*<@[A-Z0-9]+>\s*/, '');
    return {
      channel: 'slack',
      threadId: String(event?.channel || 'general'),
      userId: String(event?.user || 'slack_user'),
      text,
      kind: text.startsWith('/') ? 'command' : 'text',
      raw: payload,
      timestamp: Date.now(),
      commandSource: 'slack',
      trustTier: 'T2_AUTHENTICATED_USER',
    };
  }

  /**
   * Handles incoming webhooks from Slack (Events API or interactive button actions).
   * The caller has already verified the signature (`verifyRequest`).
   */
  async handlePayload(payload: unknown, headers: Record<string, string | string[] | undefined> = {}): Promise<{ ok: boolean; status?: number; error?: string; challenge?: string }> {
    const raw = (typeof payload === 'string' ? JSON.parse(payload) : payload) as any;

    // Slack asks the endpoint to echo a challenge when the Request URL is saved
    if (raw?.type === 'url_verification' && typeof raw.challenge === 'string') {
      return { ok: true, status: 200, challenge: raw.challenge };
    }
    // A redelivery of an event already accepted: acknowledge it so Slack stops retrying, do not act on it twice
    if (headers['x-slack-retry-num'] !== undefined) return { ok: true, status: 200 };

    // Handle interactive button clicks (block_actions)
    if (raw?.type === 'block_actions' && Array.isArray(raw?.actions)) {
      for (const act of raw.actions) {
        const inbound = this.actionToInbound(act, raw, payload);
        if (inbound) this.onMessage(inbound);
      }
      return { ok: true, status: 200 };
    }

    // Standard message event
    const inbound = this.messageEventToInbound(raw, payload);
    if (inbound) this.onMessage(inbound);
    return { ok: true, status: 200 };
  }
}
