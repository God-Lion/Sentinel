/**
 * Whether a webhook request may reach its channel adapter. Telegram (secret token), Slack (HMAC-SHA256),
 * Teams (HMAC-SHA256 / signing secret), Discord (Ed25519), WhatsApp (HMAC-SHA256), and generic webhooks
 * must authenticate before entering the pipeline. Payloads exceeding the ingress byte cap are rejected
 * with 413 before parsing/routing.
 *
 * Security rule: signature-verifying adapters MUST receive exact `rawBody` bytes—never silently falling
 * back to `JSON.stringify(payload)` which breaks canonical byte integrity.
 */
import { allowUnsignedWebhooks, UNSIGNED_WEBHOOK_MESSAGE } from '../security/webhook_auth.js';
import { validateWebhookPayloadSize } from './ingress_admission.js';
import type { ChannelAdapter, ChannelId } from './types.js';

export type WebhookAuthResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

/** Strict interface for adapters that cryptographically verify raw webhook bytes. */
export interface VerifiableWebhookAdapter extends ChannelAdapter {
  readonly signingSecret?: string;
  verifyRequest(
    rawBody: string | Buffer,
    headers: Record<string, string | string[] | undefined>
  ): boolean;
}

/** Strict interface for adapters that authenticate webhook payloads via a shared secret. */
export interface SecretWebhookAdapter extends ChannelAdapter {
  readonly webhookSecret?: string;
  readonly secret?: string;
  handleWebhookPayload?: (payload: unknown, secret?: string) => Promise<unknown>;
  handlePayload?: (payload: unknown, headers?: Record<string, string | string[] | undefined>) => Promise<unknown>;
}

export function isVerifiableWebhookAdapter(adapter: ChannelAdapter): adapter is VerifiableWebhookAdapter {
  return typeof (adapter as Partial<VerifiableWebhookAdapter>).verifyRequest === 'function';
}

export function isSecretWebhookAdapter(adapter: ChannelAdapter): adapter is SecretWebhookAdapter {
  const candidate = adapter as Partial<SecretWebhookAdapter>;
  return typeof candidate.handleWebhookPayload === 'function' || typeof candidate.handlePayload === 'function';
}

export function authenticateWebhookRequest(
  adapter: ChannelAdapter,
  channelId: ChannelId,
  payload: unknown,
  headers: Record<string, string | string[] | undefined>,
  rawBody?: string | Buffer
): WebhookAuthResult {
  const sizeCheck = validateWebhookPayloadSize(rawBody, payload);
  if (!sizeCheck.ok) return sizeCheck;

  if (isVerifiableWebhookAdapter(adapter)) {
    if (!adapter.signingSecret) {
      if (allowUnsignedWebhooks()) return { ok: true };
      return { ok: false, status: 401, error: UNSIGNED_WEBHOOK_MESSAGE };
    }
    if (rawBody === undefined) {
      return {
        ok: false,
        status: 401,
        error: `Raw request body is required for signature verification on channel "${channelId}"`,
      };
    }
    if (!adapter.verifyRequest(rawBody, headers)) {
      return { ok: false, status: 401, error: `Invalid or missing request signature for channel "${channelId}"` };
    }
    return { ok: true };
  }

  const authenticated = isSecretWebhookAdapter(adapter)
    ? Boolean(adapter.webhookSecret || adapter.secret)
    : false;

  if (!authenticated && !allowUnsignedWebhooks()) {
    return { ok: false, status: 401, error: UNSIGNED_WEBHOOK_MESSAGE };
  }

  return { ok: true };
}
