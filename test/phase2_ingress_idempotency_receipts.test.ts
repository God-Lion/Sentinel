import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { ChannelIdempotencyLedger } from '../src/core/channels/idempotency.js';
import type { ChannelAdapter, InboundMessage, OutboundMessage } from '../src/core/channels/types.js';

function createMockAdapter(id: ChannelAdapter['id'] = 'webhook'): ChannelAdapter & {
  sent: Array<{ threadId: string; message: OutboundMessage }>;
  received: InboundMessage[];
  failNext: boolean;
} {
  let handler: ((msg: InboundMessage) => void) | undefined;
  const sent: Array<{ threadId: string; message: OutboundMessage }> = [];
  const received: InboundMessage[] = [];
  const adapter = {
    id,
    name: `mock-${id}`,
    connected: true,
    signingSecret: 'test-webhook-secret',
    verifyRequest: () => true,
    sent,
    received,
    failNext: false,
    async start() {},
    async stop() {},
    onMessage(msg: InboundMessage) {
      received.push(msg);
      handler?.(msg);
    },
    setMessageHandler(fn: (msg: InboundMessage) => void) {
      handler = fn;
    },
    async send(threadId: string, message: OutboundMessage) {
      if (adapter.failNext) {
        adapter.failNext = false;
        throw new Error('simulated transport failure');
      }
      sent.push({ threadId, message });
    },
  };
  return adapter;
}

describe('Phase 2 — Ingress payload caps, claimable idempotency, and ReplyDispatchReceipt', () => {
  it('enforces webhook payload size cap (413) and deduplicates replayed webhook deliveries', async () => {
    const adapter = createMockAdapter('webhook');
    const gw = new ChannelGateway({ adapters: [adapter] });

    // Oversized webhook rejected fail-closed with 413
    const huge = 'x'.repeat(600 * 1024);
    const oversized = await gw.handleWebhook('webhook', { text: huge }, {}, huge);
    expect(oversized.ok).toBe(false);
    expect(oversized.status).toBe(413);
    expect(adapter.received).toHaveLength(0);

    // Valid webhook with idempotency-key admitted once, replay suppressed
    const payload = { text: '/help', threadId: 't-1', userId: 'u-1' };
    const rawBody = JSON.stringify(payload);
    const first = await gw.handleWebhook(
      'webhook',
      payload,
      { 'idempotency-key': 'wh-evt-001' },
      rawBody
    );
    expect(first.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(gw.getOverview().messageCount).toBe(1);

    const replay = await gw.handleWebhook(
      'webhook',
      payload,
      { 'idempotency-key': 'wh-evt-001' },
      rawBody
    );
    expect(replay.ok).toBe(true);
    expect(replay.deduplicated).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(gw.getOverview().messageCount).toBe(1);
  });

  it('deduplicates inbound messages and outbound replies by idempotencyKey and emits typed outcomes', async () => {
    const adapter = createMockAdapter('slack');
    const gw = new ChannelGateway({ adapters: [adapter] });

    // Outbound delivered receipt
    const r1 = await gw.sendWithReceipt('slack', 'chan-1', {
      text: 'Deploy complete.',
      idempotencyKey: 'out-1',
      turnId: 'turn-abc',
    });
    expect(r1.outcome).toBe('delivered');
    expect(r1.delivered).toBe(true);
    expect(r1.turnId).toBe('turn-abc');
    expect(adapter.sent).toHaveLength(1);

    // Duplicate outbound with same idempotencyKey -> suppressed without re-sending
    const r2 = await gw.sendWithReceipt('slack', 'chan-1', {
      text: 'Deploy complete.',
      idempotencyKey: 'out-1',
    });
    expect(r2.outcome).toBe('suppressed');
    expect(r2.suppressed).toBe(true);
    expect(r2.suppressionReason).toBe('duplicate_idempotency_key');
    expect(adapter.sent).toHaveLength(1);

    // Failed outbound records typed failed receipt and releases idempotency claim for retry
    adapter.failNext = true;
    await expect(
      gw.sendWithReceipt('slack', 'chan-1', { text: 'Retry me', idempotencyKey: 'out-retry' })
    ).rejects.toThrow('simulated transport failure');
    const lastFailed = gw.getLastDeliveryReceipt('slack', 'chan-1');
    expect(lastFailed?.outcome).toBe('failed');
    expect(lastFailed?.error).toContain('simulated transport failure');

    // Retry succeeds because failed claim was released
    const r3 = await gw.sendWithReceipt('slack', 'chan-1', { text: 'Retry me', idempotencyKey: 'out-retry' });
    expect(r3.outcome).toBe('delivered');
    expect(adapter.sent).toHaveLength(2);
  });

  it('supports durable SQLite-backed idempotency ledger across instances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'idem-ledger-'));
    const dbPath = join(dir, 'idem.db');
    try {
      const ledger1 = new ChannelIdempotencyLedger({ dbPath });
      expect(ledger1.claim('webhook', 'evt-99')).toEqual({ claimed: true });
      ledger1.complete('webhook', 'evt-99', { ok: true });
      ledger1.close();

      const ledger2 = new ChannelIdempotencyLedger({ dbPath });
      const second = ledger2.claim('webhook', 'evt-99');
      expect(second.claimed).toBe(false);
      if (!second.claimed) {
        expect(second.status).toBe('completed');
        expect(second.receipt).toEqual({ ok: true });
      }
      ledger2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
