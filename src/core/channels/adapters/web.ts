/**
 * Web In-Process Channel Adapter.
 *
 * Mounts the web chat interface directly onto the Channel Gateway,
 * bridging asynchronous Express HTTP requests to the event-driven Gateway pipeline.
 */
import { randomUUID } from 'node:crypto';
import type {
  ChannelAdapter,
  ChannelId,
  InboundMessage,
  OutboundMessage,
  IncomingMessage,
  OutgoingMessage,
  MessageKind,
} from '../types.js';
import type { ChatStatus } from '../turn_status.js';

export interface WebAdapterOptions {
  timeoutMs?: number;
  /** How long a (non-streaming) request is held open before it is detached; 0 turns detaching off. Default `webDetachMs()`. */
  detachMs?: number;
  maxRecentSent?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** How long the web channel waits for the pipeline before it answers "timed out" (WEB_CHANNEL_TIMEOUT_MS / PIPELINE_TIMEOUT_MS, default 120 s). */
export function webChannelTimeoutMs(): number {
  const envTimeout = Number(process.env.WEB_CHANNEL_TIMEOUT_MS || process.env.PIPELINE_TIMEOUT_MS);
  return Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 120_000;
}

/**
 * How long a plain (non-streaming) web request waits before the answer is promised for later instead (`PIPELINE_WEB_DETACH_MS`,
 * default 15 s; `0` or `off` disables). Past it the request returns at once with `detached: true`, the turn keeps running, and the
 * answer is read from `GET /api/chat/replies`. A streaming request is not detached: its tokens already show it is alive.
 */
export function webDetachMs(): number {
  const raw = process.env.PIPELINE_WEB_DETACH_MS?.trim();
  if (raw && /^(off|false)$/i.test(raw)) return 0;
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : 15_000;
}

/**
 * Whether a web message belongs to a thread of its own: the page named its conversation, which is then all the context there is. The
 * person's other conversations share their user id, so the per-person buffer must not be mixed in. (Without a name the web channel
 * opens a new thread per message, and the per-person buffer is what holds the conversation.)
 */
export function ownsThread(msg: Pick<InboundMessage, 'channel' | 'threadId' | 'replyTo'>): boolean {
  return msg.channel === 'web' && msg.threadId !== msg.replyTo;
}

/** What `dispatch` resolves with when it detached: a notice for the person, and the key to fetch the answer by. */
export type DetachedReply = OutgoingMessage & { detached?: true; messageId?: string; threadId?: string };

/** The state of an answer that was promised for later. */
export type DetachedReplyState = { status: 'pending' } | { status: 'ready'; reply: OutgoingMessage } | { status: 'unknown' };

const DETACHED_KEEP = 100;
const DETACHED_TTL_MS = 30 * 60 * 1000;

let sharedWebAdapter: WebAdapter | undefined;

export function getSharedWebAdapter(): WebAdapter | undefined {
  return sharedWebAdapter;
}

export function useWebAdapter(adapter?: WebAdapter): void {
  sharedWebAdapter = adapter;
}

export class WebAdapter implements ChannelAdapter {
  readonly id: ChannelId = 'web';
  readonly name = 'Web In-Process Chat';
  private _connected = false;
  onMessage: (msg: InboundMessage) => void = () => {};

  /** Correlation map: pending request resolvers keyed by message ID (and thread ID fallback) */
  private readonly pendingRequests = new Map<string, (reply: OutgoingMessage) => void>();
  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();

  /** History of outbound messages dispatched back to web chat */
  readonly sentHistory: Array<{ threadId: string; message: OutboundMessage; sentAt: number }> = [];
  private readonly maxRecentSent: number;
  private readonly timeoutMs: number;
  private readonly detachMs: number;
  /** Answers promised for later, by message ID: pending until the pipeline answers (or times out), then ready until fetched or expired. */
  private readonly detachedReplies = new Map<string, { threadId: string; createdAt: number; reply?: OutgoingMessage }>();
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

