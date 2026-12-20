/**
 * Whether a webhook request may reach its channel adapter. Telegram (secret token), Slack (HMAC-SHA256),
 * Teams (HMAC-SHA256 / signing secret), and the generic webhook (shared secret) must authenticate before
 * entering the pipeline. Payloads exceeding the ingress byte cap are rejected with 413 before parsing/routing.
 * Implementing `handleWebhookPayload` is not authentication: without a secret to check, the payload handler
 * is refused unless `PIPELINE_WEBHOOK_ALLOW_UNSIGNED=1` is explicitly set for local dev.
 */
import { allowUnsignedWebhooks, UNSIGNED_WEBHOOK_MESSAGE } from '../security/webhook_auth.js';
import { validateWebhookPayloadSize } from './ingress_admission.js';
import type { ChannelAdapter, ChannelId } from './types.js';

export type WebhookAuthResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

export function authenticateWebhookRequest(
  adapter: ChannelAdapter,
  channelId: ChannelId,
  payload: unknown,
  headers: Record<string, string | string[] | undefined>,
  rawBody?: string | Buffer
): WebhookAuthResult {
  const sizeCheck = validateWebhookPayloadSize(rawBody, payload);
  if (!sizeCheck.ok) return sizeCheck;

  const verifies = typeof (adapter as any).verifyRequest === 'function';
  if (verifies && (adapter as any).signingSecret) {
    const signed = (adapter as any).verifyRequest(rawBody ?? JSON.stringify(payload ?? {}), headers);
    if (!signed) {
      return { ok: false, status: 401, error: `Invalid or missing request signature for channel "${channelId}"` };
    }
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
