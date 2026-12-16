/**
 * One chat turn against the store: the question is saved before the model is asked (so it is never lost), an empty `pending`
 * answer is saved beside it (so a reloaded page knows one is on its way) and filled in while the model writes, and the answer
 * settles that row whenever it arrives, whether or not the browser that asked is still there.
 *
 * A turn is one of three things: a new question after the branch being shown, an edited question (a sibling of the original, which
 * stays), or a regenerated answer (a sibling of the original answer, to the same question).
 */
import { ChatError, ChatStore, type ChatMessage, type Conversation, DEFAULT_USER } from './store.js';

export { ChatError };

/** The turns of context the model is given; the web adapter's own buffer holds this many. */
const CONTEXT_TURNS = 20;
/** How often the answer so far is written to the store while it streams. */
const PARTIAL_EVERY_MS = 750;

/** The model-side memory of a conversation (the gateway's and the web adapter's buffers). */
export interface SessionSync {
  /** Forgets what the session remembers and gives it these turns instead. */
  reset(sessionId: string, turns: ReadonlyArray<{ role: 'user' | 'assistant'; content: string; timestamp?: number }>): void;
}

export interface BegunTurn {
  conversation: Conversation;
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  /** What the model is asked: the new text, the edited text, or the original question again. */
  ask: string;
  /** Mnemory artifacts to give the model as context for this ask (from the request, or the original question's when regenerating). */
  referenceArtifactIds?: string[];
}

export interface TurnInput {
  userId?: string;
  /** The conversation to continue; one that is not stored yet is created under that id, and none starts a new conversation. */
  conversationId?: string;
  text: string;
  /** Replace this question of the conversation with `text`: the original stays as another version. */
  editMessageId?: string;
  /** Ask this answer's question again: the old answer stays as another version. */
  regenerateMessageId?: string;
  /** Artifacts the person attached as context for this message (ignored for a regenerate, which reuses the original question's). */
  referenceArtifactIds?: string[];
}

function refusal(conversation: Conversation | undefined, input: TurnInput): ChatError | undefined {
  const revising = Boolean(input.editMessageId || input.regenerateMessageId);
  if (input.editMessageId && input.regenerateMessageId) return new ChatError('Edit or regenerate, not both');
  if (conversation && conversation.channel !== 'web') return new ChatError(`This chat is from ${conversation.channel}; answer it there`, 409);
  if (revising && !conversation) return new ChatError('No such conversation', 404);
  if (input.editMessageId && !input.text.trim()) return new ChatError('An edited message cannot be empty');
  return undefined;
}

export function beginTurn(store: ChatStore, sessions: SessionSync | undefined, input: TurnInput): BegunTurn {
  const userId = input.userId ?? DEFAULT_USER;
  const found = ChatStore.validId(input.conversationId) ? store.get(input.conversationId, userId) : undefined;
  const refused = refusal(found, input);
  if (refused) throw refused;
  const conversation = found ?? store.create({ id: input.conversationId, userId });

  let userMessage: ChatMessage;
  let ask = input.text;
  let referenceArtifactIds = input.referenceArtifactIds;
  /** The message whose branch is the context: what the question follows. */
  let contextFrom: string | null;

  if (input.regenerateMessageId) {
    const answer = store.getMessageIn(conversation.id, input.regenerateMessageId);
    const question = answer?.role === 'assistant' && answer.parentId ? store.getMessageIn(conversation.id, answer.parentId) : undefined;
    if (!answer || !question || question.role !== 'user') throw new ChatError('Only an answer to a question can be regenerated', answer ? 400 : 404);
    userMessage = question;
    ask = question.content;
    referenceArtifactIds = question.referenceArtifactIds;
    contextFrom = question.parentId ?? null;
  } else if (input.editMessageId) {
    const original = store.getMessageIn(conversation.id, input.editMessageId);
    if (!original) throw new ChatError('No such message', 404);
    if (original.role !== 'user') throw new ChatError('Only your own messages can be edited');
    contextFrom = original.parentId ?? null;
    userMessage = store.append(conversation.id, { role: 'user', content: input.text, parentId: contextFrom, referenceArtifactIds: input.referenceArtifactIds });
  } else {
    contextFrom = conversation.leafId ?? null;
    userMessage = store.append(conversation.id, { role: 'user', content: input.text, referenceArtifactIds: input.referenceArtifactIds });
  }

  // The model's memory of this chat is always the branch being asked in, not whatever its buffers accumulated (a restart, an edit, a
  // switch of branch, or another tab all change it): the turns before this question, since the question itself is added when it is sent
  sessions?.reset(conversation.id, contextFrom ? store.recentTurns(conversation.id, CONTEXT_TURNS, contextFrom) : []);

  const assistantMessage = store.append(conversation.id, { role: 'assistant', content: '', status: 'pending', parentId: userMessage.id });
  // `/clear` empties what the model remembers of this chat (the gateway clears its buffers); the messages stay readable
  if (!input.regenerateMessageId && /^\/clear\b/i.test(input.text.trim())) store.markCleared(conversation.id);
  return { conversation: store.get(conversation.id) as Conversation, userMessage, assistantMessage, ask, referenceArtifactIds };
}

