/** What the sensory responder is asked for one chat message: the turn's own options plus what the channel adds (deadline, token stream). */
import { webChannelTimeoutMs, type WebAdapter } from './adapters/web.js';
import type { sensoryResponder } from './sensory_responder.js';
import type { InboundMessage } from './types.js';

type ReplyOptions = Parameters<typeof sensoryResponder.generateReply>[0];

/** Time left after the web channel's own timeout, so the answer can still be delivered. */
const DELIVERY_MARGIN_MS = 4_000;

export function sensoryReplyOptions(input: {
  msg: InboundMessage;
  text: string;
  turnOpts: Partial<ReplyOptions> | undefined;
  signal: AbortSignal | undefined;
  onStatus: ReplyOptions['onStatus'];
  /** The turns before this one; the last is this message itself and is left out. */
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  prefetchPromise: ReplyOptions['prefetchPromise'];
  webAdapter: WebAdapter | undefined;
  clock: () => number;
}): ReplyOptions {
  const { msg, turnOpts, signal, webAdapter, prefetchPromise } = input;
  const arrivedAt = typeof msg.timestamp === 'number' ? msg.timestamp : undefined;
  const web = msg.channel === 'web';
  const tokenSink = web ? webAdapter?.tokenSink(msg.replyTo) : undefined;
  return {
    channel: msg.channel,
    senderName: msg.userName,
    threadId: msg.threadId,
    text: input.text,
    onStatus: input.onStatus,
    ...turnOpts,
    ...(signal && { signal }),
    receivedAt: arrivedAt ?? input.clock(),
    history: input.history.slice(0, -1).map(({ role, content }) => ({ role, content })),
    // The web channel stops waiting after its own timeout, counted from when the message arrived; leave a margin to deliver
    ...(web && { deadlineAt: (arrivedAt ?? Date.now()) + webChannelTimeoutMs() - DELIVERY_MARGIN_MS }),
    // The web chat shows the answer as the model writes it, when the sender asked for that
    ...(tokenSink && { onToken: tokenSink }),
    ...(prefetchPromise && { prefetchPromise }),
  } as ReplyOptions;
}
