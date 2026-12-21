/**
 * A spoken message is a chat message. It goes through the same door as a typed one (the web channel of the gateway), so it has the same
 * history, the same commands, the same rules for what is answered from data and what from a model, and it is saved in the same chat:
 * the conversation shows up in the chat page with what was said and what was answered, whichever way it was said.
 */
import { getSharedWebAdapter, type WebAdapter } from '../channels/adapters/web.js';
import type { ChannelGateway } from '../channels/gateway.js';
import { getChatStore } from '../chat/store.js';
import { openTurn, type SavedTurn, type SessionSync } from '../chat/turn.js';
import type { TurnHooks, TurnOutcome, TurnRunner } from './session.js';

export interface ChatTurnRunnerOptions {
  gateway: Pick<ChannelGateway, 'webAdapter' | 'getAdapter' | 'clearSessionHistory'>;
  userId?: string;
  userName?: string;
  /** The conversation to continue; without one the first turn starts a new conversation and the next ones continue it. */
  conversationId?: string;
}

export class ChatTurnRunner implements TurnRunner {
  /** The conversation this voice session is part of (known after the first turn when it started a new one). */
  conversationId?: string;
  private lastAssistantMessageId?: string;
  private readonly userId: string;
  private readonly userName: string;

  constructor(private readonly options: ChatTurnRunnerOptions) {
    this.userId = options.userId ?? 'web-user';
    this.userName = options.userName ?? this.userId;
    this.conversationId = options.conversationId;
  }

  private get webAdapter(): WebAdapter {
    const adapter = this.options.gateway.webAdapter ?? (this.options.gateway.getAdapter('web') as WebAdapter | undefined) ?? getSharedWebAdapter();
    if (!adapter) throw new Error('The web chat channel is not running on this server');
    return adapter;
  }

  async run(text: string, hooks: TurnHooks): Promise<TurnOutcome> {
    const webAdapter = this.webAdapter;
    // The model's memory of a conversation is set from the store at every turn, as the typed chat does
    const sessions: SessionSync = {
      reset: (id, turns) => {
        this.options.gateway.clearSessionHistory(id);
        webAdapter.seedSession(id, turns);
      },
    };
    const saved: SavedTurn = openTurn(getChatStore(), sessions, { userId: this.userId, conversationId: this.conversationId, text });
    this.conversationId = saved.persisted.conversationId ?? this.conversationId;
    this.lastAssistantMessageId = saved.persisted.assistantMessageId;
    if (saved.persisted.conversationId) hooks.onOpened?.(saved.persisted);
    let written = '';
    try {
      const reply = await webAdapter.dispatch(saved.ask, this.userId, {
        threadId: saved.sessionId,
        sessionId: saved.sessionId,
        userName: this.userName,
        onToken: (delta: string) => {
          written += delta;
          saved.onToken?.(delta);
          hooks.onToken(delta);
        },
        onStatus: hooks.onStatus,
        onReply: saved.onReply,
        signal: hooks.signal,
        voice: true,
        ...(hooks.traceId && { traceId: hooks.traceId }),
      });
      return { text: reply.text, ...(hooks.traceId && { traceId: hooks.traceId }), ...saved.persisted };
    } catch (err) {
      // Stopped on purpose: `interrupted` says what became of the answer. Anything else failed, and the saved chat says so
      if (!hooks.signal.aborted) saved.fail((err as Error)?.message || 'Server error');
      else this.settleStopped(saved.persisted.assistantMessageId, written);
      throw err;
    }
  }

  /**
   * A turn replaced by the next thing the person said (or stopped some other way) never reaches `interrupted`, so its row would stay
   * `pending` until the next restart. Does nothing for a row `interrupted` already settled.
   */
  private settleStopped(id: string | undefined, written: string): void {
    if (!id) return;
    const clean = written.trim();
    getChatStore()?.settle(id, { content: clean ? `${clean} [Interrupted by user]` : '[Interrupted by user]', status: 'interrupted' });
  }

  /** The person spoke over the answer: what had been synthesized into audio is kept, marked with [Interrupted by user]. */
  interrupted(shown: string): void {
    const id = this.lastAssistantMessageId;
    if (!id) return;
    const clean = shown.trim();
    const content = clean ? `${clean} [Interrupted by user]` : '[Interrupted by user]';
    getChatStore()?.settle(id, { content, status: 'interrupted' });
  }
}
