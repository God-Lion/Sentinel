import { describe, expect, it, vi } from 'vitest';
import { deliverShapedReply, shapeReplyPlan, stripReasoningTokens } from '../src/core/channels/reply_shaper.js';
import type { ChannelAdapter, OutboundMessage } from '../src/core/channels/types.js';

function fakeAdapter(sendImpl?: (threadId: string, msg: OutboundMessage) => Promise<void>): ChannelAdapter & { sent: OutboundMessage[] } {
  const sent: OutboundMessage[] = [];
  return {
    id: 'slack',
    name: 'Fake Slack',
    connected: true,
    onMessage: () => {},
    start: async () => {},
    stop: async () => {},
    sent,
    send: async (threadId, msg) => {
      if (sendImpl) await sendImpl(threadId, msg);
      sent.push(msg);
    },
  };
}

describe('Phase 3 — Transport-Aware Reply Shaping & Delivery Receipts', () => {
  it('strips closed and truncated reasoning blocks on external channels while keeping final answer', () => {
    const cleaned = stripReasoningTokens('<think>internal plan</think>\nFinal answer here.\n<think>cut off mid-thought');
    expect(cleaned.stripped).toBe(true);
    expect(cleaned.text).toBe('Final answer here.');

    const plan = shapeReplyPlan('slack', 'C1', {
      kind: 'final',
      text: '<reasoning>step 1</reasoning>\nDeployed v2.',
      turnId: 'turn-1',
      runId: 'run-9',
      idempotencyKey: 'idem-1',
    });
    expect(plan.suppressed).toBe(false);
    expect(plan.reasoningStripped).toBe(true);
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0].text).toBe('Deployed v2.');
  });

  it('suppresses progress payloads and NO_REPLY on external channels, but preserves progress on web', () => {
    const extProgress = shapeReplyPlan('telegram', 'T1', { kind: 'progress', text: 'Thinking...' });
    expect(extProgress.suppressed).toBe(true);
    expect(extProgress.suppressionReason).toBe('progress_suppressed_on_external');

    const webProgress = shapeReplyPlan('web', 'W1', { kind: 'progress', text: 'Thinking...' });
    expect(webProgress.suppressed).toBe(false);
    expect(webProgress.chunks[0].text).toBe('Thinking...');

    const silentExt = shapeReplyPlan('slack', 'C1', { kind: 'final', text: '<think>nothing to say</think>\nNO_REPLY' });
    expect(silentExt.suppressed).toBe(true);
  });

  it('always preserves tool_error and media_failure payloads even if body text is empty', () => {
    const toolErr = shapeReplyPlan('slack', 'C1', { kind: 'tool_error', text: '' });
    expect(toolErr.suppressed).toBe(false);
    expect(toolErr.chunks[0].text).toContain('Tool execution failed');

    const mediaErr = shapeReplyPlan('teams', 'T1', {
      kind: 'media_failure',
      text: '',
      mediaError: { name: 'report.pdf', mimeType: 'application/pdf', reason: '413 too large' },
    });
    expect(mediaErr.suppressed).toBe(false);
    expect(mediaErr.chunks[0].text).toContain('report.pdf');
    expect(mediaErr.chunks[0].text).toContain('413 too large');
  });

  it('chunks long fenced markdown for external channels and attaches media only on the final chunk', () => {
    const body = '```ts\n' + 'const x = 1234567890;\n'.repeat(150) + '```';
    const plan = shapeReplyPlan('discord', 'D1', {
      kind: 'final',
      text: body,
      attachments: [{ name: 'out.txt', mimeType: 'text/plain', content: 'hi' }],
    });
    expect(plan.chunks.length).toBeGreaterThan(1);
    for (let i = 0; i < plan.chunks.length; i++) {
      expect(plan.chunks[i].text.length).toBeLessThanOrEqual(2000);
      if (i < plan.chunks.length - 1) {
        expect(plan.chunks[i].attachments).toBeUndefined();
      } else {
        expect(plan.chunks[i].attachments).toHaveLength(1);
      }
    }
  });

  it('downgrades attachment send failure into a media_failure text receipt without swallowing the error', async () => {
    let calls = 0;
    const adapter = fakeAdapter(async (_t, msg) => {
      calls++;
      if (msg.attachments && msg.attachments.length > 0) {
        throw new Error('upload quota exceeded');
      }
    });

    const receipt = await deliverShapedReply(adapter, 'slack', 'C42', {
      kind: 'final',
      text: 'Here is the screenshot.',
      turnId: 'turn-77',
      runId: 'run-88',
      idempotencyKey: 'idem-99',
      attachments: [{ name: 'screen.png', mimeType: 'image/png', content: Buffer.from('png') }],
    });

    expect(calls).toBe(2);
    expect(receipt.delivered).toBe(true);
    expect(receipt.mediaFailed).toBe(true);
    expect(receipt.kind).toBe('media_failure');
    expect(receipt.error).toContain('upload quota exceeded');
    expect(receipt.turnId).toBe('turn-77');
    expect(receipt.runId).toBe('run-88');
    expect(receipt.idempotencyKey).toBe('idem-99');
    expect(adapter.sent).toHaveLength(1);
    expect(adapter.sent[0].kind).toBe('media_failure');
    expect(adapter.sent[0].attachments).toBeUndefined();
    expect(adapter.sent[0].text).toContain('screen.png');
  });

  it('returns suppressed DeliveryReceipt without calling adapter.send for progress on external channels', async () => {
    const spy = vi.fn();
    const adapter = fakeAdapter(spy);
    const receipt = await deliverShapedReply(adapter, 'slack', 'C1', {
      kind: 'progress',
      text: 'working...',
      turnId: 'turn-5',
    });
    expect(spy).not.toHaveBeenCalled();
    expect(receipt.delivered).toBe(false);
    expect(receipt.suppressed).toBe(true);
    expect(receipt.chunksSent).toBe(0);
    expect(receipt.turnId).toBe('turn-5');
  });
});
