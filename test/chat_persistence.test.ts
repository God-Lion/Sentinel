import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatStore, DEFAULT_TITLE, titleFrom, useChatStore, chatStoreFromEnv } from '../src/core/chat/store.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { useWebAdapter } from '../src/core/channels/adapters/web.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { route as chatRoute } from '../src/core/server/routes/chat.js';
import { routes as conversationRoutes } from '../src/core/server/routes/chat_conversations.js';

/**
 * Chat persistence: conversations and their messages outlive the page and the process, the model gets its context back after a
 * restart, one conversation never leaks into another, and an answer that arrives after the browser left is still saved.
 */

describe('ChatStore', () => {
  let store: ChatStore;
  let now: number;
  beforeEach(() => {
    now = 1_000;
    store = new ChatStore(':memory:', () => ++now);
  });

  it('titles a new conversation from its first question and keeps a name the person chose', () => {
    const a = store.create();
    expect(a.title).toBe(DEFAULT_TITLE);
    store.append(a.id, { role: 'user', content: '  Why did the\ndeploy fail last night?  ' });
    expect(store.get(a.id)!.title).toBe('Why did the deploy fail last night?');
    store.append(a.id, { role: 'user', content: 'and the one before?' });
    expect(store.get(a.id)!.title).toBe('Why did the deploy fail last night?');

    const b = store.create();
    store.update(b.id, { title: 'Release notes' });
    store.append(b.id, { role: 'user', content: 'something else entirely' });
    expect(store.get(b.id)).toMatchObject({ title: 'Release notes', titleEdited: true });

    expect(titleFrom('x'.repeat(200))).toMatch(/^x{60}…$/);
    expect(titleFrom('word '.repeat(40)).endsWith('…')).toBe(true);
    expect(titleFrom('   ')).toBe(DEFAULT_TITLE);
  });

  it('lists pinned first, then newest; hides archived; searches titles and messages', () => {
    const old = store.create({ title: 'Old chat' });
    const mid = store.create({ title: 'Mid chat' });
    const fresh = store.create({ title: 'Fresh chat' });
    store.append(old.id, { role: 'user', content: 'the kubernetes rollout' });
    store.append(fresh.id, { role: 'user', content: 'hello' });
    store.update(old.id, { pinned: true });
    store.update(mid.id, { archived: true });

    expect(store.list().map((c) => c.title)).toEqual(['Old chat', 'Fresh chat']);
    expect(store.list({ archived: true }).map((c) => c.title)).toEqual(['Mid chat']);
    expect(store.list({ q: 'kubernetes' }).map((c) => c.title)).toEqual(['Old chat']);
    expect(store.list({ q: 'fresh' }).map((c) => c.title)).toEqual(['Fresh chat']);
    // % and _ are searched as themselves, not as wildcards
    expect(store.list({ q: '%' })).toEqual([]);
    expect(store.list({ q: 'no such thing' })).toEqual([]);
  });

  it('shows the message count and the start of the last answered message', () => {
    const c = store.create();
    store.append(c.id, { role: 'user', content: 'ping' });
    const pending = store.append(c.id, { role: 'assistant', content: '', status: 'pending' });
    expect(store.list()[0]).toMatchObject({ messageCount: 2, preview: 'ping' });
    store.settle(pending.id, { content: 'pong' });
    expect(store.list()[0]).toMatchObject({ messageCount: 2, preview: 'pong' });
  });

  it('pages messages oldest first, newest page by default', () => {
    const c = store.create();
    for (let i = 1; i <= 7; i++) store.append(c.id, { role: i % 2 ? 'user' : 'assistant', content: `m${i}` });
    const latest = store.messages(c.id, { limit: 3 });
    expect(latest.messages.map((m) => m.content)).toEqual(['m5', 'm6', 'm7']);
    expect(latest.hasMore).toBe(true);
    const older = store.messages(c.id, { limit: 3, beforeSeq: latest.messages[0].seq });
    expect(older.messages.map((m) => m.content)).toEqual(['m2', 'm3', 'm4']);
    const oldest = store.messages(c.id, { limit: 3, beforeSeq: older.messages[0].seq });
    expect(oldest.messages.map((m) => m.content)).toEqual(['m1']);
    expect(oldest.hasMore).toBe(false);
  });

  it('settles a pending answer once; a later settle or an interruption cannot overwrite it', () => {
    const c = store.create();
    const pending = store.append(c.id, { role: 'assistant', content: '', status: 'pending' });
    expect(store.settle(pending.id, { content: 'first', model: 'gemma', card: { title: 'Approve?' } })).toMatchObject({ content: 'first', status: 'complete', model: 'gemma', card: { title: 'Approve?' } });
    expect(store.settle(pending.id, { content: 'second' })).toBeUndefined();
    expect(store.interruptPending()).toBe(0);
    expect(store.getMessage(pending.id)!.content).toBe('first');
  });

  it('marks answers a restart left unfinished as interrupted, with a note when nothing was written', () => {
    const c = store.create();
    const empty = store.append(c.id, { role: 'assistant', content: '', status: 'pending' });
    expect(store.interruptPending()).toBe(1);
    expect(store.getMessage(empty.id)).toMatchObject({ status: 'interrupted', content: expect.stringMatching(/restarted/) });
  });

  it('gives the model finished turns only, and nothing from before a /clear', () => {
    const c = store.create();
    store.append(c.id, { role: 'user', content: 'one' });
    store.append(c.id, { role: 'assistant', content: 'uno' });
    store.append(c.id, { role: 'user', content: 'two' });
    store.append(c.id, { role: 'assistant', content: '', status: 'pending' });
    expect(store.recentTurns(c.id).map((t) => t.content)).toEqual(['one', 'uno', 'two']);
    store.markCleared(c.id);
    store.append(c.id, { role: 'user', content: 'three' });
    expect(store.recentTurns(c.id).map((t) => t.content)).toEqual(['three']);
    expect(store.messages(c.id).messages).toHaveLength(5); // still readable
    expect(store.recentTurns(c.id, 1)).toHaveLength(1);
  });

  it('keeps one user from reading, changing or deleting another user\'s conversation, or taking its id', () => {
    const mine = store.create({ userId: 'alice' });
    expect(store.get(mine.id, 'bob')).toBeUndefined();
    expect(store.update(mine.id, { title: 'hijack' }, 'bob')).toBeUndefined();
    expect(store.delete(mine.id, 'bob')).toBe(false);
    expect(store.list({ userId: 'bob' })).toEqual([]);
    const theirs = store.create({ id: mine.id, userId: 'bob' });
    expect(theirs.id).not.toBe(mine.id);
    expect(store.create({ id: mine.id, userId: 'alice' }).id).toBe(mine.id);
  });

  it('deletes a conversation with its messages, and every conversation on request', () => {
    const a = store.create();
    const b = store.create({ userId: 'other' });
    store.append(a.id, { role: 'user', content: 'x' });
    expect(store.delete(a.id)).toBe(true);
    expect(store.messages(a.id).messages).toEqual([]);
    expect(store.delete(a.id)).toBe(false);
    store.create();
    expect(store.deleteAll()).toBe(1);
    expect(store.get(b.id)).toBeDefined();
  });

  it('cuts an oversized message and survives reopening the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-db-'));
    try {
      const file = join(dir, 'nested', 'chat.db');
      const first = new ChatStore(file);
      const c = first.create({ title: 'Kept' });
      const big = first.append(c.id, { role: 'user', content: 'y'.repeat(150_000) });
      expect(big.content.length).toBeLessThan(101_000);
      first.append(c.id, { role: 'assistant', content: '', status: 'pending' });
      first.close();

      const reopened = chatStoreFromEnv({ PIPELINE_CHAT_DB: file } as any)!;
      expect(reopened.get(c.id)).toMatchObject({ title: 'Kept', messageCount: 2 });
      expect(reopened.messages(c.id).messages[1].status).toBe('interrupted');
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is off when PIPELINE_CHAT_DB says so', () => {
    expect(chatStoreFromEnv({ PIPELINE_CHAT_DB: 'off' } as any)).toBeUndefined();
  });
});