export type TurnResult = { text: string; markdown?: string; card?: unknown; model?: string } | { error: string };

/** Stores the answer (or the failure) in the pending message. Safe to call twice: the second call changes nothing. */
export function finishTurn(store: ChatStore, assistantMessageId: string, result: TurnResult): ChatMessage | undefined {
  return 'error' in result
    ? store.settle(assistantMessageId, { content: `Error: ${result.error}`, status: 'error' })
    : store.settle(assistantMessageId, { content: result.text, markdown: result.markdown, card: result.card, model: result.model });
}

/** Keeps the answer so far in the store, at most once per `every` ms; the settled answer replaces it. */
export function partialWriter(store: ChatStore, assistantMessageId: string, clock: () => number = Date.now, every: number = PARTIAL_EVERY_MS): (delta: string) => void {
  let text = '';
  let writtenAt = 0;
  return (delta) => {
    text += delta;
    if (clock() - writtenAt >= every) {
      writtenAt = clock();
      store.setPartial(assistantMessageId, text);
    }
  };
}

/** What the chat route needs from a turn that is being saved. */
export interface SavedTurn {
  /** The thread the model's context and the reply are keyed by: the conversation itself. */
  sessionId: string | undefined;
  /** What to ask the model. */
  ask: string;
  /** Mnemory artifacts to give the model as context for this ask. */
  referenceArtifactIds?: string[];
  /** Which conversation and messages the turn is, for the response (empty when nothing is saved). */
  persisted: Partial<{ conversationId: string; title: string; userMessageId: string; assistantMessageId: string }>;
  /** Called once with the final answer, whether the caller waited, was told to poll, or has gone. */
  onReply?: (reply: { text: string; markdown?: string; card?: unknown; model?: string }) => void;
  /** Called with each piece of the answer as it is written. */
  onToken?: (delta: string) => void;
  /** The turn failed before any answer: say so in the stored message instead of leaving it pending. */
  fail: (message: string) => void;
}

/** Saves the question and a pending answer for a message sent to the web chat; without a store (or with a blank message) nothing is saved. */
export function openTurn(store: ChatStore | undefined, sessions: SessionSync | undefined, input: TurnInput): SavedTurn {
  const revising = Boolean(input.editMessageId || input.regenerateMessageId);
  if (!store || (!input.text.trim() && !input.regenerateMessageId)) {
    if (revising) throw new ChatError('Saved chats are off on this server, so there is nothing to edit or regenerate', 409);
    return { sessionId: input.conversationId, ask: input.text, referenceArtifactIds: input.referenceArtifactIds, persisted: {}, fail: () => undefined };
  }
  const { conversation, userMessage, assistantMessage, ask, referenceArtifactIds } = beginTurn(store, sessions, input);
  return {
    sessionId: conversation.id,
    ask,
    referenceArtifactIds,
    persisted: { conversationId: conversation.id, title: conversation.title, userMessageId: userMessage.id, assistantMessageId: assistantMessage.id },
    onReply: (reply) => void finishTurn(store, assistantMessage.id, reply),
    onToken: partialWriter(store, assistantMessage.id),
    fail: (message) => void finishTurn(store, assistantMessage.id, { error: message }),
  };
}
