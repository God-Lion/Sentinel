/**
 * WebSocket transport for live Web Chat: `/api/chat/ws`.
 *
 * Uses the same origin/token admission rules (`admitUpgrade` / `routeUpgrade`) as `/api/presence/ws`
 * and `/api/voice/ws`. Persists every turn in `chat.db` via `openTurn` / `onReply` and keeps a
 * bounded sequence-numbered replay buffer so mid-stream disconnects (e.g. trycloudflare.com blips)
 * resume cleanly without losing tokens or triggering `WebAdapter` pending-request warnings.
 *
 * `POST /api/chat` (SSE/JSON) and `GET /api/chat/replies` remain available as automatic fallbacks.
 */
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { ApiAuthenticator, ApiPrincipal } from '../server/api_auth.js';
import { admitUpgrade, refuseUpgrade, routeUpgrade } from '../server/upgrade.js';
import type { ChannelGateway } from '../channels/gateway.js';
import { getSharedWebAdapter, type WebAdapter } from '../channels/adapters/web.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { cleanReferenceIds, resolveReferences, withReferences } from '../server/artifact_references.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { getChatStore } from './store.js';
import { ChatError, openTurn, type SessionSync } from './turn.js';
import { getSharedHandoffBus, type AsyncHandoffBus, type HandoffJobUpdateFrame } from './handoff_bus.js';
import { getLastModelAttribution } from '../channels/model_attribution.js';
import {
  PAYLOAD_BOUNDS,
  PayloadBoundsError,
  assertPayloadWithinBounds,
  assertReferenceArtifactBounds,
} from '../security/provenance.js';

export const CHAT_WS_PATH = '/api/chat/ws';
export const CHAT_WS_PROTOCOL = 1;

const MAX_CLIENTS = 30;
const MAX_MESSAGE_BYTES = 256 * 1024;
const HEARTBEAT_MS = 25_000;
const MAX_REPLAY_EVENTS = 2000;

export type ChatWsClientMessage =
  | { type: 'subscribe'; conversationId?: string | null; sinceSeq?: number }
  | {
      type: 'send';
      clientTurnId?: string;
      message?: string;
      text?: string;
      conversationId?: string;
      editMessageId?: string;
      regenerateMessageId?: string;
      referenceArtifactIds?: string[];
      user?: string;
      userName?: string;
    }
  | { type: 'cancel'; clientTurnId?: string; messageId?: string }
  | { type: 'ack'; seq?: number }
  | { type: 'ping' };

export type ChatWsTurnEvent =
  | {
      type: 'turn.accepted';
      seq: number;
      clientTurnId: string;
      messageId: string;
      conversationId: string;
      title: string;
      userMessageId: string;
      assistantMessageId: string;
    }
  | {
      type: 'turn.status';
      seq: number;
      clientTurnId: string;
      messageId: string;
      conversationId?: string;
      stage: string;
      text: string;
    }
  | {
      type: 'turn.delta';
      seq: number;
      clientTurnId: string;
      messageId: string;
      conversationId?: string;
      delta: string;
    }
  | {
      type: 'turn.done';
      seq: number;
      clientTurnId: string;
      messageId: string;
      conversationId?: string;
      title?: string;
      userMessageId?: string;
      assistantMessageId?: string;
      reply: string;
      markdown?: string;
      card?: unknown;
      model: string;
      provider?: 'primary' | 'secondary' | 'reflex';
      lane?: 'decision' | 'agent' | 'background';
      latencyMs?: number;
      fallback: boolean;
    }
  | {
      type: 'turn.error';
      seq: number;
      clientTurnId: string;
      messageId?: string;
      conversationId?: string;
      error: string;
      status?: number;
    };

export type ChatWsServerMessage =
  | { type: 'hello'; protocol: number; serverTime: number; lastSeq: number }
  | { type: 'subscribed'; conversationId: string | null; sinceSeq: number }
  | { type: 'pong'; at: number }
  | { type: 'error'; message: string }
  | HandoffJobUpdateFrame
  | (ChatWsTurnEvent & { replay?: boolean });

export interface ChatSocketOptions {
  gateway?: ChannelGateway;
  webAdapter?: () => WebAdapter | undefined;
  authenticate?: Pick<ApiAuthenticator, 'authenticate'>;
  handoffBus?: AsyncHandoffBus;
  heartbeatMs?: number;
  maxClients?: number;
}

export interface ChatSocket {
  readonly clients: number;
  close(): void;
}