describe('POST /api/chat with a chat store', () => {
  let store: ChatStore;
  let webAdapter: WebAdapter;
  let gateway: ChannelGateway;
  const seenContext: Array<{ text: string; history: Array<{ role: string; content: string }> }> = [];

  const start = async () => {
    webAdapter = new WebAdapter({ timeoutMs: 5000 });
    gateway = new ChannelGateway({ adapters: [webAdapter], board: { snapshot: () => ({ tasks: [] }) } as any, defaultApp: 'default' });
    await gateway.start();
  };

  beforeEach(async () => {
    vi.restoreAllMocks();
    seenContext.length = 0;
    store = new ChatStore(':memory:');
    useChatStore(store);
    await start();
    vi.spyOn(sensoryResponder, 'generateReply').mockImplementation(async (ctx) => {
      seenContext.push({ text: ctx.text ?? '', history: [...(ctx.history ?? [])] });
      ctx.onToken?.('An');
      return `Answer to: ${ctx.text}`;
    });
  });

  afterEach(async () => {
    useChatStore(undefined);
    useWebAdapter(undefined);
    await gateway.stop();
  });

  const post = async (body: Record<string, unknown>) => {
    const out: { status?: number; body?: any } = {};
    await chatRoute.handler({
      req: { method: 'POST', url: '/api/chat', headers: {} },
      res: { writeHead: vi.fn() },
      services: { channels: gateway },
      readJson: async () => body,
      sendJson: (_res: unknown, status: number, b: unknown) => Object.assign(out, { status, body: b }),
    } as any);
    return out;
  };

  it('creates a conversation on the first message and saves both sides of the turn', async () => {
    const { body } = await post({ message: 'tell me about the gateway design' });
    expect(body).toMatchObject({ reply: 'Answer to: tell me about the gateway design', title: 'tell me about the gateway design' });
    expect(body.conversationId).toBeTruthy();

    const saved = store.messages(body.conversationId).messages;
    expect(saved.map((m) => [m.role, m.status, m.content])).toEqual([
      ['user', 'complete', 'tell me about the gateway design'],
      ['assistant', 'complete', 'Answer to: tell me about the gateway design'],
    ]);
    expect(saved[1].id).toBe(body.assistantMessageId);
  });

  it('streams a meta frame first so the page knows the conversation, and saves the answer', async () => {
    const writes: string[] = [];
    const res: any = { writeHead: vi.fn(), write: (c: string) => writes.push(c), end: vi.fn(), on: vi.fn() };
    await chatRoute.handler({
      req: { method: 'POST', url: '/api/chat', headers: { accept: 'text/event-stream' } },
      res,
      services: { channels: gateway },
      readJson: async () => ({ message: 'stream me something', stream: true }),
      sendJson: vi.fn(),
    } as any);
    const frames = writes.join('').split('\n\n').filter((f) => f.startsWith('event:'));
    expect(frames.map((f) => f.split('\n')[0])).toEqual(['event: meta', 'event: token', 'event: done']);
    const meta = JSON.parse(frames[0].split('\n')[1].slice(5));
    expect(store.getMessage(meta.assistantMessageId)).toMatchObject({ status: 'complete', content: 'Answer to: stream me something' });
  });

  it('continues a conversation: the model sees its earlier turns, and not those of another conversation', async () => {
    const first = (await post({ message: 'my favourite colour is teal', conversationId: 'chat-a' })).body;
    await post({ message: 'unrelated question about invoices', conversationId: 'chat-b' });
    await post({ message: 'what is my favourite colour?', conversationId: 'chat-a', user: 'web-user' });

    expect(first.conversationId).toBe('chat-a');
    const last = seenContext[seenContext.length - 1];
    expect(last.text).toBe('what is my favourite colour?');
    expect(last.history.map((h) => h.content)).toEqual(['my favourite colour is teal', 'Answer to: my favourite colour is teal']);
    expect(seenContext[1].history).toEqual([]); // chat-b starts clean even though the same person was just talking in chat-a
    expect(store.list().map((c) => c.id).sort()).toEqual(['chat-a', 'chat-b']);
  });

  it('gives a conversation its context back after a restart', async () => {
    await post({ message: 'remember the codeword: heron', conversationId: 'persisted' });
    // A new process: new adapter and gateway (empty buffers), same database
    await gateway.stop();
    useWebAdapter(undefined);
    await start();
    await post({ message: 'what was the codeword?', conversationId: 'persisted' });
    expect(seenContext[seenContext.length - 1].history.map((h) => h.content)).toEqual(['remember the codeword: heron', 'Answer to: remember the codeword: heron']);
  });

  it('forgets context at /clear but keeps the messages', async () => {
    await post({ message: 'a secret', conversationId: 'c1' });
    await post({ message: '/clear', conversationId: 'c1' });
    await gateway.stop();
    useWebAdapter(undefined);
    await start();
    await post({ message: 'what was the secret?', conversationId: 'c1' });
    expect(seenContext[seenContext.length - 1].history).toEqual([]);
    expect(store.messages('c1').messages.length).toBe(6);
  });

  it('saves a slow answer that arrives after the caller was told to poll', async () => {
    // A responder that answers late; the adapter detaches after 20 ms
    await gateway.stop();
    useWebAdapter(undefined);
    webAdapter = new WebAdapter({ timeoutMs: 5000, detachMs: 20 });
    gateway = new ChannelGateway({ adapters: [webAdapter], board: { snapshot: () => ({ tasks: [] }) } as any, defaultApp: 'default' });
    await gateway.start();
    vi.spyOn(sensoryResponder, 'generateReply').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 150));
      return 'late but saved';
    });
    const { status, body } = await post({ message: 'a long job please' });
    expect(status).toBe(202);
    expect(store.getMessage(body.assistantMessageId)).toMatchObject({ status: 'pending', content: '' });
    await vi.waitFor(() => expect(store.getMessage(body.assistantMessageId)).toMatchObject({ status: 'complete', content: 'late but saved' }));
  });

  it('records a failure in the stored answer instead of leaving it pending', async () => {
    vi.spyOn(webAdapter, 'dispatch').mockRejectedValue(new Error('pipeline down'));
    const { status, body } = await post({ message: 'hello?', conversationId: 'broken' });
    expect(status).toBe(500);
    expect(body.error).toMatch(/pipeline down/);
    expect(store.messages('broken').messages[1]).toMatchObject({ status: 'error', content: 'Error: pipeline down' });
  });

  it('does not save anything for a blank message', async () => {
    await post({ message: '   ' });
    expect(store.list()).toEqual([]);
  });
});

