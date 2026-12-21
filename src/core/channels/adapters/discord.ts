/**
 * Discord Interactions & REST Channel Adapter.
 *
 * Enforces fail-closed Ed25519 signature verification (`X-Signature-Ed25519` +
 * `X-Signature-Timestamp` over `timestamp + rawBody`), handles Discord PING (type 1)
 * handshakes, normalises slash/message interactions into `InboundMessage`, and
 * dispatches outbound replies via Discord REST API v10.
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { ChannelAdapter, InboundMessage, OutboundMessage } from '../types.js';

export interface DiscordAdapterOptions {
  botToken?: string;
  /** Hex-encoded 32-byte Ed25519 application public key (`DISCORD_PUBLIC_KEY`). */
  publicKeyHex?: string;
  alertChannelId?: string;
  fetch?: typeof fetch;
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function oneHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export class DiscordAdapter implements ChannelAdapter {
  readonly id = 'discord' as const;
  readonly name = 'Discord Bot';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void = () => {};

  /** Exposed for `authenticateWebhookRequest` fail-closed check. */
  readonly signingSecret?: string;
  private readonly botToken?: string;
  private readonly alertChannelId?: string;
  private readonly sendHttp: typeof fetch;

  constructor(options: DiscordAdapterOptions = {}) {
    this.botToken = options.botToken?.trim();
    this.signingSecret = options.publicKeyHex?.trim();
    this.alertChannelId = options.alertChannelId?.trim();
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

  /** Verifies Discord's Ed25519 interaction signature (`X-Signature-Ed25519` over `timestamp + rawBody`). */
  verifyRequest(
    rawBody: string | Buffer,
    headers: Record<string, string | string[] | undefined>
  ): boolean {
    if (!this.signingSecret) return false;
    const sigHex = oneHeader(headers['x-signature-ed25519'])?.trim();
    const timestamp = oneHeader(headers['x-signature-timestamp'])?.trim();
    if (!sigHex || !timestamp) return false;

    try {
      const pubBytes = Buffer.from(this.signingSecret, 'hex');
      const sigBytes = Buffer.from(sigHex, 'hex');
      if (pubBytes.length !== 32 || sigBytes.length !== 64) return false;
      const keyObj = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]),
        format: 'der',
        type: 'spki',
      });
      const payloadBuf = Buffer.concat([
        Buffer.from(timestamp, 'utf8'),
        Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8'),
      ]);
      return cryptoVerify(null, payloadBuf, keyObj, sigBytes);
    } catch {
      return false;
    }
  }

  /** Handles an authenticated Discord Interaction webhook payload. */
  async handlePayload(
    payload: any,
    _headers?: Record<string, string | string[] | undefined>
  ): Promise<{ ok: boolean; status?: number; type?: number }> {
    if (!payload || typeof payload !== 'object') {
      return { ok: false, status: 400 };
    }
    // Discord PING handshake
    if (payload.type === 1) {
      return { ok: true, status: 200, type: 1 };
    }

    const user = payload.member?.user ?? payload.user ?? {};
    const channelId = String(payload.channel_id ?? this.alertChannelId ?? 'discord');
    const cmdName = payload.data?.name ? `/${payload.data.name}` : '';
    const optText = Array.isArray(payload.data?.options)
      ? payload.data.options.map((o: any) => String(o.value ?? '')).filter(Boolean).join(' ')
      : '';
    const text = (payload.content ?? [cmdName, optText].filter(Boolean).join(' ')).trim();

    if (text) {
      const inbound: InboundMessage = {
        channel: 'discord',
        threadId: channelId,
        userId: String(user.id ?? 'discord-user'),
        userName: user.username ? String(user.username) : undefined,
        text,
        kind: text.startsWith('/') ? 'command' : 'text',
        replyTo: payload.id ? String(payload.id) : undefined,
        raw: payload,
        timestamp: Date.now(),
      };
      this.onMessage(inbound);
    }

    return { ok: true, status: 200 };
  }

  async send(threadId: string, message: OutboundMessage): Promise<void> {
    if (message.silent || !this.botToken) return;
    const channel = threadId || this.alertChannelId;
    if (!channel) return;
    const content = (message.markdown ?? message.text).slice(0, 2000);
    const res = await this.sendHttp(`https://discord.com/api/v10/channels/${encodeURIComponent(channel)}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bot ${this.botToken}`,
      },
      body: JSON.stringify({ content }),
    });
    if (!res.ok) {
      throw new Error(`Discord send failed (${res.status})`);
    }
  }
}
