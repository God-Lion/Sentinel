import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ChatError, ChatStore, useChatStore } from '../src/core/chat/store.js';
import { beginTurn, partialWriter } from '../src/core/chat/turn.js';
import { conversationToJson, conversationToMarkdown, exportFileName } from '../src/core/chat/export.js';
import { logChannelChats } from '../src/core/chat/channel_log.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { useWebAdapter } from '../src/core/channels/adapters/web.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { route as chatRoute } from '../src/core/server/routes/chat.js';
import { routes as conversationRoutes } from '../src/core/server/routes/chat_conversations.js';

/**
 * Editing, regenerating and switching versions of a message; keeping the answer so far while it streams; exporting; and keeping
 * Telegram and Slack chats beside the web ones.
 */

const contents = (store: ChatStore, id: string) => store.messages(id).messages.map((m) => m.content);

describe('ChatStore branches', () => {
  let store: ChatStore;
  beforeEach(() => {
    let t = 0;
    store = new ChatStore(':memory:', () => ++t);
  });

  /** Q1 -> A1 -> Q2 -> A2 */
  const talk = () => {
    const c = store.create();
    const q1 = store.append(c.id, { role: 'user', content: 'Q1' });
    const a1 = store.append(c.id, { role: 'assistant', content: 'A1' });
    const q2 = store.append(c.id, { role: 'user', content: 'Q2' });
    const a2 = store.append(c.id, { role: 'assistant', content: 'A2' });
    return { c, q1, a1, q2, a2 };
  };

  it('chains messages by default, so a plain chat is a single path', () => {
    const { c, q1, a1, q2 } = talk();
    expect(contents(store, c.id)).toEqual(['Q1', 'A1', 'Q2', 'A2']);
    expect(store.getMessage(a1.id)!.parentId).toBe(q1.id);
    expect(store.getMessage(q2.id)!.parentId).toBe(a1.id);
    expect(store.messages(c.id).messages.every((m) => m.branch === undefined)).toBe(true);
  });

  it('keeps an edited question as another version, shows the new branch, and can switch back', () => {
    const { c, a1, q2, a2 } = talk();
    const q2b = store.append(c.id, { role: 'user', content: 'Q2 edited', parentId: a1.id });
    const a2b = store.append(c.id, { role: 'assistant', content: 'A2 edited' });

    expect(contents(store, c.id)).toEqual(['Q1', 'A1', 'Q2 edited', 'A2 edited']);
    const shown = store.messages(c.id).messages;
    expect(shown[2].branch).toEqual({ index: 1, count: 2, prevId: q2.id });

    // Switching to the original question shows its branch down to its newest message
    store.update(c.id, { activeMessageId: q2.id });
    expect(contents(store, c.id)).toEqual(['Q1', 'A1', 'Q2', 'A2']);
    expect(store.messages(c.id).messages[2].branch).toEqual({ index: 0, count: 2, nextId: q2b.id });
    store.update(c.id, { activeMessageId: a2b.id });
    expect(contents(store, c.id)).toEqual(['Q1', 'A1', 'Q2 edited', 'A2 edited']);
    expect(store.getMessage(a2.id)).toBeDefined(); // nothing was deleted
  });

  it('keeps regenerated answers as siblings under the same question', () => {
    const { c, q2, a2 } = talk();
    const a2b = store.append(c.id, { role: 'assistant', content: 'A2 again', parentId: q2.id });
    expect(contents(store, c.id)).toEqual(['Q1', 'A1', 'Q2', 'A2 again']);
    expect(store.messages(c.id).messages[3].branch).toMatchObject({ index: 1, count: 2, prevId: a2.id });
    expect(a2b.parentId).toBe(q2.id);
  });

  it('branches from the very first message (a new root) and lists both roots as versions', () => {
    const { c, q1 } = talk();
    store.append(c.id, { role: 'user', content: 'Q1 edited', parentId: null });
    expect(contents(store, c.id)).toEqual(['Q1 edited']);
    store.update(c.id, { activeMessageId: q1.id });
    expect(contents(store, c.id)).toEqual(['Q1', 'A1', 'Q2', 'A2']);
    expect(store.messages(c.id).messages[0].branch).toMatchObject({ index: 0, count: 2 });
  });

  it('gives the model only the branch asked in, and refuses a message from elsewhere', () => {
    const { c, a1 } = talk();
    store.append(c.id, { role: 'user', content: 'Q2 edited', parentId: a1.id });
    store.append(c.id, { role: 'assistant', content: 'A2 edited' });
    expect(store.recentTurns(c.id).map((t) => t.content)).toEqual(['Q1', 'A1', 'Q2 edited', 'A2 edited']);
    expect(store.recentTurns(c.id, 20, a1.id).map((t) => t.content)).toEqual(['Q1', 'A1']);
    expect(store.recentTurns(c.id, 20, null)).toEqual([]);

    const other = store.create();
    const foreign = store.append(other.id, { role: 'user', content: 'elsewhere' });
    expect(() => store.update(c.id, { activeMessageId: foreign.id })).toThrow(ChatError);
    expect(store.getMessageIn(c.id, foreign.id)).toBeUndefined();
  });

  it('pages a long branch without including the others', () => {
    const c = store.create();
    for (let i = 1; i <= 6; i++) store.append(c.id, { role: i % 2 ? 'user' : 'assistant', content: `m${i}` });
    const first = store.messages(c.id).messages[2];
    store.append(c.id, { role: 'user', content: 'side', parentId: first.parentId ?? null });
    const page = store.messages(c.id, { limit: 2 });
    expect(page.messages.map((m) => m.content)).toEqual(['m2', 'side']); // m1 -> m2 -> side; m3..m6 are the other branch
    expect(page.hasMore).toBe(true);
  });

  it('keeps the answer so far of a pending message, and only while it is pending', () => {
    const c = store.create();
    const a = store.append(c.id, { role: 'assistant', content: '', status: 'pending' });
    store.setPartial(a.id, 'Hel');
    expect(store.getMessage(a.id)).toMatchObject({ content: 'Hel', status: 'pending' });
    expect(store.interruptPending()).toBe(1);
    expect(store.getMessage(a.id)).toMatchObject({ content: 'Hel', status: 'interrupted' }); // what was written is kept
    store.setPartial(a.id, 'late');
    expect(store.getMessage(a.id)!.content).toBe('Hel');
  });

  it('opens a file written before messages formed a tree, chaining them in order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-old-'));
    try {
      const file = join(dir, 'old.db');
      const old = new Database(file);
      old.exec(`
        CREATE TABLE chat_conversations (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, title_edited INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, cleared_seq INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE chat_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, markdown TEXT, card TEXT, model TEXT, status TEXT NOT NULL DEFAULT 'complete', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        INSERT INTO chat_conversations (id, user_id, title, created_at, updated_at) VALUES ('old', 'web-user', 'Old chat', 1, 1);
        INSERT INTO chat_messages (id, conversation_id, role, content, created_at, updated_at) VALUES ('m1', 'old', 'user', 'first', 1, 1), ('m2', 'old', 'assistant', 'second', 2, 2), ('m3', 'old', 'user', 'third', 3, 3);
      `);
      old.close();

      const migrated = new ChatStore(file);
      expect(migrated.get('old')).toMatchObject({ channel: 'web', leafId: 'm3' });
      expect(contents(migrated, 'old')).toEqual(['first', 'second', 'third']);
      migrated.append('old', { role: 'assistant', content: 'fourth' });
      expect(contents(migrated, 'old')).toEqual(['first', 'second', 'third', 'fourth']);
      migrated.close();
      // Reopening must not chain a branch root to the message before it
      const again = new ChatStore(file);
      again.append('old', { role: 'user', content: 'rewrite', parentId: null });
      again.close();
      const last = new ChatStore(file);
      expect(contents(last, 'old')).toEqual(['rewrite']);
      last.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('beginTurn: edit and regenerate', () => {
  let store: ChatStore;
  const reset = vi.fn();
  beforeEach(() => {
    store = new ChatStore(':memory:');
    reset.mockClear();
  });

  const settled = (id: string, q: string, a: string) => {
    const turn = beginTurn(store, { reset }, { conversationId: id, text: q });
    store.settle(turn.assistantMessage.id, { content: a });
    return turn;
  };

  it('resets the model memory to the turns before the question, every turn', () => {
    settled('c', 'one', 'uno');
    expect(reset).toHaveBeenLastCalledWith('c', []);
    settled('c', 'two', 'dos');
    expect(reset.mock.calls[1][1].map((t: any) => t.content)).toEqual(['one', 'uno']);
  });

  it('edits a question as a sibling, asks the new text, and gives the model the turns before the original', () => {
    const t1 = settled('c', 'one', 'uno');
    const t2 = settled('c', 'two', 'dos');
    const edited = beginTurn(store, { reset }, { conversationId: 'c', text: 'two, reworded', editMessageId: t2.userMessage.id });
    expect(edited.ask).toBe('two, reworded');
    expect(edited.userMessage.parentId).toBe(t2.userMessage.parentId);
    expect(reset.mock.lastCall![1].map((t: any) => t.content)).toEqual(['one', 'uno']);
    store.settle(edited.assistantMessage.id, { content: 'dos, again' });
    expect(contents(store, 'c')).toEqual(['one', 'uno', 'two, reworded', 'dos, again']);
    expect(store.messages('c').messages[2].branch).toMatchObject({ index: 1, count: 2, prevId: t2.userMessage.id });
    expect(t1.conversation.id).toBe('c');
  });

  it('regenerates an answer: same question asked again, the old answer kept, no second copy of the question', () => {
    settled('c', 'one', 'uno');
    const t2 = settled('c', 'two', 'dos');
    const again = beginTurn(store, { reset }, { conversationId: 'c', text: '', regenerateMessageId: t2.assistantMessage.id });
    expect(again.ask).toBe('two');
    expect(again.userMessage.id).toBe(t2.userMessage.id);
    expect(reset.mock.lastCall![1].map((t: any) => t.content)).toEqual(['one', 'uno']);
    store.settle(again.assistantMessage.id, { content: 'dos (2)' });
    expect(contents(store, 'c')).toEqual(['one', 'uno', 'two', 'dos (2)']);
    expect(store.allMessages('c').filter((m) => m.content === 'two')).toHaveLength(1);
    expect(store.messages('c').messages[3].branch).toMatchObject({ index: 1, count: 2 });
  });

  it('refuses what cannot be edited or regenerated, and chats that belong to another channel', () => {
    const t = settled('c', 'one', 'uno');
    const refused = (input: Parameters<typeof beginTurn>[2]) => {
      try {
        beginTurn(store, { reset }, input);
      } catch (err: any) {
        return [err instanceof ChatError, err.status];
      }
      return 'not refused';
    };
    expect(refused({ conversationId: 'c', text: 'x', editMessageId: t.assistantMessage.id })).toEqual([true, 400]);
    expect(refused({ conversationId: 'c', text: '', editMessageId: t.userMessage.id })).toEqual([true, 400]);
    expect(refused({ conversationId: 'c', text: '', regenerateMessageId: t.userMessage.id })).toEqual([true, 400]);
    expect(refused({ conversationId: 'c', text: '', regenerateMessageId: 'nope' })).toEqual([true, 404]);
    expect(refused({ conversationId: 'missing', text: 'x', editMessageId: 'nope' })).toEqual([true, 404]);
    expect(refused({ conversationId: 'c', text: 'x', editMessageId: t.userMessage.id, regenerateMessageId: t.assistantMessage.id })).toEqual([true, 400]);

    const ext = store.ensureExternal({ channel: 'telegram', threadId: '42', title: 'Telegram · Sam' });
    expect(refused({ conversationId: ext.id, text: 'hello' })).toEqual([true, 409]);
  });
});

describe('partialWriter', () => {
  it('writes the answer so far at most once per interval', () => {
    const store = new ChatStore(':memory:');
    const c = store.create();
    const a = store.append(c.id, { role: 'assistant', content: '', status: 'pending' });
    let now = 10_000;
    const push = partialWriter(store, a.id, () => now, 750);
    push('Hel');
    expect(store.getMessage(a.id)!.content).toBe('Hel');
    now += 100;
    push('lo');
    expect(store.getMessage(a.id)!.content).toBe('Hel'); // too soon
    now += 800;
    push(' world');
    expect(store.getMessage(a.id)!.content).toBe('Hello world');
  });
});

describe('POST /api/chat: edit, regenerate and partial answers', () => {
  let store: ChatStore;
  let webAdapter: WebAdapter;
  let gateway: ChannelGateway;
  const asked: Array<{ text: string; history: string[] }> = [];

  beforeEach(async () => {
    vi.restoreAllMocks();
    asked.length = 0;
    store = new ChatStore(':memory:');
    useChatStore(store);
    webAdapter = new WebAdapter({ timeoutMs: 5000 });
    gateway = new ChannelGateway({ adapters: [webAdapter], board: { snapshot: () => ({ tasks: [] }) } as any, defaultApp: 'default' });
    await gateway.start();
    vi.spyOn(sensoryResponder, 'generateReply').mockImplementation(async (ctx) => {
      asked.push({ text: ctx.text ?? '', history: (ctx.history ?? []).map((h) => h.content) });
      return `re: ${ctx.text} #${asked.length}`;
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
      sendJson: (_r: unknown, status: number, b: unknown) => Object.assign(out, { status, body: b }),
    } as any);
    return out;
  };

  it('edits a question: the model sees the turns before it, not the old answer, and both versions are kept', async () => {
    await post({ message: 'one', conversationId: 'c' });
    const second = (await post({ message: 'two', conversationId: 'c' })).body;
    const edited = await post({ message: 'two, reworded', conversationId: 'c', editMessageId: second.userMessageId });

    expect(edited.status).toBe(200);
    expect(asked[2]).toEqual({ text: 'two, reworded', history: ['one', 're: one #1'] });
    expect(contents(store, 'c')).toEqual(['one', 're: one #1', 'two, reworded', 're: two, reworded #3']);
    expect(store.allMessages('c')).toHaveLength(6);
  });

  it('regenerates an answer from the same question and the same context', async () => {
    await post({ message: 'one', conversationId: 'c' });
    const second = (await post({ message: 'two', conversationId: 'c' })).body;
    const again = await post({ conversationId: 'c', regenerateMessageId: second.assistantMessageId });

    expect(again.status).toBe(200);
    expect(again.body.userMessageId).toBe(second.userMessageId);
    expect(asked[2]).toEqual({ text: 'two', history: ['one', 're: one #1'] });
    expect(contents(store, 'c')).toEqual(['one', 're: one #1', 'two', 're: two #3']);
  });

  it('answers 4xx, not 500, for an edit it refuses', async () => {
    const missing = await post({ message: 'x', conversationId: 'nope', editMessageId: 'm' });
    expect(missing.status).toBe(404);
    const t = (await post({ message: 'one', conversationId: 'c' })).body;
    const wrong = await post({ message: 'x', conversationId: 'c', editMessageId: t.assistantMessageId });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toMatch(/your own/);
  });

  it('saves the answer so far while it streams', async () => {
    let seen = '';
    vi.spyOn(sensoryResponder, 'generateReply').mockImplementation(async (ctx) => {
      ctx.onToken?.('Hel');
      ctx.onToken?.('lo');
      // The first piece is written at once; look at the store while the model is still "writing"
      seen = store.messages('s').messages.find((m) => m.role === 'assistant')?.content ?? '';
      return 'Hello';
    });
    const writes: string[] = [];
    await chatRoute.handler({
      req: { method: 'POST', url: '/api/chat', headers: { accept: 'text/event-stream' } },
      res: { writeHead: vi.fn(), write: (c: string) => writes.push(c), end: vi.fn(), on: vi.fn() },
      services: { channels: gateway },
      readJson: async () => ({ message: 'stream', conversationId: 's', stream: true }),
      sendJson: vi.fn(),
    } as any);
    expect(seen).toBe('Hel');
    expect(store.messages('s').messages[1]).toMatchObject({ status: 'complete', content: 'Hello' });
  });
});

describe('conversation routes: branches and export', () => {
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
    })!;
    const params: Record<string, string> = {};
    String(route.path).split('/').forEach((p, i) => p.startsWith(':') && (params[p.slice(1)] = u.pathname.split('/')[i]));
    const out: { status?: number; body?: any; headers?: Record<string, string> } = {};
    await route.handler({
      url: u,
      params,
      req: {},
      res: { writeHead: (status: number, headers: Record<string, string>) => Object.assign(out, { status, headers }), end: (b: string) => (out.body = b) },
      readJson: async () => body,
      sendJson: (_r: unknown, status: number, b: unknown) => Object.assign(out, { status, body: b }),
    } as any);
    return out;
  };

  it('switches branch through PATCH and rejects a message that is not in the chat', async () => {
    const c = store.create();
    const q = store.append(c.id, { role: 'user', content: 'Q' });
    store.append(c.id, { role: 'assistant', content: 'A' });
    const q2 = store.append(c.id, { role: 'user', content: 'Q edited', parentId: null });
    expect(contents(store, c.id)).toEqual(['Q edited']);
    expect((await call('PATCH', `/api/chat/conversations/${c.id}`, { activeMessageId: q.id })).status).toBe(200);
    expect((await call('GET', `/api/chat/conversations/${c.id}`)).body.messages.map((m: any) => m.content)).toEqual(['Q', 'A']);
    expect((await call('PATCH', `/api/chat/conversations/${c.id}`, { activeMessageId: 'nope' })).status).toBe(404);
    expect((await call('PATCH', `/api/chat/conversations/${c.id}`, { activeMessageId: 5 })).status).toBe(400);
    expect(q2.id).toBeTruthy();
  });

  it('exports Markdown by default and JSON on request, as a download', async () => {
    const c = store.create({ title: 'Release plan: v2!' });
    store.append(c.id, { role: 'user', content: 'What ships?' });
    store.append(c.id, { role: 'assistant', content: 'plain', markdown: '**Everything**' });
    store.append(c.id, { role: 'user', content: 'side branch', parentId: null });

    store.update(c.id, { activeMessageId: store.allMessages(c.id)[0].id });
    const md = await call('GET', `/api/chat/conversations/${c.id}/export`);
    expect(md.status).toBe(200);
    expect(md.headers).toMatchObject({ 'content-type': expect.stringContaining('markdown'), 'content-disposition': 'attachment; filename="release-plan-v2.md"' });
    expect(md.body).toContain('# Release plan: v2!');
    expect(md.body).toContain('## You');
    expect(md.body).toContain('**Everything**');
    expect(md.body).not.toContain('side branch');

    const json = await call('GET', `/api/chat/conversations/${c.id}/export?format=json&all=1`);
    const parsed = JSON.parse(json.body);
    expect(parsed).toMatchObject({ scope: 'all-branches', conversation: { title: 'Release plan: v2!' } });
    expect(parsed.messages).toHaveLength(3);
    expect(JSON.parse((await call('GET', `/api/chat/conversations/${c.id}/export?format=json`)).body).messages).toHaveLength(2);

    expect((await call('GET', `/api/chat/conversations/${c.id}/export?format=pdf`)).status).toBe(400);
    expect((await call('GET', '/api/chat/conversations/nope/export')).status).toBe(404);
  });

  it('formats exports without needing a server', () => {
    const store2 = new ChatStore(':memory:');
    const c = store2.create({ title: 'T' });
    store2.append(c.id, { role: 'assistant', content: '', status: 'pending' });
    const messages = store2.messages(c.id).messages;
    expect(conversationToMarkdown(store2.get(c.id)!, messages)).toContain('(still being written)');
    expect(JSON.parse(conversationToJson(store2.get(c.id)!, messages, false)).scope).toBe('active-branch');
    expect(exportFileName('  ???  ', 'markdown')).toBe('chat.md');
  });
});

