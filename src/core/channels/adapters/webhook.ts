/**
 * Generic Inbound / Outbound Webhook channel adapter.
 *
 * Allows any HTTP client, automation service (Zapier, Make, n8n), or microservice
 * to submit initiatives, commands, or messages, and receive outbound results.
 */
import { createHash } from 'node:crypto';
import { allowUnsignedWebhooks, safeEqual } from '../../security/webhook_auth.js';
import { isProductionMode } from '../../security/provenance.js';
import { resolveTrustTier } from '../../security/trust_tiers.js';
import type { ChannelAdapter, CommandSource, InboundMessage, MessageKind, OutboundMessage } from '../types.js';

export interface WebhookAdapterOptions {
  secret?: string;
  callbackUrl?: string;
  fetch?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  maxRecentSent?: number;
  /** How long inbound `Idempotency-Key` / `X-Delivery-Id` values are remembered (default 15 minutes). */
  idempotencyTtlMs?: number;
  /** Clock override for tests. */
  now?: () => number;
  /** Explicit opt-in for unsigned local/test payloads when no `secret` is configured (ignored in production mode). */
  allowUnsigned?: boolean;
}

const DEFAULT_IDEMPOTENCY_TTL_MS = 15 * 60_000;
const MAX_IDEMPOTENCY_KEYS = 2_000;

function extractWebhookText(body: unknown, b: Record<string, unknown>): string {
  if (typeof b.text === 'string' && b.text) return b.text;
  if (typeof b.message === 'string' && b.message) return b.message;
  if (typeof b.prompt === 'string' && b.prompt) return b.prompt;
  return typeof body === 'string' ? body : '';
}

function classifyWebhookCommand(b: Record<string, unknown>, hasSecret: boolean) {
  const rawSource = b.commandSource;
  const isSuppressedSource =
    rawSource === 'external_artifact' || rawSource === 'internal_digest' || rawSource === 'quoted_reply';
  const commandSource: CommandSource = isSuppressedSource ? rawSource : 'webhook';
  const commandInterpretationSuppressed = b.commandInterpretationSuppressed === true || isSuppressedSource;
  const trustTier = resolveTrustTier(commandSource === 'external_artifact' || !hasSecret ? 'external_artifact' : 'webhook');
  return { commandSource, commandInterpretationSuppressed, trustTier };
}

function resolveWebhookKind(b: Record<string, unknown>, text: string): MessageKind {
  if (b.kind === 'voice' || b.kind === 'image' || b.kind === 'file' || b.kind === 'command') {
    return b.kind;
  }
  return text.trim().startsWith('/') ? 'command' : 'text';
}

export class WebhookAdapter implements ChannelAdapter {
  readonly id = 'webhook' as const;
  readonly name = 'Inbound / Outbound Webhook';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void | Promise<void> = () => {};

  readonly secret?: string;
  readonly callbackUrl?: string;
  private readonly allowUnsigned: boolean;
  private readonly sendHttp: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly idempotencyTtlMs: number;
  private readonly now: () => number;
  private readonly seenInboundKeys = new Map<string, number>();

  readonly sentHistory: Array<{ threadId: string; message: OutboundMessage; sentAt: number; idempotencyKey: string }> = [];
  private readonly maxRecentSent: number;

  constructor(options: WebhookAdapterOptions = {}) {
    this.secret = options.secret;
    this.callbackUrl = options.callbackUrl;
    this.allowUnsigned = options.allowUnsigned === true;
    this.sendHttp = options.fetch ?? fetch;
    this.maxRecentSent = options.maxRecentSent ?? 50;
    this.idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    this.now = options.now ?? Date.now;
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

  private pruneInboundKeys(nowMs: number): void {
    for (const [k, expiresAt] of this.seenInboundKeys) {
      if (expiresAt <= nowMs) this.seenInboundKeys.delete(k);
    }
    while (this.seenInboundKeys.size > MAX_IDEMPOTENCY_KEYS) {
      const oldest = this.seenInboundKeys.keys().next().value;
      if (oldest === undefined) break;
      this.seenInboundKeys.delete(oldest);
    }
  }

  async send(threadId: string, message: OutboundMessage): Promise<void> {
    const idempotencyKey = createHash('sha256')
      .update(JSON.stringify([threadId, message.replyTo ?? '', message.text ?? '', message.markdown ?? '']))
      .digest('hex')
      .slice(0, 32);

    const record = { threadId, message, sentAt: this.now(), idempotencyKey };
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
          'idempotency-key': idempotencyKey,
          ...(this.secret ? { 'x-webhook-secret': this.secret } : {}),
        },
        body: JSON.stringify({
          threadId,
          text: message.text,
          markdown: message.markdown,
          replyTo: message.replyTo,
          idempotencyKey,
          timestamp: record.sentAt,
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

  private isAuthorized(headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.secret) {
      return allowUnsignedWebhooks() || (this.allowUnsigned && !isProductionMode());
    }
    const provided =
      headers['x-webhook-secret'] ||
      headers['x-hub-signature'] ||
      (typeof headers.authorization === 'string' && headers.authorization.startsWith('Bearer ')
        ? headers.authorization.slice(7)
        : undefined);
    return typeof provided === 'string' && safeEqual(provided, this.secret);
  }

  private checkInboundDuplicate(headers: Record<string, string | string[] | undefined>, nowMs: number): boolean {
    const rawIdem = headers['idempotency-key'] ?? headers['x-delivery-id'];
    const key = Array.isArray(rawIdem) ? rawIdem[0]?.trim() : rawIdem?.trim();
    if (!key) return false;
    this.pruneInboundKeys(nowMs);
    const existingExpiry = this.seenInboundKeys.get(key);
    if (existingExpiry !== undefined && existingExpiry > nowMs) return true;
    this.seenInboundKeys.set(key, nowMs + this.idempotencyTtlMs);
    return false;
  }

  /** Processes an incoming webhook request, deduplicating retries carrying `Idempotency-Key` or `X-Delivery-Id`. */
  async handlePayload(
    body: unknown,
    headers: Record<string, string | string[] | undefined> = {}
  ): Promise<{ ok: boolean; status?: number; error?: string; deduplicated?: boolean }> {
    if (!this.isAuthorized(headers)) {
      return { ok: false, status: 401, error: 'Unauthorized webhook request' };
    }

    const nowMs = this.now();
    if (this.checkInboundDuplicate(headers, nowMs)) {
      return { ok: true, status: 200, deduplicated: true };
    }

    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const text = extractWebhookText(body, b);
    const { commandSource, commandInterpretationSuppressed, trustTier } = classifyWebhookCommand(b, Boolean(this.secret));
    const kind = resolveWebhookKind(b, text);

    await this.onMessage({
      channel: 'webhook',
      threadId: String(b.threadId ?? b.chatId ?? b.channel ?? 'default'),
      userId: String(b.userId ?? b.user ?? b.sender ?? 'webhook'),
      userName: typeof b.userName === 'string' ? b.userName : typeof b.user === 'string' ? b.user : undefined,
      text,
      kind,
      replyTo: typeof b.replyTo === 'string' ? b.replyTo : undefined,
      raw: body,
      timestamp: nowMs,
      commandSource,
      commandInterpretationSuppressed,
      trustTier,
    });
    return { ok: true, status: 200 };
  }
}
