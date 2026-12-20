/**
 * Shared WebSocket client for `/api/chat/ws` with exponential backoff + jitter,
 * sequence-number deduplication, mid-stream reconnect replay, and clean fallback signaling.
 */
import { ApiError, apiUrl } from './apiClient.js';
import type { ChatMeta, ChatReply, SendOptions } from './chatApi.js';

export type ChatTransportState = 'connecting' | 'live' | 'reconnecting' | 'fallback';

export interface ChatJobUpdateFrame {
  type: 'job_update';
  event: 'job.queued' | 'job.needs_input' | 'job.completed' | 'job.failed';
  jobId: string;
  conversationId: string;
  runEpoch: number;
  status: string;
  title: string;
  message: string;
  question?: string;
  assistantMessageId?: string;
  voiceDeferred?: boolean;
  replayed?: boolean;
  at: number;
}

export class ChatWsUnavailableError extends Error {
  override name = 'ChatWsUnavailableError';
  constructor(message = 'Chat WebSocket unavailable') {
    super(message);
  }
}

/**
 * Pure monotonic + bounded-set deduplicator for server `seq` numbers.
 * Prevents duplicate token rendering when reconnect replays overlap with live frames.
 */
export class ChatSeqTracker {
  private last = 0;
  private readonly seen = new Set<number>();
  private readonly maxSeen: number;

  constructor(maxSeen = 500) {
    this.maxSeen = maxSeen;
  }

  get lastSeq(): number {
    return this.last;
  }

  /** Returns true if `seq` has not been seen yet (and records it); false for duplicates. */
  accept(seq: number | undefined): boolean {
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq <= 0) return true;
    const n = Math.floor(seq);
    if (this.seen.has(n)) return false;
    this.seen.add(n);
    if (this.seen.size > this.maxSeen) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    if (n > this.last) this.last = n;
    return true;
  }

  seed(seq: number): void {
    if (Number.isFinite(seq) && seq > this.last) this.last = Math.floor(seq);
  }

  reset(): void {
    this.last = 0;
    this.seen.clear();
  }
}

interface PendingTurn {
  clientTurnId: string;
  onToken: (delta: string) => void;
  onMeta?: (meta: ChatMeta) => void;
  onStatus?: (status: { stage: string; text: string }) => void;
  resolve: (reply: ChatReply) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;
const CONNECT_WAIT_MS = 1800;
const PING_INTERVAL_MS = 20_000;

function chatWsUrl(): string {
  const url = new URL(apiUrl('/chat/ws'), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function backoffWithJitter(attempt: number): number {
  const raw = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.min(attempt, 5)));
  const jitter = raw * (0.8 + Math.random() * 0.4);
  return Math.round(jitter);
}

let turnSeq = 0;

export class ChatWsClient {
  private socket: WebSocket | null = null;
  private state: ChatTransportState = 'connecting';
  private activeConversationId: string | null = null;
  private readonly stateListeners = new Set<(s: ChatTransportState) => void>();
  private readonly jobUpdateListeners = new Set<(frame: ChatJobUpdateFrame) => void>();
  private readonly seenJobUpdates = new Set<string>();
  private readonly pendingTurns = new Map<string, PendingTurn>();
  private readonly seqTracker = new ChatSeqTracker();
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectAttempt = 0;
  private hadOpen = false;
  private started = false;
  private closed = false;
  private openWaiters: Array<(ok: boolean) => void> = [];

  getState(): ChatTransportState {
    return this.state;
  }

