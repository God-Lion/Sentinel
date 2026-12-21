/**
 * WhatsApp Cloud API Channel Adapter.
 *
 * Enforces fail-closed constant-time HMAC-SHA256 verification (`X-Hub-Signature-256`),
 * supports Meta webhook verification challenges (`hub.verify_token`), extracts
 * inbound messages from `entry[].changes[].value.messages[]`, and sends replies
 * through the WhatsApp Cloud Graph API.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChannelAdapter, InboundMessage, OutboundMessage } from '../types.js';

export interface WhatsAppAdapterOptions {
  accessToken?: string;
  phoneNumberId?: string;
  /** Meta App Secret used to verify `X-Hub-Signature-256`. */
  appSecret?: string;
  /** Token matched during `GET` webhook verification handshake (`hub.verify_token`). */
  verifyToken?: string;
  defaultToPhone?: string;
  fetch?: typeof fetch;
}

function oneHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export class WhatsAppAdapter implements ChannelAdapter {
  readonly id = 'whatsapp' as const;
  readonly name = 'WhatsApp Cloud API';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void = () => {};

  /** Exposed for `authenticateWebhookRequest` fail-closed check. */
  readonly signingSecret?: string;
  private readonly accessToken?: string;
  private readonly phoneNumberId?: string;
  private readonly verifyToken?: string;
  private readonly defaultToPhone?: string;
  private readonly sendHttp: typeof fetch;

  constructor(options: WhatsAppAdapterOptions = {}) {
    this.accessToken = options.accessToken?.trim();
    this.phoneNumberId = options.phoneNumberId?.trim();
    this.signingSecret = options.appSecret?.trim() || options.verifyToken?.trim();
    this.verifyToken = options.verifyToken?.trim();
    this.defaultToPhone = options.defaultToPhone?.trim();
    this.sendHttp = options.fetch ?? fetch;
  }

  get connected(): boolean {
    return this._connected;
  }

  async start(): Promise<void> {
    this._connected = true;
  }

  async stop(): Promise<void> {
    this._connected = false;
  }

  /** Constant-time HMAC-SHA256 verification of Meta's `X-Hub-Signature-256: sha256=<hex>`. */
  verifyRequest(
    rawBody: string | Buffer,
    headers: Record<string, string | string[] | undefined>
  ): boolean {
    if (!this.signingSecret) return false;
    const header = oneHeader(headers['x-hub-signature-256'])?.trim();
    if (!header || !header.startsWith('sha256=')) return false;

    const givenHex = header.slice(7);
    const expectedHex = createHmac('sha256', this.signingSecret).update(rawBody).digest('hex');
    const a = Buffer.from(givenHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Verifies Meta's initial webhook subscription challenge. */
  verifyChallenge(query: Record<string, string | undefined>): { ok: boolean; challenge?: string } {
    if (!this.verifyToken) return { ok: false };
    if (query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === this.verifyToken && query['hub.challenge']) {
      return { ok: true, challenge: query['hub.challenge'] };
    }
    return { ok: false };
  }

  /** Parses an authenticated WhatsApp Cloud API webhook payload into `InboundMessage` events. */
  async handlePayload(
    payload: any,
    _headers?: Record<string, string | string[] | undefined>
  ): Promise<{ ok: boolean; status?: number; count?: number }> {
    const entries = Array.isArray(payload?.entry) ? payload.entry : [];
    let count = 0;

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change?.value;
        const contacts: any[] = Array.isArray(value?.contacts) ? value.contacts : [];
        const contactByWaId = new Map<string, any>();
        for (const c of contacts) {
          if (c?.wa_id) contactByWaId.set(String(c.wa_id), c);
        }
        const messages: any[] = Array.isArray(value?.messages) ? value.messages : [];

        for (const m of messages) {
          const from = String(m.from ?? '');
          const text = String(m.text?.body ?? '').trim();
          if (!from || !text) continue;
          const contact = contactByWaId.get(from);
          const inbound: InboundMessage = {
            channel: 'whatsapp',
            threadId: from,
            userId: from,
            userName: contact?.profile?.name ? String(contact.profile.name) : undefined,
            text,
            kind: text.startsWith('/') ? 'command' : 'text',
            replyTo: m.id ? String(m.id) : undefined,
            raw: m,
            timestamp: m.timestamp ? Number(m.timestamp) * 1000 : Date.now(),
          };
          this.onMessage(inbound);
          count++;
        }
      }
    }

    return { ok: true, status: 200, count };
  }

  async send(threadId: string, message: OutboundMessage): Promise<void> {
    if (message.silent || !this.accessToken || !this.phoneNumberId) return;
    const to = threadId || this.defaultToPhone;
    if (!to) return;
    const url = `https://graph.facebook.com/v20.0/${encodeURIComponent(this.phoneNumberId)}/messages`;
    const res = await this.sendHttp(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: (message.text || message.markdown || '').slice(0, 4096) },
      }),
    });
    if (!res.ok) {
      throw new Error(`WhatsApp send failed (${res.status})`);
    }
  }
}
