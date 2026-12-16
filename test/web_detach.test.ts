import { describe, it, expect, afterEach } from 'vitest';
import { WebAdapter, useWebAdapter } from '../src/core/channels/adapters/web.js';
import { route as repliesRoute } from '../src/core/server/routes/chat_replies.js';
import { route as chatRoute } from '../src/core/server/routes/chat.js';
import type { InboundMessage } from '../src/core/channels/index.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An adapter whose pipeline is us: we see what it was asked and answer when we choose. */
function adapterWith(options: ConstructorParameters<typeof WebAdapter>[0]) {
  const adapter = new WebAdapter(options);
  const seen: InboundMessage[] = [];
  adapter.onMessage = (m) => void seen.push(m);
  return { adapter, seen };
}

describe('a slow web chat turn is detached instead of holding the request open', () => {
  afterEach(() => useWebAdapter(undefined));

  it('answers with a notice after the detach delay, keeps the turn running, and hands over the real answer when it comes', async () => {
    const { adapter, seen } = adapterWith({ timeoutMs: 5000, detachMs: 30 });
    const started = Date.now();
    const first = await adapter.dispatch('summarise the audit', 'u1');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(first).toMatchObject({ detached: true });
    expect(first.messageId).toBeTruthy();
    expect(adapter.detachedReply(first.messageId!)).toEqual({ status: 'pending' });

    // the pipeline finishes later; the late answer is kept, not dropped as an orphan
    await adapter.send(seen[0].threadId, { text: 'the audit says NO-GO', replyTo: seen[0].replyTo });
    expect(adapter.detachedReply(first.messageId!)).toEqual({ status: 'ready', reply: expect.objectContaining({ text: 'the audit says NO-GO' }) });
    expect(adapter.detachedReply('nope')).toEqual({ status: 'unknown' });
  });

  it('does not detach a turn that answers in time, a streamed turn, or when switched off', async () => {
    const quick = adapterWith({ timeoutMs: 5000, detachMs: 200 });
    const fast = quick.adapter.dispatch('hi', 'u');
    await quick.adapter.send(quick.seen[0].threadId, { text: 'hello', replyTo: quick.seen[0].replyTo });
    expect(await fast).toEqual({ text: 'hello', replyTo: quick.seen[0].replyTo });
    expect((await fast).detached).toBeUndefined();

    const streaming = adapterWith({ timeoutMs: 400, detachMs: 20 });
    const streamed = streaming.adapter.dispatch('hi', 'u', { onToken: () => {} });
    await wait(80);
    expect(streaming.adapter.detachedReply(streaming.seen[0].replyTo!)).toEqual({ status: 'unknown' });
    expect((await streamed).text).toMatch(/timed out/);

    const off = adapterWith({ timeoutMs: 150, detachMs: 0 });
    expect(await off.adapter.dispatch('hi', 'u')).toMatchObject({ text: expect.stringMatching(/timed out/) });
  });

  it('keeps the timeout notice for a detached turn that never answers', async () => {
    const { adapter } = adapterWith({ timeoutMs: 120, detachMs: 20 });
    const first = await adapter.dispatch('hi', 'u');
    await wait(220);
    expect(adapter.detachedReply(first.messageId!)).toMatchObject({ status: 'ready', reply: { text: expect.stringMatching(/timed out/) } });
  });
});

describe('the HTTP routes', () => {
  afterEach(() => useWebAdapter(undefined));
  const call = async (r: typeof repliesRoute, url: string) => {
    const out: { status?: number; body?: any } = {};
    await r.handler({ url: new URL(url, 'http://x'), sendJson: (_res: unknown, status: number, body: unknown) => Object.assign(out, { status, body }), res: {}, req: { headers: {} }, services: {} } as any);
    return out;
  };

  it('POST /api/chat answers 202 with where to look; GET /api/chat/replies reports pending, then ready', async () => {
    const { adapter, seen } = adapterWith({ timeoutMs: 5000, detachMs: 20 });
    const out: { status?: number; body?: any } = {};
    await chatRoute.handler({
      readJson: async () => ({ message: 'long job', sessionId: 's1' }),
      sendJson: (_res: unknown, status: number, body: unknown) => Object.assign(out, { status, body }),
      res: {},
      req: { headers: {} },
      services: {},
    } as any);
    expect(out.status).toBe(202);
    expect(out.body).toMatchObject({ detached: true, threadId: 's1', pollUrl: expect.stringContaining('/api/chat/replies?messageId=') });

    const url = out.body.pollUrl as string;
    expect(await call(repliesRoute, url)).toMatchObject({ status: 202, body: { status: 'pending' } });
    await adapter.send(seen[0].threadId, { text: 'done', replyTo: seen[0].replyTo });
    expect(await call(repliesRoute, url)).toMatchObject({ status: 200, body: { status: 'ready', reply: 'done' } });
    expect(await call(repliesRoute, '/api/chat/replies?messageId=zzz')).toMatchObject({ status: 404 });
    expect(await call(repliesRoute, '/api/chat/replies')).toMatchObject({ status: 400 });
  });
});