describe('Telegram and Slack chats', () => {
  type Handler = (msg: any) => void;
  const fakeAdapter = (id: string) => {
    const sent: Array<[string, string]> = [];
    const adapter: any = {
      id,
      name: id,
      connected: true,
      onMessage: (() => undefined) as Handler,
      send: async (threadId: string, message: { text: string }) => void sent.push([threadId, message.text]),
      start: async () => undefined,
      stop: async () => undefined,
    };
    return { adapter, sent };
  };
  const gatewayOf = (adapters: any[]) => ({ listAdapters: () => adapters.map((a) => ({ id: a.id })), getAdapter: (id: string) => adapters.find((a) => a.id === id) });

  it('records what people say and what the assistant answers, one conversation per thread', async () => {
    const store = new ChatStore(':memory:');
    const tg = fakeAdapter('telegram');
    const seen: any[] = [];
    tg.adapter.onMessage = (m: any) => seen.push(m);
    const web = fakeAdapter('web');
    logChannelChats(gatewayOf([tg.adapter, web.adapter]), () => store);

    tg.adapter.onMessage({ channel: 'telegram', threadId: '42', userId: 'u1', userName: 'Sam', text: 'status?', kind: 'text', raw: {}, timestamp: 1 });
    await tg.adapter.send('42', { text: 'All green.' });
    tg.adapter.onMessage({ channel: 'telegram', threadId: '42', userId: 'u1', userName: 'Sam', text: 'thanks', kind: 'text', raw: {}, timestamp: 2 });
    tg.adapter.onMessage({ channel: 'telegram', threadId: '99', userId: 'u2', userName: 'Kim', text: 'hi', kind: 'text', raw: {}, timestamp: 3 });
    await tg.adapter.send('', { text: 'ALERT: disk full' }); // a broadcast is not a reply in a chat

    expect(seen).toHaveLength(3); // the gateway still receives every message
    expect(tg.sent).toEqual([['42', 'All green.'], ['', 'ALERT: disk full']]);
    const chats = store.list();
    expect(chats.map((c) => [c.title, c.channel, c.messageCount]).sort()).toEqual([['Telegram · Kim', 'telegram', 1], ['Telegram · Sam', 'telegram', 3]]);
    const sam = chats.find((c) => c.title.endsWith('Sam'))!;
    expect(store.messages(sam.id).messages.map((m) => [m.role, m.author, m.content])).toEqual([
      ['user', 'Sam', 'status?'],
      ['assistant', undefined, 'All green.'],
      ['user', 'Sam', 'thanks'],
    ]);
    // The web adapter is left alone, and wrapping twice does not record twice
    expect(web.adapter.send.toString()).not.toContain('safely');
    logChannelChats(gatewayOf([tg.adapter]), () => store);
    tg.adapter.onMessage({ channel: 'telegram', threadId: '42', userId: 'u1', userName: 'Sam', text: 'once', kind: 'text', raw: {}, timestamp: 4 });
    expect(store.get(sam.id)!.messageCount).toBe(4);
  });

  it('never lets a failing store hold up a message, and notes voice notes and attachments', async () => {
    const tg = fakeAdapter('slack');
    const seen: any[] = [];
    tg.adapter.onMessage = (m: any) => seen.push(m);
    const log = vi.fn();
    let failing = true;
    const store = new ChatStore(':memory:');
    vi.spyOn(store, 'ensureExternal').mockImplementation(() => {
      if (failing) throw new Error('disk full');
      return ChatStore.prototype.ensureExternal.call(store, { channel: 'slack', threadId: 'T', title: 'Slack · T' });
    });
    logChannelChats(gatewayOf([tg.adapter]), () => store, log);

    tg.adapter.onMessage({ channel: 'slack', threadId: 'T', userId: 'u', text: 'hi', kind: 'text', raw: {}, timestamp: 1 });
    await expect(tg.adapter.send('T', { text: 'reply' })).resolves.toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(2);

    failing = false;
    tg.adapter.onMessage({ channel: 'slack', threadId: 'T', userId: 'u', voiceUrl: 'http://v', kind: 'voice', raw: {}, timestamp: 2 });
    tg.adapter.onMessage({ channel: 'slack', threadId: 'T', userId: 'u', attachments: [{ mimeType: 'image/png', url: 'x' }], kind: 'text', raw: {}, timestamp: 3 });
    const chat = store.list()[0];
    expect(store.messages(chat.id).messages.map((m) => m.content)).toEqual(['[voice note]', '[1 attachment]']);
  });
});
