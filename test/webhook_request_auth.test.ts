import { afterEach, describe, expect, it } from 'vitest';
import { authenticateWebhookRequest } from '../src/core/channels/webhook_request_auth.js';
import type { ChannelAdapter } from '../src/core/channels/types.js';

/** A minimal adapter: the auth fields are read off it as extra properties, like the real adapters. */
const adapter = (extra: Record<string, unknown> = {}): ChannelAdapter =>
  ({
    id: 'telegram',
    name: 'Telegram',
    connected: true,
    onMessage: () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    send: async () => undefined,
    ...extra,
  }) as unknown as ChannelAdapter;

describe('webhook request authentication', () => {
  afterEach(() => {
    delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
  });

  it('does not treat a payload handler alone as authentication', () => {
    const a = adapter({ handleWebhookPayload: async () => ({ ok: true }) });
    expect(authenticateWebhookRequest(a, 'telegram', {}, {})).toMatchObject({ ok: false, status: 401 });
  });

  it('lets an unsigned payload handler through only with the explicit operator override', () => {
    process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED = '1';
    const a = adapter({ handleWebhookPayload: async () => ({ ok: true }) });
    expect(authenticateWebhookRequest(a, 'telegram', {}, {})).toEqual({ ok: true });
  });

  it('accepts a payload handler that has a webhook secret to check', () => {
    const a = adapter({ handleWebhookPayload: async () => ({ ok: true }), webhookSecret: 's' });
    expect(authenticateWebhookRequest(a, 'telegram', {}, {})).toEqual({ ok: true });
  });

  it('accepts an adapter that verified the request itself with rawBody', () => {
    const a = adapter({ verifyRequest: () => true, signingSecret: 's' });
    expect(authenticateWebhookRequest(a, 'slack', {}, {}, '{}')).toEqual({ ok: true });
  });

  it('refuses a verifiable adapter when rawBody is omitted (never falls back to JSON.stringify)', () => {
    const a = adapter({ verifyRequest: () => true, signingSecret: 's' });
    expect(authenticateWebhookRequest(a, 'slack', {}, {})).toMatchObject({ ok: false, status: 401 });
  });

  it('refuses an adapter whose own verification failed', () => {
    const a = adapter({ verifyRequest: () => false, signingSecret: 's' });
    expect(authenticateWebhookRequest(a, 'slack', {}, {}, '{}')).toMatchObject({ ok: false, status: 401 });
  });

  it('refuses a verifier with no signing secret, because there is nothing to check against', () => {
    const a = adapter({ verifyRequest: () => true });
    expect(authenticateWebhookRequest(a, 'slack', {}, {})).toMatchObject({ ok: false, status: 401 });
  });

  it('accepts a generic payload handler with a shared secret', () => {
    const a = adapter({ handlePayload: async () => ({ ok: true }), secret: 's' });
    expect(authenticateWebhookRequest(a, 'webhook', {}, {})).toEqual({ ok: true });
  });

  it('refuses an adapter with no way to authenticate at all', () => {
    expect(authenticateWebhookRequest(adapter(), 'webhook', {}, {})).toMatchObject({ ok: false, status: 401 });
  });
});