interface Client {
  clientId: string;
  socket: WebSocket;
  alive: boolean;
  /** Conversation id this tab is viewing (`null` = not scoped to a single thread). */
  conversationId: string | null;
  /** Authenticated principal metadata bound at WS upgrade for origin-verified job pushes. */
  principalSubject?: string;
  tenantId?: string;
  userId?: string;
  /** Unsubscribe hook for the active conversation's AsyncHandoffBus listener. */
  unsubscribeHandoff?: () => void;
  /** Client-local turn ids started by this socket so it always receives its own turn events even before conversationId is assigned. */
  ownedTurns: Set<string>;
  lastAckSeq: number;
}

interface ActiveTurn {
  clientTurnId: string;
  messageId: string;
  conversationId?: string;
  abort: AbortController;
}

const errorStatusOf = (err: unknown): number =>
  err instanceof ChatError || err instanceof PayloadBoundsError ? err.status : 500;

function extractSendParams(msg: Extract<ChatWsClientMessage, { type: 'send' }>) {
  const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const clientTurnId = nonEmpty(msg.clientTurnId) ?? randomUUID();
  const text = typeof msg.message === 'string' ? msg.message : typeof msg.text === 'string' ? msg.text : '';
  const senderId = nonEmpty(msg.user) ?? 'web-user';
  const userName = nonEmpty(msg.userName) ?? senderId;
  const requestedSession = nonEmpty(msg.conversationId);
  return { clientTurnId, text, senderId, userName, requestedSession };
}

function buildTurnDoneAttribution(sessionId: string | undefined) {
  const attr = sessionId ? getLastModelAttribution(sessionId) : undefined;
  const recentAttr = attr && Date.now() - attr.at < 15_000 ? attr : undefined;
  return {
    recentAttr,
    provider: (recentAttr ? recentAttr.provider : 'reflex') as 'primary' | 'secondary' | 'reflex',
    laneFields: recentAttr ? { lane: recentAttr.lane, latencyMs: Math.round(recentAttr.latencyMs) } : {},
  };
}

