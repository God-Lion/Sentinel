import type { ChannelAdapter, ChannelId, InboundMessage } from './types.js';

export interface WebhookDispatchResult {
  ok: boolean;
  status?: number;
  error?: string;
  challenge?: string;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
  return typeof raw === 'string' ? raw.trim() || undefined : undefined;
}

export function extractWebhookDeliveryId(headers: Record<string, string | string[] | undefined>): string | undefined {
  return (
    headerValue(headers, 'idempotency-key') ||
    headerValue(headers, 'x-delivery-id') ||
    headerValue(headers, 'x-github-delivery') ||
    headerValue(headers, 'x-slack-request-id')
  );
}

export async function dispatchWebhookToAdapter(
  adapter: ChannelAdapter,
  channelId: ChannelId,
  payload: unknown,
  headers: Record<string, string | string[] | undefined>,
  deliveryId: string | undefined,
  clock: () => number
): Promise<WebhookDispatchResult> {
  if (typeof (adapter as any).handleWebhookPayload === 'function') {
    const secret =
      typeof headers['x-telegram-bot-api-secret-token'] === 'string'
        ? headers['x-telegram-bot-api-secret-token']
        : undefined;
    return await (adapter as any).handleWebhookPayload(payload, secret);
  }

  if (typeof (adapter as any).handlePayload === 'function') {
    return await (adapter as any).handlePayload(payload, headers);
  }

  const b = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const text = typeof b.text === 'string' ? b.text : typeof b.message === 'string' ? b.message : '';
  const inbound: InboundMessage = {
    channel: channelId,
    threadId: String(b.threadId ?? b.chatId ?? 'webhook'),
    userId: String(b.userId ?? 'webhook'),
    userName: typeof b.userName === 'string' ? b.userName : undefined,
    text,
    kind: text.startsWith('/') ? 'command' : 'text',
    ...(deliveryId && { idempotencyKey: deliveryId }),
    raw: payload,
    timestamp: clock(),
  };

  adapter.onMessage(inbound);
  return { ok: true, status: 200 };
}
