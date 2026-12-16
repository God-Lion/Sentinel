import { type ServerRoute } from './registry.js';
import { sendJson } from '../index.js';
import { getSharedWebAdapter } from '../../channels/adapters/web.js';

/**
 * GET /api/chat/replies?messageId=...: the answer to a chat request that came back `202 detached`.
 * `pending` while the turn runs, `ready` with the reply once it has answered, `unknown` when there is no such request or it expired.
 */
export const route: ServerRoute = {
  name: 'web_chat_replies',
  method: 'GET',
  path: '/api/chat/replies',
  handler: (ctx) => {
    const send = ctx.sendJson ?? sendJson;
    const messageId = ctx.url.searchParams.get('messageId')?.trim();
    if (!messageId) {
      send(ctx.res, 400, { error: 'messageId is required' });
      return true;
    }
    const state = getSharedWebAdapter()?.detachedReply(messageId) ?? { status: 'unknown' as const };
    if (state.status === 'ready') {
      send(ctx.res, 200, { status: 'ready', reply: state.reply.text, markdown: state.reply.markdown, card: state.reply.card });
    } else {
      send(ctx.res, state.status === 'pending' ? 202 : 404, { status: state.status });
    }
    return true;
  },
};