describe('/api/chat/conversations', () => {
  let store: ChatStore;
  beforeEach(() => {
    store = new ChatStore(':memory:');
    useChatStore(store);
  });
  afterEach(() => useChatStore(undefined));

  const call = async (method: string, url: string, body?: unknown) => {
    const u = new URL(url, 'http://x');
    const route = conversationRoutes.find((r) => {
      if (r.method !== method) return false;
      const pattern = String(r.path).split('/');
      const parts = u.pathname.split('/');
      return pattern.length === parts.length && pattern.every((p, i) => p.startsWith(':') || p === parts[i]);
    });
    if (!route) throw new Error(`no route for ${method} ${url}`);
    const params: Record<string, string> = {};
    String(route.path).split('/').forEach((p, i) => p.startsWith(':') && (params[p.slice(1)] = u.pathname.split('/')[i]));
    const out: { status?: number; body?: any } = {};
    await route.handler({
      url: u,
      params,
      req: {},
      res: {},
      readJson: async () => body,
      sendJson: (_r: unknown, status: number, b: unknown) => Object.assign(out, { status, body: b }),
    } as any);
    return out;
  };

  it('creates, lists, reads, renames, pins, archives and deletes', async () => {
    const created = await call('POST', '/api/chat/conversations', { title: 'Plans' });
    expect(created.status).toBe(201);
    const id = created.body.conversation.id;
    store.append(id, { role: 'user', content: 'hello' });

    expect((await call('GET', '/api/chat/conversations')).body.conversations).toHaveLength(1);
    expect((await call('GET', `/api/chat/conversations/${id}`)).body).toMatchObject({ conversation: { title: 'Plans' }, messages: [{ content: 'hello' }], hasMore: false });
    expect((await call('PATCH', `/api/chat/conversations/${id}`, { title: 'Renamed', pinned: true })).body.conversation).toMatchObject({ title: 'Renamed', pinned: true });
    expect((await call('PATCH', `/api/chat/conversations/${id}`, { archived: true })).status).toBe(200);
    expect((await call('GET', '/api/chat/conversations')).body.conversations).toEqual([]);
    expect((await call('GET', '/api/chat/conversations?archived=1')).body.conversations).toHaveLength(1);
    expect((await call('DELETE', `/api/chat/conversations/${id}`)).body).toEqual({ deleted: true });
    expect((await call('GET', `/api/chat/conversations/${id}`)).status).toBe(404);
    expect((await call('DELETE', `/api/chat/conversations/${id}`)).status).toBe(404);
  });

  it('refuses a malformed change, a conversation of another user, and a delete-all without confirmation', async () => {
    const id = store.create({ userId: 'alice' }).id;
    expect((await call('PATCH', `/api/chat/conversations/${id}?user=alice`, { pinned: 'yes' })).status).toBe(400);
    expect((await call('PATCH', `/api/chat/conversations/${id}?user=alice`, { title: 5 })).status).toBe(400);
    expect((await call('GET', `/api/chat/conversations/${id}?user=bob`)).status).toBe(404);
    expect((await call('DELETE', '/api/chat/conversations')).status).toBe(400);
    expect((await call('DELETE', '/api/chat/conversations?confirm=all&user=alice')).body).toEqual({ deleted: 1 });
  });

  it('answers 404 with `disabled` when chats are not saved on this server', async () => {
    useChatStore(undefined);
    expect(await call('GET', '/api/chat/conversations')).toMatchObject({ status: 404, body: { disabled: true } });
  });
});
