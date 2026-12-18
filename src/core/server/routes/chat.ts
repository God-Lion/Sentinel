import { type ServerRoute, type ServerRouteContext } from './registry.js';
import { readJson, sendJson } from '../index.js';
import { ChannelGateway } from '../../channels/gateway.js';
import { WebAdapter, getSharedWebAdapter } from '../../channels/adapters/web.js';
import { sensoryResponder } from '../../channels/sensory_responder.js';
import { sanitizeLogValue } from '../../telemetry/log_sanitizer.js';
import { getChatStore } from '../../chat/store.js';
import { ChatError, openTurn, type SavedTurn, type SessionSync } from '../../chat/turn.js';
import { cleanReferenceIds, resolveReferences, withReferences } from '../artifact_references.js';
import { mnemoryClient } from '../../memory/mnemory/client.js';
import { getLastModelAttribution } from '../../channels/model_attribution.js';

function attributionFields(sessionId: string | undefined, outbound: unknown): {
  model: string;
  provider: 'primary' | 'secondary' | 'reflex';
  lane?: 'decision' | 'agent' | 'background';
  latencyMs?: number;
} {
  const attr = getLastModelAttribution(sessionId);
  const recent = attr && Date.now() - attr.at < 15_000 ? attr : undefined;
  return {
    model: String((outbound as any)?.model ?? recent?.model ?? 'channel-gateway'),
    provider: recent ? recent.provider : 'reflex',
    ...(recent ? { lane: recent.lane, latencyMs: Math.round(recent.latencyMs) } : {}),
  };
}

function gatewayOf(ctx: ServerRouteContext): ChannelGateway | undefined {
  const channels = ctx.services?.channels;
  return channels instanceof ChannelGateway ? channels : (channels as any)?.gateway instanceof ChannelGateway ? (channels as any).gateway : undefined;
}

/** The web adapter the chat goes through: the gateway's, else the one registered process-wide. */
function webAdapterOf(gateway: ChannelGateway | undefined): WebAdapter | undefined {
  return gateway?.webAdapter ?? (gateway?.getAdapter('web') as WebAdapter | undefined) ?? getSharedWebAdapter();
}

/**
 * The answer as `token` events while the model writes it, a `meta` frame first (which conversation this is), then one `done`. A turn that
 * takes more than a moment also sends `status` events ({ stage, text }) naming what it is doing, until its first word.
 */
async function streamTurn(res: ServerRouteContext['res'], webAdapter: WebAdapter, turn: { senderId: string; userName: string } & SavedTurn): Promise<void> {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let open = true;
  res.on('close', () => {
    open = false;
  });
  const send = (event: string, data: unknown) => {
    if (open) res.write(`event: ${event}\ndata: ${JSON.stringify(sanitizeLogValue(data))}\n\n`);
  };
  // Comment frames keep an idle proxy from closing the connection while the model is still reading its prompt
  const heartbeat = setInterval(() => open && res.write(': ping\n\n'), 10_000);
  heartbeat.unref();
  try {
    if (turn.persisted.conversationId) send('meta', turn.persisted);
    const outbound = await webAdapter.dispatch(turn.ask, turn.senderId, {
      threadId: turn.sessionId,
      sessionId: turn.sessionId,
      userName: turn.userName,
      onToken: (delta: string) => {
        send('token', { delta });
        turn.onToken?.(delta);
      },
      // Which stage the turn has reached, while no word has been written yet
      onStatus: (status: unknown) => send('status', status),
      onReply: turn.onReply,
    });
    send('done', {
      reply: outbound.text,
      markdown: outbound.markdown,
      card: outbound.card,
      ...attributionFields(turn.sessionId, outbound),
      fallback: (outbound as any).fallback ?? false,
      ...turn.persisted,
    });
  } catch (err: any) {
    turn.fail(err?.message || 'Server error');
    send('error', { error: err?.message || 'Server error' });
  } finally {
    clearInterval(heartbeat);
    if (open) res.end();
  }
}

