import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { attachChatSocket, CHAT_WS_PATH, type ChatSocket } from '../src/core/chat/ws.js';
import { WebAdapter } from '../src/core/channels/adapters/web.js';
import { ChatSeqTracker } from '../src/ui/services/chatWsClient.js';

function startTestServer(opts: Parameters<typeof attachChatSocket>[1] = {}): Promise<{ server: http.Server; ws: ChatSocket; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const ws = attachChatSocket(server, opts);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, ws, port });
    });
  });
}

function connectWs(port: number, extraHeaders: Record<string, string> = {}, query = ''): Promise<{ sock: WebSocket; messages: any[] }> {
  return new Promise((resolve, reject) => {
    const messages: any[] = [];
    const sock = new WebSocket(`ws://127.0.0.1:${port}${CHAT_WS_PATH}${query}`, {
      headers: { origin: `http://127.0.0.1:${port}`, ...extraHeaders },
    });
    sock.on('message', (data) => {
      try {
        messages.push(JSON.parse(String(data)));
      } catch {
        // ignore
      }
    });
    sock.once('open', () => resolve({ sock, messages }));
    sock.once('error', reject);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('ChatSeqTracker deduplication', () => {
  it('accepts new monotonic seqs and drops duplicates across replays', () => {
    const tracker = new ChatSeqTracker(5);
    expect(tracker.accept(1)).toBe(true);
    expect(tracker.accept(2)).toBe(true);
    expect(tracker.accept(2)).toBe(false);
    expect(tracker.accept(1)).toBe(false);
    expect(tracker.lastSeq).toBe(2);

    tracker.seed(10);
    expect(tracker.lastSeq).toBe(10);
    expect(tracker.accept(11)).toBe(true);
    expect(tracker.accept(11)).toBe(false);
  });
});

describe('/api/chat/ws server transport', () => {
  let activeServer: http.Server | undefined;
  let activeSocket: ChatSocket | undefined;

  afterEach(async () => {
    activeSocket?.close();
    activeSocket = undefined;
    if (activeServer) {
      await new Promise<void>((r) => activeServer!.close(() => r()));
      activeServer = undefined;
    }
  });

  it('rejects unauthenticated upgrades with 401 when authenticator is configured', async () => {
    const { server, ws, port } = await startTestServer({
      authenticate: { authenticate: async (headers) => headers['x-pipeline-token'] === 'secret' },
    });
    activeServer = server;
    activeSocket = ws;

    const status = await new Promise<number>((resolve) => {
      const sock = new WebSocket(`ws://127.0.0.1:${port}${CHAT_WS_PATH}`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      sock.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      sock.once('open', () => {
        sock.close();
        resolve(101);
      });
    });
    expect(status).toBe(401);

    const ok = await connectWs(port, {}, '?token=secret');
    await waitFor(() => ok.messages.some((m) => m.type === 'hello'));
    expect(ok.messages[0].type).toBe('hello');
    ok.sock.close();
  });

  it('streams deltas/status/done, fans out to subscribed tabs, and replays missed seqs on reconnect', async () => {
    const adapter = new WebAdapter({ detachMs: 0, timeoutMs: 5000 });
    await adapter.start();
    adapter.onMessage = (inbound) => {
      const statusSink = adapter.statusSink(inbound.replyTo);
      const tokenSink = adapter.tokenSink(inbound.replyTo);
      setTimeout(() => {
        statusSink?.({ stage: 'thinking', text: 'Checking system…' });
        tokenSink?.('Hello ');
        tokenSink?.('world!');
        void adapter.send(inbound.threadId, { text: 'Hello world!', replyTo: inbound.replyTo });
      }, 20);
    };

    const { server, ws, port } = await startTestServer({ webAdapter: () => adapter });
    activeServer = server;
    activeSocket = ws;

    const tabA = await connectWs(port);
    const tabB = await connectWs(port);
    await waitFor(() => tabA.messages.some((m) => m.type === 'hello') && tabB.messages.some((m) => m.type === 'hello'));

    // Tab B subscribes to conversation 'conv-1'
    tabB.sock.send(JSON.stringify({ type: 'subscribe', conversationId: 'conv-1', sinceSeq: 0 }));
    await waitFor(() => tabB.messages.some((m) => m.type === 'subscribed'));

    // Tab A sends a turn in 'conv-1'
    tabA.sock.send(JSON.stringify({ type: 'send', clientTurnId: 't-1', conversationId: 'conv-1', message: 'hi' }));

    await waitFor(() => tabA.messages.some((m) => m.type === 'turn.done'));
    await waitFor(() => tabB.messages.some((m) => m.type === 'turn.done'));

    const deltasA = tabA.messages.filter((m) => m.type === 'turn.delta').map((m) => m.delta);
    const deltasB = tabB.messages.filter((m) => m.type === 'turn.delta').map((m) => m.delta);
    expect(deltasA).toEqual(['Hello ', 'world!']);
    expect(deltasB).toEqual(['Hello ', 'world!']);

    const doneA = tabA.messages.find((m) => m.type === 'turn.done');
    expect(doneA.reply).toBe('Hello world!');

    // Reconnecting tab C asks for replay since seq 1
    const firstSeq = tabA.messages.find((m) => typeof m.seq === 'number')?.seq ?? 1;
    const tabC = await connectWs(port);
    await waitFor(() => tabC.messages.some((m) => m.type === 'hello'));
    tabC.sock.send(JSON.stringify({ type: 'subscribe', conversationId: 'conv-1', sinceSeq: firstSeq }));
    await waitFor(() => tabC.messages.some((m) => m.type === 'turn.done' && m.replay === true));

    tabA.sock.close();
    tabB.sock.close();
    tabC.sock.close();
    await adapter.stop();
  });
});

describe('Frontend chat WS wiring & HTTP fallback contracts', () => {
  it('wires chatWsClient in chatApi.ts with fallback and transport badge in ChatScreen.tsx', () => {
    const apiSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'services', 'chatApi.ts'), 'utf8');
    const screenSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'screens', 'ChatScreen.tsx'), 'utf8');

    expect(apiSrc).toContain('chatWsClient.sendTurn');
    expect(apiSrc).toContain('ChatWsUnavailableError');
    expect(apiSrc).toContain('sendChatHttp');

    expect(screenSrc).toContain('chatWsClient.subscribeState');
    expect(screenSrc).toContain('chatWsClient.setConversation');
    expect(screenSrc).toContain("data-testid='chat-transport-badge'");
  });
});
