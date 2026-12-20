/**
 * One WebSocket for everything that is live: `/api/presence/ws`.
 *
 * Today it carries the presence bus (events and notices) to a page. It is the one connection later features share: the voice
 * channel will send audio frames over it, which is why messages are typed JSON objects with a `type`, and binary frames are refused
 * for now (close code 1003) instead of being ignored.
 *
 * Messages from the server
 *   { type: 'hello', protocol: 1, serverTime, lastSeq, unread }       on connection
 *   { type: 'event', event, replay? }                                  a bus event (replay: true when sent from the backlog)
 *   { type: 'notice', notice, replay? }                                a notice Seraph raised unprompted
 *   { type: 'subscribed', kinds, since }                               the answer to `subscribe`
 *   { type: 'pong', at } | { type: 'error', message }
 * Messages from the client
 *   { type: 'subscribe', kinds?: string[], since?: number, notices?: boolean }
 *       kinds: event kinds wanted (default: everything except chatter, see CHATTER_KINDS; naming a chatter kind opts in to it).
 *       since: replay kept events after this seq first. notices: whether notices are sent (default true; unread ones first).
 *   { type: 'read', ids?: number[] }   marks notices read      { type: 'ping' }
 *
 * The same rules as the HTTP API: the request must be addressed to this machine from a page on this machine, and carry the API
 * token when one is required. A browser cannot set headers on a WebSocket, so the token may also be given as `?token=` (the dev
 * proxy adds the header itself); a page without a token is refused when the server requires one.
 */
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { ApiAuthenticator } from '../server/api_auth.js';
import { admitUpgrade, refuseUpgrade as refuse, routeUpgrade } from '../server/upgrade.js';
import { registerServerDisposer } from '../subsystems/registry.js';
import { CHATTER_KINDS, type Happening } from './bus.js';
import { getPresence, type PresenceRuntime } from './runtime.js';

import { z } from 'zod';

export const PRESENCE_WS_PATH = '/api/presence/ws';
export const PROTOCOL_VERSION = 1;

export const BasePresenceEventSchema = z.object({
  kind: z.string(),
  seq: z.number().optional(),
  at: z.number().optional(),
  workspace: z.string().optional(),
  created_by_run_id: z.any().optional(),
  error: z.string().optional(),
  summary: z.string().optional(),
  sample: z.array(z.string()).optional(),
}).passthrough();

export const PublicPresenceEventSchema = BasePresenceEventSchema.omit({
  created_by_run_id: true,
});

function sanitizePath(str: string): string {
  return str.replace(/(?:[a-zA-Z]:[\\/]|(?:\/[a-zA-Z0-9._-]+)+)[\\/][a-zA-Z0-9._\-/\\]+/g, (match) => {
    return match.split(/[/\\]/).pop() || 'file';
  });
}

export function projectPublicPresenceEvent<T extends Record<string, unknown>>(event: T): T {
  if (!event || typeof event !== 'object') return event;
  const parsed = PublicPresenceEventSchema.parse(event);
  const copy: Record<string, unknown> = { ...parsed };
  delete copy.created_by_run_id;

  if (typeof copy.workspace === 'string') {
    copy.workspace = copy.workspace.split(/[/\\]/).pop() || 'workspace';
  }
  if (typeof copy.error === 'string') {
    copy.error = sanitizePath(copy.error);
  }
  if (typeof copy.summary === 'string') {
    copy.summary = sanitizePath(copy.summary);
  }
  if (Array.isArray(copy.sample)) {
    copy.sample = copy.sample.map((s) => (typeof s === 'string' ? s.split(/[/\\]/).pop() || s : s));
  }
  return copy as T;
}

const MAX_CLIENTS = 20;
const MAX_MESSAGE_BYTES = 64 * 1024;
const HEARTBEAT_MS = 30_000;
/** Above this many unsent bytes a client gets no chatter; above the hard limit it is dropped (it is not reading). */
const SOFT_BACKLOG = 1024 * 1024;
const HARD_BACKLOG = 8 * 1024 * 1024;
const MAX_REPLAY = 500;

export interface PresenceSocketOptions {
  /** The authenticator the HTTP API uses; absent when authentication is off. */
  authenticate?: Pick<ApiAuthenticator, 'authenticate'>;
  /** Where the runtime comes from (default: the server's own); a test passes its own. */
  runtime?: () => PresenceRuntime | undefined;
  heartbeatMs?: number;
  maxClients?: number;
}

export interface PresenceSocket {
  /** How many pages are connected. */
  readonly clients: number;
  /** Disconnects everyone and stops accepting connections. */
  close(): void;
}

interface Client {
  socket: WebSocket;
  alive: boolean;
  /** null: the default (everything except chatter). */
  kinds: Set<string> | null;
  notices: boolean;
  unsubscribers: Array<() => void>;
}

