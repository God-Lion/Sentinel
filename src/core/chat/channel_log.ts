/**
 * Keeps the chats that happen on other channels (Telegram, Slack, the webhook) in the chat store, one conversation per channel thread, so
 * they appear in the sidebar beside the web chats. The web page can read them; answering happens in the channel they came from.
 *
 * It wraps each adapter after the gateway has taken it over, instead of changing the gateway: the person's message is recorded as it
 * arrives, and the assistant's reply once the channel has accepted it. A store that fails never holds up a message.
 */
import type { ChannelAdapter, InboundMessage, OutboundMessage } from '../channels/types.js';
import type { ChatStore } from './store.js';

const WRAPPED = Symbol('chatLogged');

/** The slice of the gateway this needs. */
export interface AdapterSource {
  listAdapters(): Array<{ id: string }>;
  getAdapter(id: any): ChannelAdapter | undefined;
}

const label = (channel: string): string => channel.charAt(0).toUpperCase() + channel.slice(1);

function inboundText(msg: InboundMessage): string | undefined {
  if (msg.text?.trim()) return msg.text;
  if (msg.voiceUrl) return '[voice note]';
  if (msg.attachments?.length) return `[${msg.attachments.length} attachment${msg.attachments.length > 1 ? 's' : ''}]`;
  return undefined;
}

export function logChannelChats(gateway: AdapterSource, store: () => ChatStore | undefined, log: (message: string) => void = console.warn): void {
  const safely = (what: string, fn: (s: ChatStore) => void) => {
    try {
      const s = store();
      if (s) fn(s);
    } catch (err: any) {
      log(`[ChatLog] Could not record ${what}: ${err?.message ?? err}`);
    }
  };

  for (const { id } of gateway.listAdapters()) {
    const adapter = id === 'web' ? undefined : gateway.getAdapter(id);
    if (!adapter || (adapter as any)[WRAPPED]) continue;
    (adapter as any)[WRAPPED] = true;

    const channel = adapter.id;
    const conversationFor = (s: ChatStore, threadId: string, who?: string) => s.ensureExternal({ channel, threadId, title: `${label(channel)} · ${who || threadId}` });

    const onInbound = adapter.onMessage;
    adapter.onMessage = (msg) => {
      const text = inboundText(msg);
      if (text) {
        safely('an incoming message', (s) => {
          const conversation = conversationFor(s, msg.threadId, msg.userName);
          s.append(conversation.id, { role: 'user', content: text, author: msg.userName || msg.userId });
        });
      }
      onInbound(msg);
    };

    const send = adapter.send.bind(adapter);
    adapter.send = async (threadId: string, message: OutboundMessage) => {
      await send(threadId, message);
      // No thread: an alert or broadcast, not a reply in a conversation
      if (threadId && message.text) {
        safely('a reply', (s) => s.append(conversationFor(s, threadId).id, { role: 'assistant', content: message.text }));
      }
    };
  }
}