  constructor(options: WebAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? webChannelTimeoutMs();
    this.detachMs = options.detachMs ?? webDetachMs();
    this.maxRecentSent = options.maxRecentSent ?? 50;
    this.log = options.log ?? ((level, msg) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[WebAdapter] ${msg}`);
    });
    sharedWebAdapter = this;
  }

  get connected(): boolean {
    return this._connected;
  }

  async start(): Promise<void> {
    this._connected = true;
    this.log('info', 'WebAdapter connected to in-process channel pipeline');
  }

  /** Listeners for a reply as it is being written, keyed by the message they belong to (set by `dispatch`, dropped when it settles). */
  private readonly tokenSinks = new Map<string, (delta: string) => void>();
  /** The same for the stage a turn has reached (see `TurnStatus`). */
  private readonly statusSinks = new Map<string, (status: ChatStatus) => void>();

  statusSink(messageId: string | undefined): ((status: ChatStatus) => void) | undefined {
    return messageId ? this.statusSinks.get(messageId) : undefined;
  }

  /** How a turn was asked, by the message it belongs to: a way to stop it, whether the answer will be spoken, and an optional unified trace ID. */
  private readonly turnOptions = new Map<string, { signal?: AbortSignal; voice?: boolean; traceId?: string }>();
  /** Turns stopped on purpose, so the answer the gateway still sends for one is dropped without a warning. */
  private readonly stopped = new Map<string, number>();

  turnOf(messageId: string | undefined): { signal?: AbortSignal; voice?: boolean; traceId?: string } {
    return (messageId && this.turnOptions.get(messageId)) || {};
  }

  /** The listener for the message `messageId` (an inbound message's `replyTo`), if its sender asked to see the reply as it is written. */
  tokenSink(messageId: string | undefined): ((delta: string) => void) | undefined {
    return messageId ? this.tokenSinks.get(messageId) : undefined;
  }

  /** The answer to a detached request: `pending` while the turn runs, `ready` with the reply once it has answered. */
  detachedReply(messageId: string): DetachedReplyState {
    const held = this.detachedReplies.get(messageId);
    if (!held) return { status: 'unknown' };
    if (Date.now() - held.createdAt > DETACHED_TTL_MS) {
      this.detachedReplies.delete(messageId);
      return { status: 'unknown' };
    }
    return held.reply ? { status: 'ready', reply: held.reply } : { status: 'pending' };
  }

  private holdDetached(messageId: string, threadId: string): void {
    const now = Date.now();
    for (const [id, held] of this.detachedReplies) {
      if (now - held.createdAt > DETACHED_TTL_MS || this.detachedReplies.size >= DETACHED_KEEP) this.detachedReplies.delete(id);
    }
    this.detachedReplies.set(messageId, { threadId, createdAt: now });
  }

  /** Rolling buffer of the last 10–20 messages per session ID */
  private readonly sessionBuffers = new Map<string, Array<{ role: 'user' | 'assistant'; content: string; timestamp: number }>>();
  private readonly maxSessionBuffer: number = 20;

  recordTurn(sessionId: string, role: 'user' | 'assistant', content: string): void {
    if (!sessionId) return;
    const history = this.sessionBuffers.get(sessionId) ?? [];
    history.push({ role, content, timestamp: Date.now() });
    if (history.length > this.maxSessionBuffer) {
      history.shift();
    }
    this.sessionBuffers.set(sessionId, history);
  }

  getSessionHistory(sessionId: string): Array<{ role: 'user' | 'assistant'; content: string; timestamp: number }> {
    return [...(this.sessionBuffers.get(sessionId) ?? [])];
  }

  /** Gives a session the turns it had before the process restarted. A session that already has turns is left as it is. */
  seedSession(sessionId: string, turns: ReadonlyArray<{ role: 'user' | 'assistant'; content: string; timestamp?: number }>): void {
    if (!sessionId || turns.length === 0 || (this.sessionBuffers.get(sessionId)?.length ?? 0) > 0) return;
    const now = Date.now();
    this.sessionBuffers.set(sessionId, turns.slice(-this.maxSessionBuffer).map((t) => ({ role: t.role, content: t.content, timestamp: t.timestamp ?? now })));
  }

  clearSessionHistory(sessionId: string): void {
    this.sessionBuffers.delete(sessionId);
  }

  async stop(): Promise<void> {
    this._connected = false;
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.pendingRequests.clear();
    this.tokenSinks.clear();
    this.statusSinks.clear();
    this.turnOptions.clear();
    this.sessionBuffers.clear();
  }

  /**
   * Ingress Handler: transforms web payload into a standard IncomingMessage with channel: 'web',
   * registers the resolver in the correlation map, and dispatches to the gateway.
   */
  async dispatch(
    message: string,
    user: string = 'web-user',
    meta?: Record<string, unknown>
  ): Promise<DetachedReply> {
    // A function in the meta is the listener for the reply as it is written; `onReply` is told the final answer once, even when the
    // request was detached or its caller left. Neither is part of the message
    const { onToken, onReply, onStatus, signal, voice, traceId, ...plainMeta } = meta ?? {};
    meta = plainMeta;
    const messageId = String(meta?.messageId || randomUUID());
    const threadId = String(meta?.threadId || messageId);
    const sessionId = typeof meta?.sessionId === 'string' ? meta.sessionId : threadId;
    if (typeof onToken === 'function') this.tokenSinks.set(messageId, onToken as (delta: string) => void);
    if (typeof onStatus === 'function') this.statusSinks.set(messageId, onStatus as (status: ChatStatus) => void);
    const stopSignal = signal instanceof AbortSignal ? signal : undefined;
    const traceIdStr = typeof traceId === 'string' && traceId.trim() ? traceId.trim() : undefined;
    if (stopSignal || voice === true || traceIdStr) {
      this.turnOptions.set(messageId, {
        ...(stopSignal && { signal: stopSignal }),
        ...(voice === true && { voice: true }),
        ...(traceIdStr && { traceId: traceIdStr }),
      });
    }
    const text = message.trim();
    const isCommand = /^\/([a-z0-9_-]+)(?:\s+(.*))?$/i.test(text);

    // Record user turn in the rolling session buffer
    this.recordTurn(threadId, 'user', message);
    if (sessionId !== threadId) {
      this.recordTurn(sessionId, 'user', message);
    }

    const inbound: IncomingMessage = {
      channel: 'web',
      threadId,
      userId: user,
      userName: typeof meta?.userName === 'string' ? meta.userName : user,
      text: message,
      kind: isCommand ? 'command' : 'text',
      replyTo: messageId,
      raw: { message, user, meta, messageId, sessionId },
      timestamp: Date.now(),
      isCommand,
      commandSource: meta?.voice ? 'voice' : 'web_ui',
      trustTier: 'T3_LOCAL_OPERATOR',
    };

    // A request that streams is shown to be alive by its tokens; any other is detached when the answer is slow
    const detachAfter = typeof onToken === 'function' || meta?.detach === false ? 0 : this.detachMs;

    return new Promise<DetachedReply>((resolveReply, reject) => {
      let detached = false;
      let detachTimer: NodeJS.Timeout | undefined;
      const resolve = (reply: OutgoingMessage) => {
        clearTimeout(detachTimer);
        this.tokenSinks.delete(messageId);
        this.statusSinks.delete(messageId);
        this.turnOptions.delete(messageId);
        stopSignal?.removeEventListener('abort', onStop);
        // Once the caller was answered with the notice, the real answer is kept for it to fetch
        if (detached) {
          const held = this.detachedReplies.get(messageId);
          if (held) held.reply = reply;
        }
        if (typeof onReply === 'function') {
          try {
            (onReply as (reply: OutgoingMessage) => void)(reply);
          } catch (err: any) {
            this.log('warn', `onReply for ${messageId} failed: ${err?.message ?? err}`);
          }
        }
        resolveReply(reply);
      };
      if (detachAfter > 0 && detachAfter < this.timeoutMs) {
        detachTimer = setTimeout(() => {
          detached = true;
          this.holdDetached(messageId, threadId);
          this.log('info', `Request ${messageId} (thread: "${threadId}") is taking longer than ${detachAfter}ms; detached, the answer is kept for GET /api/chat/replies`);
          resolveReply({
            text: 'This is taking longer than usual. It keeps working in the background; your answer will be here as soon as it is ready.',
            detached: true,
            messageId,
            threadId,
          });
        }, detachAfter);
      }
      const timer = setTimeout(() => {
        this.pendingRequests.delete(messageId);
        this.pendingTimers.delete(messageId);
        if (threadId !== messageId) {
          this.pendingRequests.delete(threadId);
          this.pendingTimers.delete(threadId);
        }
        this.log('warn', `Request ${messageId} (thread: "${threadId}") timed out after ${this.timeoutMs}ms waiting for response from agent pipeline`);
        resolve({
          text: 'Request timed out waiting for response from agent pipeline.',
        });
      }, this.timeoutMs);

      const resolver = (reply: OutgoingMessage) => {
        const activeTimer = this.pendingTimers.get(messageId);
        if (activeTimer) clearTimeout(activeTimer);

        this.pendingRequests.delete(messageId);
        this.pendingTimers.delete(messageId);
        if (threadId !== messageId) {
          this.pendingRequests.delete(threadId);
          this.pendingTimers.delete(threadId);
        }
        resolve(reply);
      };

      // Stopped on purpose (the person spoke over the answer): nobody is waiting any more, and the answer that may still come is dropped
      const onStop = () => {
        clearTimeout(timer);
        clearTimeout(detachTimer);
        for (const key of new Set([messageId, threadId])) {
          this.pendingRequests.delete(key);
          this.pendingTimers.delete(key);
        }
        this.tokenSinks.delete(messageId);
        this.statusSinks.delete(messageId);
        // Keep turnOptions with aborted signal so in-flight gateway checks still observe signal.aborted
        this.stopped.set(messageId, Date.now());
        for (const [id, at] of this.stopped) {
          if (Date.now() - at > 5 * 60_000) {
            this.stopped.delete(id);
            this.turnOptions.delete(id);
          }
        }
        reject(Object.assign(new Error('The turn was stopped'), { name: 'AbortError' }));
      };
      if (stopSignal?.aborted) return onStop();
      stopSignal?.addEventListener('abort', onStop, { once: true });

      this.pendingRequests.set(messageId, resolver);
      this.pendingTimers.set(messageId, timer);
      if (threadId !== messageId) {
        this.pendingRequests.set(threadId, resolver);
        this.pendingTimers.set(threadId, timer);
      }

      try {
        this.onMessage(inbound);
      } catch (err) {
        clearTimeout(timer);
        stopSignal?.removeEventListener('abort', onStop);
        this.tokenSinks.delete(messageId);
        this.statusSinks.delete(messageId);
        this.turnOptions.delete(messageId);
        this.pendingRequests.delete(messageId);
        this.pendingTimers.delete(messageId);
        if (threadId !== messageId) {
          this.pendingRequests.delete(threadId);
          this.pendingTimers.delete(threadId);
        }
        reject(err);
      }
    });
  }

  /**
   * Egress Handler: fulfills the matching pending request promise when the Gateway
   * emits an outgoing response to the web channel.
   */
  async send(threadId: string, message: OutgoingMessage): Promise<void> {
    // If message is for a turn that was explicitly stopped, drop it immediately without resolving any other pending request
    if (message.replyTo && this.stopped.has(message.replyTo)) {
      return;
    }

    const record = { threadId, message, sentAt: Date.now() };
    this.sentHistory.push(record);
    if (this.sentHistory.length > this.maxRecentSent) {
      this.sentHistory.shift();
    }

    // Correlation lookup: match by message.replyTo first.
    // If message.replyTo is provided, DO NOT fall back to threadId, to prevent cross-talk between turns in the same thread.
    let correlationKey: string | undefined;
    if (message.replyTo) {
      correlationKey = this.pendingRequests.has(message.replyTo) ? message.replyTo : undefined;
    } else if (threadId && this.pendingRequests.has(threadId)) {
      correlationKey = threadId;
    }

    if (correlationKey) {
      const resolver = this.pendingRequests.get(correlationKey);
      if (resolver) {
        // Record assistant reply in the rolling session buffer only for matched active turns
        this.recordTurn(threadId, 'assistant', message.text);
        if (message.replyTo && message.replyTo !== threadId) {
          this.recordTurn(message.replyTo, 'assistant', message.text);
        }
        resolver(message);
        return;
      }
    }

    this.log('warn', `No pending request found for outgoing message on web channel (thread: "${threadId}", replyTo: "${message.replyTo}")`);
  }

  /**
   * Immediately settles a pending web turn that was classified as noise / ignored
   * without recording a blank assistant turn in chat history or waiting for `timeoutMs`.
   */
  settleIgnored(messageId: string | undefined, threadId?: string): boolean {
    if (messageId && this.stopped.has(messageId)) return false;
    let correlationKey: string | undefined;
    if (messageId) {
      correlationKey = this.pendingRequests.has(messageId) ? messageId : undefined;
    } else if (threadId && this.pendingRequests.has(threadId)) {
      correlationKey = threadId;
    }
    if (!correlationKey) return false;
    const resolver = this.pendingRequests.get(correlationKey);
    if (!resolver) return false;
    resolver({ text: '', ...(messageId ? { replyTo: messageId } : {}) });
    return true;
  }
}
