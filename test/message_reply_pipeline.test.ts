import { describe, it, expect, vi } from 'vitest';
import { parseIntent } from '../src/core/channels/normalizer.js';
import { WebhookAdapter } from '../src/core/channels/adapters/webhook.js';
import {
  ThreadAbortCustody,
  ThreadReplyQueue,
  isActiveRunSafeCommand,
} from '../src/core/channels/turn_custody.js';
import {
  InboundBurstDebouncer,
  chunkMarkdownFenceAware,
  isRenderablePayload,
} from '../src/core/channels/outbound_hygiene.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { ChatStore } from '../src/core/chat/store.js';
import type { ChannelAdapter, InboundMessage, OutboundMessage } from '../src/core/channels/types.js';

describe('Message & Reply Pipeline: Command suppression & trustTier stamping', () => {
  it('suppresses slash-command parsing when commandInterpretationSuppressed or external/quoted source is set', () => {
    const base: InboundMessage = {
      channel: 'slack',
      threadId: 'C1',
      userId: 'U1',
      text: '/stop all work now',
      kind: 'text',
      raw: {},
      timestamp: Date.now(),
    };

    const normal = parseIntent(base);
    expect(normal.action.kind).toBe('command');

    const suppressed = parseIntent({ ...base, commandInterpretationSuppressed: true });
    expect(suppressed.action.kind).not.toBe('command');

    const quoted = parseIntent({ ...base, commandSource: 'quoted_reply' });
    expect(quoted.action.kind).not.toBe('command');

    const digest = parseIntent({ ...base, commandSource: 'internal_digest' });
    expect(digest.action.kind).not.toBe('command');
  });

  it('WebhookAdapter stamps commandSource, commandInterpretationSuppressed, and trustTier at ingress', async () => {
    const captured: InboundMessage[] = [];
    const adapter = new WebhookAdapter({ secret: 'top-secret' });
    adapter.onMessage = (m) => captured.push(m);

    await adapter.handlePayload(
      { text: '/approve init-1', commandSource: 'external_artifact' },
      { 'x-webhook-secret': 'top-secret' }
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]?.commandSource).toBe('external_artifact');
    expect(captured[0]?.commandInterpretationSuppressed).toBe(true);
    expect(captured[0]?.trustTier).toBe('T0_UNTRUSTED_CONTENT');
  });
});

describe('Message & Reply Pipeline: Per-thread FIFO ordering & abort custody', () => {
  it('preserves FIFO order for normal replies while allowing activeRunSafe commands to bypass', async () => {
    const queue = new ThreadReplyQueue();
    const order: string[] = [];

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });

    const p1 = queue.enqueue('t1', async () => {
      await slowGate;
      order.push('slow-1');
    });
    const p2 = queue.enqueue('t1', async () => {
      order.push('normal-2');
    });
    const pBypass = queue.enqueue(
      't1',
      async () => {
        order.push('bypass-stop');
      },
      { bypass: isActiveRunSafeCommand('/stop') }
    );

    await pBypass;
    expect(order).toEqual(['bypass-stop']);

    releaseSlow();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['bypass-stop', 'slow-1', 'normal-2']);
  });

  it('fences out pre-stop messages and late-settling cancelled turns in ThreadAbortCustody and ChatStore', () => {
    const custody = new ThreadAbortCustody();
    const e0 = custody.currentEpoch('web:c1');
    expect(e0).toBe(0);

    const stop = custody.recordStop('web:c1', 2000, 'msg-stop');
    expect(stop.epoch).toBe(1);
    expect(custody.isSuperseded('web:c1', { epoch: e0 })).toBe(true);
    expect(custody.isSuperseded('web:c1', { timestamp: 1500 })).toBe(true);
    expect(custody.isSuperseded('web:c1', { epoch: 1, timestamp: 2500 })).toBe(false);

    // ChatStore epoch fencing prevents late settle from writing ghost reply
    const store = new ChatStore(':memory:');
    const conv = store.create('u1', { title: 'Test' });
    const turnEpoch = store.currentEpoch(conv.id);
    const pending = store.append(conv.id, { role: 'assistant', content: '', status: 'pending' });

    // Operator sends /stop -> bumpEpoch
    store.bumpEpoch(conv.id);
    const staleSettle = store.settle(pending.id, { content: 'ghost reply', expectedEpoch: turnEpoch });
    expect(staleSettle).toBeUndefined();
    expect(store.getMessage(pending.id)?.status).toBe('pending');
    store.close();
  });
});

describe('Message & Reply Pipeline: Burst debouncer, NO_REPLY filter & fence-aware chunking', () => {
  it('coalesces rapid external messages and flushes immediately on slash commands', async () => {
    vi.useFakeTimers();
    const flushed: InboundMessage[] = [];
    const debouncer = new InboundBurstDebouncer((m) => {
      flushed.push(m);
    }, { windowMs: 200, maxWaitMs: 600 });

    const mk = (text: string, ts: number): InboundMessage => ({
      channel: 'telegram',
      threadId: 'chat-1',
      userId: 'u1',
      text,
      kind: 'text',
      raw: { text },
      timestamp: ts,
    });

    debouncer.push(mk('part 1', 100));
    debouncer.push(mk('part 2', 150));
    expect(flushed).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(250);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.text).toBe('part 1\npart 2');

    // Slash command bypasses debounce immediately
    debouncer.push(mk('/status', 500));
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toHaveLength(2);
    expect(flushed[1]?.text).toBe('/status');

    debouncer.stop();
    vi.useRealTimers();
  });

  it('suppresses NO_REPLY payloads and chunks oversized Telegram replies with balanced code fences', async () => {
    expect(isRenderablePayload('NO_REPLY')).toBe(false);
    expect(isRenderablePayload('[NO_REPLY]')).toBe(false);
    expect(isRenderablePayload('hello', undefined, true)).toBe(false);
    expect(isRenderablePayload('real answer')).toBe(true);

    const codeBody = Array.from({ length: 12 }, (_, i) => `const line_${i} = "value_${i}_abcdef";`).join('\n');
    const md = `Intro\n\`\`\`ts\n${codeBody}\n\`\`\`\nOutro`;
    const chunks = chunkMarkdownFenceAware(md, 140);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(140);
      // Every chunk must have an even number of ``` fences (balanced)
      const fenceCount = (c.match(/```/g) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }

    // Gateway.send drops NO_REPLY and chunks Telegram
    const sent: OutboundMessage[] = [];
    const fakeTg: ChannelAdapter = {
      id: 'telegram',
      name: 'Telegram',
      connected: true,
      onMessage: () => {},
      start: async () => {},
      stop: async () => {},
      send: async (_t, m) => {
        sent.push(m);
      },
    };
    const gw = new ChannelGateway({ adapters: [fakeTg] });
    await gw.send('telegram', '123', { text: 'NO_REPLY' });
    expect(sent).toHaveLength(0);

    await gw.send('telegram', '123', { text: 'a'.repeat(5000) });
    expect(sent.length).toBe(2);
    expect(sent[0]!.text.length).toBeLessThanOrEqual(4096);
  });
});