  subscribeState(listener: (s: ChatTransportState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    this.ensureStarted();
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** Subscribes to out-of-band `job_update` frames pushed by `AsyncHandoffBus` for the active conversation. */
  subscribeJobUpdates(listener: (frame: ChatJobUpdateFrame) => void): () => void {
    this.jobUpdateListeners.add(listener);
    this.ensureStarted();
    return () => {
      this.jobUpdateListeners.delete(listener);
    };
  }

  setConversation(conversationId: string | null): void {
    this.activeConversationId = conversationId;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.sendFrame({
        type: 'subscribe',
        conversationId,
        sinceSeq: this.seqTracker.lastSeq,
      });
    }
  }

  private setState(next: ChatTransportState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private resolveWaiters(ok: boolean): void {
    const list = this.openWaiters;
    this.openWaiters = [];
    for (const fn of list) fn(ok);
  }

  private sendFrame(payload: unknown): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  ensureStarted(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.connect();
  }

  private connect(): void {
    if (this.closed) return;
    // Single-flight guard: never open a second socket while one is already connecting or open
    if (this.socket && (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN)) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (typeof WebSocket === 'undefined' || typeof window === 'undefined') {
      this.setState('fallback');
      this.resolveWaiters(false);
      return;
    }
    this.setState(this.hadOpen ? 'reconnecting' : 'connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(chatWsUrl());
    } catch {
      this.setState('fallback');
      this.resolveWaiters(false);
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    ws.onopen = () => {
      if (this.closed || this.socket !== ws) return;
      this.hadOpen = true;
      this.reconnectAttempt = 0;
      this.setState('live');
      this.resolveWaiters(true);
      this.sendFrame({
        type: 'subscribe',
        conversationId: this.activeConversationId,
        sinceSeq: this.seqTracker.lastSeq,
      });
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.socket?.readyState === WebSocket.OPEN) this.sendFrame({ type: 'ping' });
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = (ev) => {
      if (this.closed || this.socket !== ws) return;
      this.handleFrame(ev.data);
    };

    ws.onerror = () => {
      // Handled in onclose
    };

    ws.onclose = () => {
      if (this.socket === ws) this.socket = null;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = undefined;
      }
      if (this.closed) return;
      this.resolveWaiters(false);
      this.setState(this.hadOpen ? 'reconnecting' : 'fallback');
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = backoffWithJitter(this.reconnectAttempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private handleFrame(raw: unknown): void {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello') {
      if (typeof msg.lastSeq === 'number' && this.seqTracker.lastSeq === 0) {
        this.seqTracker.seed(msg.lastSeq);
      }
      return;
    }
    if (msg.type === 'pong' || msg.type === 'subscribed') return;

    if (msg.type === 'job_update' && typeof msg.jobId === 'string') {
      const dedupeKey = `${msg.jobId}:${String(msg.event)}:${String(msg.at ?? '')}`;
      if (this.seenJobUpdates.has(dedupeKey)) return;
      this.seenJobUpdates.add(dedupeKey);
      if (this.seenJobUpdates.size > 300) {
        const oldest = this.seenJobUpdates.values().next().value;
        if (oldest !== undefined) this.seenJobUpdates.delete(oldest);
      }
      for (const listener of this.jobUpdateListeners) {
        try {
          listener(msg as ChatJobUpdateFrame);
        } catch {
          // Ignore subscriber errors
        }
      }
      return;
    }

    if (typeof msg.seq === 'number') {
      if (!this.seqTracker.accept(msg.seq)) return;
      this.sendFrame({ type: 'ack', seq: msg.seq });
    }

    const turnId = typeof msg.clientTurnId === 'string' ? msg.clientTurnId : '';
    const turn = turnId ? this.pendingTurns.get(turnId) : undefined;
    if (!turn) return;

    if (msg.type === 'turn.accepted') {
      if (msg.conversationId) {
        this.activeConversationId = String(msg.conversationId);
        turn.onMeta?.({
          conversationId: String(msg.conversationId),
          title: String(msg.title ?? ''),
          userMessageId: String(msg.userMessageId ?? ''),
          assistantMessageId: String(msg.assistantMessageId ?? ''),
        });
      }
      return;
    }

    if (msg.type === 'turn.status' && typeof msg.text === 'string') {
      turn.onStatus?.({ stage: String(msg.stage ?? 'working'), text: msg.text });
      return;
    }

    if (msg.type === 'turn.delta' && typeof msg.delta === 'string') {
      turn.onToken(msg.delta);
      return;
    }

    if (msg.type === 'turn.done') {
      this.pendingTurns.delete(turnId);
      turn.cleanup();
      turn.resolve({
        reply: String(msg.reply ?? ''),
        ...(typeof msg.markdown === 'string' ? { markdown: msg.markdown } : {}),
        ...(typeof msg.model === 'string' ? { model: msg.model } : {}),
        ...(msg.provider === 'primary' || msg.provider === 'secondary' || msg.provider === 'reflex' ? { provider: msg.provider } : {}),
        ...(msg.lane === 'decision' || msg.lane === 'agent' || msg.lane === 'background' ? { lane: msg.lane } : {}),
        ...(typeof msg.latencyMs === 'number' ? { latencyMs: msg.latencyMs } : {}),
        ...(typeof msg.conversationId === 'string' ? { conversationId: msg.conversationId } : {}),
        ...(typeof msg.title === 'string' ? { title: msg.title } : {}),
        ...(typeof msg.userMessageId === 'string' ? { userMessageId: msg.userMessageId } : {}),
        ...(typeof msg.assistantMessageId === 'string' ? { assistantMessageId: msg.assistantMessageId } : {}),
      });
      return;
    }

    if (msg.type === 'turn.error') {
      this.pendingTurns.delete(turnId);
      turn.cleanup();
      turn.reject(new ApiError(String(msg.error ?? 'Chat failed'), Number(msg.status ?? 500)));
    }
  }

  private async waitUntilOpen(timeoutMs = CONNECT_WAIT_MS): Promise<boolean> {
    if (this.socket?.readyState === WebSocket.OPEN) return true;
    this.ensureStarted();
    if (this.state === 'fallback' && !this.socket) return false;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.openWaiters.push(done);
    });
  }

  async sendTurn(message: string, onToken: (delta: string) => void, options: SendOptions = {}): Promise<ChatReply> {
    const ready = await this.waitUntilOpen();
    if (!ready || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new ChatWsUnavailableError();
    }

    const clientTurnId = `ws-turn-${Date.now()}-${++turnSeq}`;
    if (options.conversationId) {
      this.activeConversationId = options.conversationId;
    }

    return new Promise<ChatReply>((resolve, reject) => {
      const onAbort = () => {
        this.sendFrame({ type: 'cancel', clientTurnId });
        this.pendingTurns.delete(clientTurnId);
        reject(new ApiError('Turn cancelled', 0));
      };
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        options.signal?.removeEventListener('abort', onAbort);
      };

      this.pendingTurns.set(clientTurnId, {
        clientTurnId,
        onToken,
        onMeta: options.onMeta,
        onStatus: options.onStatus,
        resolve,
        reject,
        cleanup,
      });

      const sent = this.sendFrame({
        type: 'send',
        clientTurnId,
        message,
        ...(options.conversationId ? { conversationId: options.conversationId } : {}),
        ...(options.editMessageId ? { editMessageId: options.editMessageId } : {}),
        ...(options.regenerateMessageId ? { regenerateMessageId: options.regenerateMessageId } : {}),
        ...(options.referenceArtifactIds?.length ? { referenceArtifactIds: options.referenceArtifactIds } : {}),
      });

      if (!sent) {
        this.pendingTurns.delete(clientTurnId);
        cleanup();
        reject(new ChatWsUnavailableError('Failed to send over WebSocket'));
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const turn of this.pendingTurns.values()) {
      turn.cleanup();
      turn.reject(new ChatWsUnavailableError('Client closed'));
    }
    this.pendingTurns.clear();
    try {
      this.socket?.close();
    } catch {
      // Ignore
    }
    this.socket = null;
  }
}

export const chatWsClient = new ChatWsClient();