export function attachChatSocket(server: http.Server, options: ChatSocketOptions = {}): ChatSocket {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const clients = new Set<Client>();
  const activeTurns = new Map<string, ActiveTurn>();
  const replayBuffer: ChatWsTurnEvent[] = [];
  let seq = 0;

  const maxClients = options.maxClients ?? MAX_CLIENTS;
  const handoffBus = options.handoffBus ?? getSharedHandoffBus({ chatStore: getChatStore });
  const bindHandoffSubscription = (client: Client, convId: string | null): void => {
    client.unsubscribeHandoff?.();
    client.unsubscribeHandoff = undefined;
    if (!convId) return;
    client.unsubscribeHandoff = handoffBus.subscribe(convId, {
      clientId: client.clientId,
      ...(client.principalSubject && { principalSubject: client.principalSubject }),
      ...(client.tenantId && { tenantId: client.tenantId }),
      ...(client.userId && { userId: client.userId }),
      send: (frame) => sendRaw(client.socket, frame),
    });
  };
  const resolveAdapter = (): WebAdapter | undefined =>
    options.webAdapter?.() ??
    options.gateway?.webAdapter ??
    (options.gateway?.getAdapter('web') as WebAdapter | undefined) ??
    getSharedWebAdapter();

  const sendRaw = (socket: WebSocket, payload: unknown): void => {
    if (socket.readyState !== socket.OPEN) return;
    try {
      socket.send(JSON.stringify(sanitizeLogValue(payload)));
    } catch {
      // Socket closed mid-send; handled by close listener
    }
  };

  const fanOut = (event: ChatWsTurnEvent): void => {
    replayBuffer.push(event);
    if (replayBuffer.length > MAX_REPLAY_EVENTS) {
      replayBuffer.splice(0, replayBuffer.length - MAX_REPLAY_EVENTS);
    }
    for (const client of clients) {
      const owns = client.ownedTurns.has(event.clientTurnId);
      const matchesConv = Boolean(event.conversationId && client.conversationId === event.conversationId);
      if (owns || matchesConv) {
        sendRaw(client.socket, event);
      }
    }
  };

  const nextSeq = (): number => ++seq;

  const dispatchAdapterTurn = async (params: {
    webAdapter: WebAdapter;
    saved: ReturnType<typeof openTurn>;
    ask: string;
    senderId: string;
    userName: string;
    clientTurnId: string;
    messageId: string;
    conversationId: string;
    signal: AbortSignal;
  }): Promise<void> => {
    const { webAdapter, saved, ask, senderId, userName, clientTurnId, messageId, conversationId, signal } = params;
    try {
      const outbound = await webAdapter.dispatch(ask, senderId, {
        messageId,
        threadId: saved.sessionId,
        sessionId: saved.sessionId,
        userName,
        signal,
        detach: false,
        onToken: (delta: string) => {
          fanOut({ type: 'turn.delta', seq: nextSeq(), clientTurnId, messageId, conversationId, delta });
          saved.onToken?.(delta);
        },
        onStatus: (status: { stage?: string; text?: string }) => {
          if (typeof status?.text === 'string') {
            fanOut({
              type: 'turn.status',
              seq: nextSeq(),
              clientTurnId,
              messageId,
              conversationId,
              stage: String(status.stage ?? 'working'),
              text: status.text,
            });
          }
        },
        onReply: saved.onReply,
      });

      const { recentAttr, provider, laneFields } = buildTurnDoneAttribution(saved.sessionId);
      fanOut({
        type: 'turn.done',
        seq: nextSeq(),
        clientTurnId,
        messageId,
        ...saved.persisted,
        conversationId: saved.persisted.conversationId || conversationId,
        reply: outbound.text,
        ...(outbound.markdown !== undefined ? { markdown: outbound.markdown } : {}),
        ...(outbound.card !== undefined ? { card: outbound.card } : {}),
        model: String((outbound as any).model ?? recentAttr?.model ?? 'channel-gateway'),
        provider,
        ...laneFields,
        fallback: Boolean((outbound as any).fallback ?? false),
      });
    } catch (err: any) {
      saved.fail(err?.message || 'Server error');
      throw err;
    }
  };

  const handleSend = async (client: Client, msg: Extract<ChatWsClientMessage, { type: 'send' }>): Promise<void> => {
    const { clientTurnId, text, senderId, userName, requestedSession } = extractSendParams(msg);
    client.ownedTurns.add(clientTurnId);

    const webAdapter = resolveAdapter();
    const sessions: SessionSync | undefined = webAdapter && {
      reset: (id, turns) => {
        (options.gateway ?? webAdapter).clearSessionHistory(id);
        webAdapter.seedSession(id, turns);
      },
    };

    const messageId = randomUUID();
    const abort = new AbortController();
    const active: ActiveTurn = { clientTurnId, messageId, conversationId: requestedSession, abort };
    activeTurns.set(clientTurnId, active);
    activeTurns.set(messageId, active);

    try {
      assertPayloadWithinBounds('ws_chat_message', text, PAYLOAD_BOUNDS.maxContentChars);
      assertReferenceArtifactBounds(msg.referenceArtifactIds);
      const saved = openTurn(webAdapter ? getChatStore() : undefined, sessions, {
        userId: senderId,
        conversationId: requestedSession,
        text,
        editMessageId: typeof msg.editMessageId === 'string' ? msg.editMessageId : undefined,
        regenerateMessageId: typeof msg.regenerateMessageId === 'string' ? msg.regenerateMessageId : undefined,
        referenceArtifactIds: cleanReferenceIds(msg.referenceArtifactIds),
      });

      const conversationId = saved.persisted.conversationId || saved.sessionId;
      active.conversationId = conversationId;
      if (!client.userId) client.userId = senderId;
      if (conversationId) {
        client.conversationId = conversationId;
        bindHandoffSubscription(client, conversationId);
        handoffBus.beginStream(conversationId);
        fanOut({
          type: 'turn.accepted',
          seq: nextSeq(),
          clientTurnId,
          messageId,
          conversationId: saved.persisted.conversationId || conversationId,
          title: saved.persisted.title || '',
          userMessageId: saved.persisted.userMessageId || '',
          assistantMessageId: saved.persisted.assistantMessageId || '',
        });
      }

      const references = await resolveReferences(cleanReferenceIds(saved.referenceArtifactIds), (id) => mnemoryClient.getArtifact(id));
      const ask = withReferences(references.block, saved.ask);

      if (webAdapter) {
        await dispatchAdapterTurn({
          webAdapter,
          saved,
          ask,
          senderId,
          userName,
          clientTurnId,
          messageId,
          conversationId: conversationId ?? '',
          signal: abort.signal,
        });
        return;
      }

      const { sensoryResponder } = await import('../channels/sensory_responder.js');
      const directReply = await sensoryResponder.generateReply({ channel: 'web', senderName: senderId, text });
      fanOut({
        type: 'turn.done',
        seq: nextSeq(),
        clientTurnId,
        messageId,
        conversationId,
        reply: directReply,
        model: 'sensory-direct',
        fallback: true,
      });
    } catch (err: any) {
      fanOut({
        type: 'turn.error',
        seq: nextSeq(),
        clientTurnId,
        messageId,
        conversationId: active.conversationId,
        error: err?.name === 'AbortError' ? 'Turn cancelled' : err?.message || 'Server error',
        status: errorStatusOf(err),
      });
    } finally {
      activeTurns.delete(clientTurnId);
      activeTurns.delete(messageId);
      client.ownedTurns.delete(clientTurnId);
      if (active.conversationId) {
        handoffBus.endStream(active.conversationId);
      }
    }
  };

  const handleMessage = (client: Client, raw: RawData, isBinary: boolean): void => {
    if (isBinary) {
      client.socket.close(1003, 'Text frames only');
      return;
    }
    let msg: ChatWsClientMessage;
    try {
      msg = JSON.parse(String(raw)) as ChatWsClientMessage;
    } catch {
      sendRaw(client.socket, { type: 'error', message: 'Invalid JSON frame' });
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      sendRaw(client.socket, { type: 'error', message: 'Missing frame type' });
      return;
    }

    if (msg.type === 'ping') {
      sendRaw(client.socket, { type: 'pong', at: Date.now() });
      return;
    }

    if (msg.type === 'ack') {
      if (typeof msg.seq === 'number' && Number.isFinite(msg.seq)) {
        client.lastAckSeq = Math.max(client.lastAckSeq, Math.floor(msg.seq));
      }
      return;
    }

    if (msg.type === 'subscribe') {
      const convId = typeof msg.conversationId === 'string' && msg.conversationId.trim() ? msg.conversationId.trim() : null;
      const sinceSeq = typeof msg.sinceSeq === 'number' && Number.isFinite(msg.sinceSeq) ? Math.max(0, Math.floor(msg.sinceSeq)) : 0;
      client.conversationId = convId;
      sendRaw(client.socket, { type: 'subscribed', conversationId: convId, sinceSeq });
      bindHandoffSubscription(client, convId);
      if (sinceSeq > 0) {
        for (const ev of replayBuffer) {
          if (ev.seq <= sinceSeq) continue;
          if (!convId || ev.conversationId === convId || client.ownedTurns.has(ev.clientTurnId)) {
            sendRaw(client.socket, { ...ev, replay: true });
          }
        }
      }
      return;
    }

    if (msg.type === 'cancel') {
      const key = (typeof msg.clientTurnId === 'string' && msg.clientTurnId) || (typeof msg.messageId === 'string' && msg.messageId) || '';
      const turn = key ? activeTurns.get(key) : undefined;
      if (turn) {
        turn.abort.abort(Object.assign(new Error('Cancelled by client'), { name: 'AbortError' }));
      }
      return;
    }

    if (msg.type === 'send') {
      void handleSend(client, msg);
      return;
    }

    sendRaw(client.socket, { type: 'error', message: `Unknown frame type: ${(msg as any).type}` });
  };

  const registerClient = (socket: WebSocket, principal?: ApiPrincipal): void => {
    const client: Client = {
      clientId: `ws-${randomUUID().slice(0, 8)}`,
      socket,
      alive: true,
      conversationId: null,
      ...(principal?.subject && { principalSubject: principal.subject }),
      ...(principal?.tenantId && { tenantId: principal.tenantId }),
      ownedTurns: new Set(),
      lastAckSeq: 0,
    };
    clients.add(client);
    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('message', (data, isBinary) => handleMessage(client, data, isBinary));
    socket.on('close', () => {
      client.unsubscribeHandoff?.();
      clients.delete(client);
    });
    socket.on('error', () => {
      client.unsubscribeHandoff?.();
      clients.delete(client);
    });
    sendRaw(socket, { type: 'hello', protocol: CHAT_WS_PROTOCOL, serverTime: Date.now(), lastSeq: seq });
  };

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.socket.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      try {
        client.socket.ping();
      } catch {
        client.socket.terminate();
        clients.delete(client);
      }
    }
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref?.();

  const stopUpgrade = routeUpgrade(server, CHAT_WS_PATH, async (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!(await admitUpgrade(req, socket, options.authenticate))) return;
    if (clients.size >= maxClients) return refuseUpgrade(socket, 503, 'Service Unavailable');
    const principal = options.authenticate ? await options.authenticate.authenticate(req.headers) : undefined;
    wss.handleUpgrade(req, socket, head, (ws) => {
      registerClient(ws, principal);
    });
  });

  return {
    get clients() {
      return clients.size;
    },
    close() {
      clearInterval(heartbeat);
      stopUpgrade();
      for (const turn of new Set(activeTurns.values())) {
        turn.abort.abort(Object.assign(new Error('Server shutting down'), { name: 'AbortError' }));
      }
      activeTurns.clear();
      for (const client of clients) {
        try {
          client.socket.close(1001, 'Server shutting down');
        } catch {
          // Ignore close errors
        }
      }
      clients.clear();
      wss.close();
    },
  };
}
