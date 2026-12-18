import { ApiError, apiHeaders, apiJson, apiUrl } from './apiClient.js';
import { chatWsClient, ChatWsUnavailableError, type ChatTransportState } from './chatWsClient.js';
import type { ChatMessage, Conversation } from '../../core/chat/store.js';

export type { ChatMessage, ChatTransportState, Conversation };
export { chatWsClient };

/** Which saved conversation a turn belongs to (the server sends it first, so a new chat is known before its answer is). */
export interface ChatMeta {
  conversationId: string;
  title: string;
  userMessageId: string;
  assistantMessageId: string;
}

export interface ChatReply extends Partial<ChatMeta> {
  reply: string;
  markdown?: string;
  model?: string;
  provider?: 'primary' | 'secondary' | 'reflex';
  lane?: 'decision' | 'agent' | 'background';
  latencyMs?: number;
}

export interface SendOptions {
  /** Continue this conversation; without it the server starts a new one. */
  conversationId?: string;
  /** Replace this question with the message sent; the original stays as another version. */
  editMessageId?: string;
  /** Ask this answer's question again; the old answer stays as another version. */
  regenerateMessageId?: string;
  /** Mnemory artifacts to attach as context for this message: the model reads them, the visible text stays what was typed. */
  referenceArtifactIds?: string[];
  onMeta?: (meta: ChatMeta) => void;
  /** The stage the turn has reached while no word has been written yet ("Checking the system..."). */
  onStatus?: (status: { stage: string; text: string }) => void;
  signal?: AbortSignal;
}

/** One server-sent event: `event:` name and its parsed `data:` JSON. Comment frames (`: ping`) are skipped. */
export function parseSseFrame(frame: string): { event: string; data: any } | undefined {
  let event = 'message';
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (data.length === 0) return undefined;
  try {
    return { event, data: JSON.parse(data.join('\n')) };
  } catch {
    return undefined;
  }
}

/**
 * Sends a chat message over `/api/chat/ws` when live, falling back automatically to `POST /api/chat` (SSE/JSON)
 * if WebSockets are unavailable or blocked. Calls `onToken` with each piece of the answer as the assistant writes it,
 * and resolves with the authoritative final reply.
 */
export async function sendChat(message: string, onToken: (delta: string) => void, options: SendOptions = {}): Promise<ChatReply> {
  if (typeof WebSocket !== 'undefined' && typeof window !== 'undefined') {
    try {
      return await chatWsClient.sendTurn(message, onToken, options);
    } catch (err) {
      if (!(err instanceof ChatWsUnavailableError)) throw err;
      // Fall through to HTTP SSE/JSON transport when WS is unavailable
    }
  }
  return sendChatHttp(message, onToken, options);
}

async function sendChatHttp(message: string, onToken: (delta: string) => void, options: SendOptions = {}): Promise<ChatReply> {
  const { signal } = options;
  let res: Response;
  try {
    res = await fetch(apiUrl('/chat'), {
      method: 'POST',
      headers: { ...apiHeaders('/chat'), accept: 'text/event-stream' },
      body: JSON.stringify({
        message,
        stream: true,
        ...(options.conversationId && { conversationId: options.conversationId }),
        ...(options.editMessageId && { editMessageId: options.editMessageId }),
        ...(options.regenerateMessageId && { regenerateMessageId: options.regenerateMessageId }),
        ...(options.referenceArtifactIds?.length && { referenceArtifactIds: options.referenceArtifactIds }),
      }),
      signal,
    });
  } catch {
    throw new ApiError('Backend not reachable. Start it with "pnpm run server" (or "pnpm start").', 0);
  }
  if (!res.ok) {
    let text = `Backend responded ${res.status}`;
    try {
      text = (await res.json()).error ?? text;
    } catch {
      // keep the status-based message
    }
    throw new ApiError(text, res.status);
  }
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream') || !res.body) {
    const body = (await res.json()) as ChatReply;
    if (body.conversationId) options.onMeta?.(body as ChatMeta);
    return body;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let done: ChatReply | undefined;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    pending += decoder.decode(chunk.value, { stream: true });
    const frames = pending.split('\n\n');
    pending = frames.pop() ?? '';
    for (const frame of frames) {
      const parsed = parseSseFrame(frame);
      if (!parsed) continue;
      if (parsed.event === 'meta') options.onMeta?.(parsed.data as ChatMeta);
      else if (parsed.event === 'status' && typeof parsed.data.text === 'string') options.onStatus?.(parsed.data);
      else if (parsed.event === 'token' && typeof parsed.data.delta === 'string') onToken(parsed.data.delta);
      else if (parsed.event === 'done') done = parsed.data as ChatReply;
      else if (parsed.event === 'error') throw new ApiError(String(parsed.data.error ?? 'Chat failed'), 500);
    }
  }
  if (!done) throw new ApiError('The assistant stopped answering before it finished.', 0);
  return done;
}

// ---- saved conversations ----

export interface ConversationPage {
  conversation: Conversation;
  messages: ChatMessage[];
  /** Whether older messages than the first one exist. */
  hasMore: boolean;
}

/** The sidebar list. Null when this server does not save chats (`PIPELINE_CHAT_DB=off`), so the page falls back to a single in-memory chat. */
export async function listConversations(options: { q?: string; archived?: boolean } = {}): Promise<Conversation[] | null> {
  try {
    const params = new URLSearchParams();
    if (options.q?.trim()) params.set('q', options.q.trim());
    if (options.archived) params.set('archived', '1');
    const query = params.size > 0 ? `?${params}` : '';
    return (await apiJson<{ conversations: Conversation[] }>(`/chat/conversations${query}`, undefined, 'GET')).conversations;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export const getConversation = (id: string, beforeSeq?: number): Promise<ConversationPage> =>
  apiJson<ConversationPage>(`/chat/conversations/${encodeURIComponent(id)}${beforeSeq ? `?before=${beforeSeq}` : ''}`, undefined, 'GET');

export const updateConversation = (id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; activeMessageId?: string }): Promise<{ conversation: Conversation }> =>
  apiJson(`/chat/conversations/${encodeURIComponent(id)}`, patch, 'PATCH');

export const deleteConversation = (id: string): Promise<{ deleted: boolean }> => apiJson(`/chat/conversations/${encodeURIComponent(id)}`, undefined, 'DELETE');

/** Shows the version of a message (an edited question, a regenerated answer) that has this id. */
export const showVersion = (conversationId: string, messageId: string): Promise<{ conversation: Conversation }> => updateConversation(conversationId, { activeMessageId: messageId });

/** Downloads a conversation as a file. The request carries the usual headers, so it cannot be a plain link. */
export async function downloadConversation(id: string, format: 'markdown' | 'json'): Promise<void> {
  const path = `/chat/conversations/${encodeURIComponent(id)}/export?format=${format}${format === 'json' ? '&all=1' : ''}`;
  let res: Response;
  try {
    res = await fetch(apiUrl(path), { headers: apiHeaders(path) });
  } catch {
    throw new ApiError('Backend not reachable.', 0);
  }
  if (!res.ok) throw new ApiError(`Could not export (${res.status})`, res.status);
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `chat.${format === 'json' ? 'json' : 'md'}`;
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