export function attachPresenceSocket(server: http.Server, options: PresenceSocketOptions = {}): PresenceSocket {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const clients = new Set<Client>();
  const runtimeOf = options.runtime ?? getPresence;
  const maxClients = options.maxClients ?? MAX_CLIENTS;

  const send = (client: Client, message: unknown, chatter = false): void => {
    const { socket } = client;
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > HARD_BACKLOG) return void socket.terminate();
    if (chatter && socket.bufferedAmount > SOFT_BACKLOG) return;
    socket.send(JSON.stringify(message));
  };

  const wants = (client: Client, event: Happening): boolean =>
    client.kinds ? client.kinds.has(event.kind) : !CHATTER_KINDS.has(event.kind);

  const subscribe = (client: Client, runtime: PresenceRuntime, request: Record<string, unknown>): void => {
    for (const off of client.unsubscribers) off();
    client.unsubscribers = [];
    const kinds = Array.isArray(request.kinds) ? request.kinds.filter((k): k is string => typeof k === 'string') : [];
    client.kinds = kinds.length ? new Set(kinds) : null;
    client.notices = request.notices !== false;
    const since = Number.isInteger(request.since) && (request.since as number) >= 0 ? (request.since as number) : undefined;

    // Publishing is synchronous, so the backlog read below and the listener added here cannot miss or repeat an event between them
    client.unsubscribers.push(
      runtime.bus.subscribe((event) => {
        if (wants(client, event)) send(client, { type: 'event', event: projectPublicPresenceEvent(event) }, CHATTER_KINDS.has(event.kind));
      })
    );
    if (client.notices) client.unsubscribers.push(runtime.notifier.onNotice((notice) => send(client, { type: 'notice', notice })));

    send(client, { type: 'subscribed', kinds: kinds.length ? kinds : 'default', since: since ?? null });
    if (since !== undefined) {
      const backlog = runtime.bus.since(since, client.kinds ?? undefined).filter((e) => wants(client, e));
      for (const event of backlog.slice(-MAX_REPLAY)) send(client, { type: 'event', event: projectPublicPresenceEvent(event), replay: true });
    }
    if (client.notices) for (const notice of runtime.notifier.list({ unreadOnly: true })) send(client, { type: 'notice', notice, replay: true });
  };

  const onMessage = (client: Client, runtime: PresenceRuntime, data: RawData, isBinary: boolean): void => {
    if (isBinary) return void client.socket.close(1003, 'binary frames are not supported yet');
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(String(data));
    } catch {
      return send(client, { type: 'error', message: 'Messages are JSON objects with a "type".' });
    }
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
      return send(client, { type: 'error', message: 'Messages are JSON objects with a "type".' });
    }
    switch (message.type) {
      case 'subscribe':
        return subscribe(client, runtime, message);
      case 'read': {
        const ids = Array.isArray(message.ids) ? message.ids.filter((n): n is number => Number.isInteger(n)) : undefined;
        const changed = runtime.notifier.markRead(ids);
        return send(client, { type: 'read', changed, unread: runtime.notifier.unread });
      }
      case 'ping':
        return send(client, { type: 'pong', at: Date.now() });
      default:
        return send(client, { type: 'error', message: `Unknown message type "${message.type}".` });
    }
  };

  const onUpgrade = async (req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    // The HTTP rules: this machine only, from a page on it or from the UI, with the token
    if (!(await admitUpgrade(req, socket, options.authenticate))) return;

    const runtime = runtimeOf();
    if (!runtime) return refuse(socket, 503, 'Service Unavailable');
    if (clients.size >= maxClients) return refuse(socket, 503, 'Too Many Connections');

    wss.handleUpgrade(req, socket, head, (ws) => {
      const client: Client = { socket: ws, alive: true, kinds: null, notices: true, unsubscribers: [] };
      clients.add(client);
      ws.on('pong', () => (client.alive = true));
      ws.on('message', (data, isBinary) => {
        try {
          onMessage(client, runtime, data, isBinary);
        } catch (err) {
          send(client, { type: 'error', message: (err as Error)?.message ?? 'Could not handle the message.' });
        }
      });
      const end = () => {
        for (const off of client.unsubscribers) off();
        client.unsubscribers = [];
        clients.delete(client);
      };
      ws.on('close', end);
      ws.on('error', end);
      send(client, { type: 'hello', protocol: PROTOCOL_VERSION, serverTime: Date.now(), lastSeq: runtime.bus.lastSeq, unread: runtime.notifier.unread });
      // Until the page says otherwise it gets the default feed, so a page that only listens needs no message at all
      subscribe(client, runtime, {});
    });
  };

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.socket.terminate();
        continue;
      }
      client.alive = false;
      try {
        client.socket.ping();
      } catch {
        client.socket.terminate();
      }
    }
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref?.();

  const unroute = routeUpgrade(server, PRESENCE_WS_PATH, (req, socket, head) => onUpgrade(req, socket, head));

  const close = () => {
    clearInterval(heartbeat);
    unroute();
    for (const client of [...clients]) client.socket.close(1001, 'server stopping');
    wss.close();
  };
  registerServerDisposer(server, 'presence-ws', close, 'feature');

  return {
    get clients() {
      return clients.size;
    },
    close,
  };
}