export const route: ServerRoute = {
  name: 'web_chat',
  method: 'POST',
  path: '/api/chat',
  handler: async (ctx) => {
    const readJsonFn = ctx.readJson ?? readJson;
    const sendJsonFn = ctx.sendJson ?? sendJson;

    try {
      const body = await readJsonFn(ctx.req);
      const text = typeof body.message === 'string' ? body.message : typeof body.text === 'string' ? body.text : '';
      const senderId = typeof body.user === 'string' ? body.user : typeof body.userId === 'string' ? body.userId : 'web-user';
      const userName = typeof body.userName === 'string' ? body.userName : senderId;
      const requestedSession = typeof body.conversationId === 'string' ? body.conversationId : typeof body.sessionId === 'string' ? body.sessionId : undefined;

      const gateway = gatewayOf(ctx);
      const webAdapter = webAdapterOf(gateway);
      // The model's memory of a conversation is set from the store at every turn (the gateway's buffers and the adapter's)
      const sessions: SessionSync | undefined = webAdapter && {
        reset: (id, turns) => {
          (gateway ?? webAdapter).clearSessionHistory(id);
          webAdapter.seedSession(id, turns);
        },
      };

      // With a chat store the question is saved before anyone is asked, and the answer is saved when it arrives (`onReply`), even
      // if this request is long gone by then. The conversation is the thread the model's context is keyed by.
      const saved = openTurn(webAdapter ? getChatStore() : undefined, sessions, {
        userId: senderId,
        conversationId: requestedSession,
        text,
        editMessageId: typeof body.editMessageId === 'string' ? body.editMessageId : undefined,
        regenerateMessageId: typeof body.regenerateMessageId === 'string' ? body.regenerateMessageId : undefined,
        referenceArtifactIds: cleanReferenceIds(body.referenceArtifactIds),
      });
      const { sessionId, persisted, onReply, fail } = saved;

      // Artifacts attached as context (from this request, or the original question's when regenerating) go in front of the
      // prompt; what is stored and shown in the chat stays the plain text the person typed.
      const references = await resolveReferences(cleanReferenceIds(saved.referenceArtifactIds), (id) => mnemoryClient.getArtifact(id));
      const ask = withReferences(references.block, saved.ask);

      // `stream: true` (or Accept: text/event-stream): the answer arrives as `token` events while the model writes it, then one `done`
      const wantsStream = body.stream === true || String(ctx.req.headers?.accept ?? '').includes('text/event-stream');
      if (webAdapter && wantsStream) {
        await streamTurn(ctx.res, webAdapter, { senderId, userName, ...saved, ask });
        return true;
      }

      if (webAdapter) {
        let outbound;
        try {
          outbound = await webAdapter.dispatch(ask, senderId, {
            threadId: sessionId,
            sessionId,
            userName,
            onReply,
          });
        } catch (err: any) {
          fail(err?.message || 'Server error');
          throw err;
        }

        // A slow turn is detached: answer now with a notice, and the reply is read later from GET /api/chat/replies
        if (outbound.detached) {
          sendJsonFn(ctx.res, 202, {
            detached: true,
            notice: outbound.text,
            messageId: outbound.messageId,
            threadId: outbound.threadId,
            ...persisted,
            pollUrl: `/api/chat/replies?messageId=${encodeURIComponent(outbound.messageId ?? '')}`,
          });
          return true;
        }

        sendJsonFn(ctx.res, 200, {
          reply: outbound.text,
          markdown: outbound.markdown,
          card: outbound.card,
          ...attributionFields(sessionId, outbound),
          fallback: (outbound as any).fallback ?? false,
          ...persisted,
        });
        return true;
      }

      // Fallback if Channel Gateway is disabled or unavailable
      console.warn('[WebChat] WebAdapter not available on server context, using sensory responder fallback');
      const directReply = await sensoryResponder.generateReply({
        channel: 'web',
        senderName: senderId,
        text,
      });

      sendJsonFn(ctx.res, 200, {
        reply: directReply,
        model: 'sensory-direct',
        fallback: true,
      });
      return true;
    } catch (err: any) {
      // A refused edit or regenerate is the caller's mistake, not a failure of the server
      if (err instanceof ChatError) return void sendJsonFn(ctx.res, err.status, { error: err.message });
      console.error('[WebChat] Error:', err);
      sendJsonFn(ctx.res, 500, { error: err?.message || 'Server error' });
      return true;
    }
  },
};
