/**
 * Generic Inbound / Outbound Webhook channel adapter.
 *
 * Allows any HTTP client, automation service (Zapier, Make, n8n), or microservice
 * to submit initiatives, commands, or messages, and receive outbound results.
 */
import { safeEqual } from '../../security/webhook_auth.js';
import type { ChannelAdapter, InboundMessage, MessageKind, OutboundMessage } from '../types.js';

export interface WebhookAdapterOptions {
  secret?: string;
  callbackUrl?: string;
  fetch?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  maxRecentSent?: number;
}

export class WebhookAdapter implements ChannelAdapter {
  readonly id = 'webhook' as const;
  readonly name = 'Inbound / Outbound Webhook';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void = () => {};

  readonly secret?: string;
  readonly callbackUrl?: string;
  private readonly sendHttp: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

  readonly sentHistory: Array<{ threadId: string; message: OutboundMessage; sentAt: number }> = [];
  private readonly maxRecentSent: number;

  constructor(options: WebhookAdapterOptions = {}) {
    this.secret = options.secret;
    this.callbackUrl = options.callbackUrl;
    this.sendHttp = options.fetch ?? fetch;
    this.maxRecentSent = options.maxRecentSent ?? 50;
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[WebhookAdapter] ${msg}`);
    });
  }

  get connected(): boolean {
    return this._connected;
  }

  async start(): Promise<void> {
    this._connected = true;
    this.log('info', `Webhook adapter started${this.callbackUrl ? ` (callback: ${this.callbackUrl})` : ''}`);
  }

  async stop(): Promise<void> {
    this._connected = false;
  }

  async send(threadId: string, message: OutboundMessage): Promise<void> {
    const record = { threadId, message, sentAt: Date.now() };
    this.sentHistory.push(record);
    if (this.sentHistory.length > this.maxRecentSent) {
      this.sentHistory.shift();
    }

    const targetUrl = this.callbackUrl;
if (!targetUrl) {
      this.log('info', `Outbound webhook message recorded for thread "${threadId}" (no callback URL configured)`);
      return;
    }

    try {
      const res = await this.sendHttp(targetUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pipeline-channel': 'webhook',
          ...(this.secret ? { 'x-webhook-secret': this.secret } : {}),
        },
        body: JSON.stringify({
          threadId,
          text: message.text,
          markdown: message.markdown,
          replyTo: message.replyTo,
          timestamp: Date.now(),
        }),
      });

      if (!res.ok) {
        this.log('warn', `Outbound webhook callback to ${targetUrl} returned status ${res.status}`);
      }
    } catch (err: any) {
      this.log('error', `Failed to send outbound webhook callback to ${targetUrl}: ${err?.message ?? err}`);
      throw err;
    }
  }

  /** Processes an incoming webhook request */
  async handlePayload(
    body: unknown,
    headers: Record<string, string | string[] | undefined> = {}
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    if (this.secret) {
      const providedSecret = headers['x-webhook-secret']
        || headers['x-hub-signature']
        || (typeof headers.authorization === 'string' && headers.authorization.startsWith('Bearer ') ? headers.authorization.slice(7) : undefined);

      if (typeof providedSecret !== 'string' || !safeEqual(providedSecret, this.secret)) {
        return { ok: false, status: 401, error: 'Unauthorized webhook request' };
      }
    }

    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const text = typeof b.text === 'string' ? b.text
      : typeof b.message === 'string' ? b.message
      : typeof b.prompt === 'string' ? b.prompt
      : typeof body === 'string' ? body
      : '';

    const threadId = String(b.threadId ?? b.chatId ?? b.channel ?? 'default');
    const userId = String(b.userId ?? b.user ?? b.sender ?? 'webhook');
    const userName = typeof b.userName === 'string' ? b.userName : typeof b.user === 'string' ? b.user : undefined;
    const replyTo = typeof b.replyTo === 'string' ? b.replyTo : undefined;

    let kind: MessageKind = 'text';
    if (b.kind === 'voice' || b.kind === 'image' || b.kind === 'file' || b.kind === 'command') {
      kind = b.kind;
    } else if (text.trim().startsWith('/')) {
      kind = 'command';
    }

    const inbound: InboundMessage = {
      channel: 'webhook',
      threadId,
      userId,
      userName,
      text,
      kind,
      replyTo,
      raw: body,
      timestamp: Date.now(),
    };

    this.onMessage(inbound);
    return { ok: true, status: 200 };
  }
}
