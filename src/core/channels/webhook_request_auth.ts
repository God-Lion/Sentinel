/**
 * Whether a webhook request may reach its channel adapter. Telegram (secret token) and the generic webhook (shared secret) can tell
 * who is calling. Slack and Teams keep a signing secret but do not verify a request with it, so over HTTP they are refused unless
 * unsigned webhooks were allowed. An adapter that checks the request itself (Slack's signature) is authenticated when that check passes.
 * Implementing `handleWebhookPayload` is not authentication: without a secret to check, the payload handler is refused like any other.
 */
import { allowUnsignedWebhooks, UNSIGNED_WEBHOOK_MESSAGE } from '../security/webhook_auth.js';
import type { ChannelAdapter, ChannelId } from './types.js';

export function authenticateWebhookRequest(
  adapter: ChannelAdapter,
  channelId: ChannelId,
  payload: unknown,
  headers: Record<string, string | string[] | undefined>,
  rawBody?: string | Buffer
): { ok: true } | { ok: false; status: number; error: string } {
  const verifies = typeof (adapter as any).verifyRequest === 'function';
  if (verifies && (adapter as any).signingSecret) {
    const signed = (adapter as any).verifyRequest(rawBody ?? JSON.stringify(payload ?? {}), headers);
    if (!signed) return { ok: false, status: 401, error: `Invalid or missing request signature for channel "${channelId}"` };
  }
  const authenticated = verifies
    ? Boolean((adapter as any).signingSecret)
    : typeof (adapter as any).handleWebhookPayload === 'function' || typeof (adapter as any).handlePayload === 'function'
      ? Boolean((adapter as any).webhookSecret || (adapter as any).secret)
      : false;
  if (!authenticated && !allowUnsignedWebhooks()) {
    return { ok: false, status: 401, error: UNSIGNED_WEBHOOK_MESSAGE };
  }
  return { ok: true };
}
