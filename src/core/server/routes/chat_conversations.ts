import { type ServerRoute, type ServerRouteContext } from './registry.js';
import { sendJson } from '../index.js';
import { ChatError, ChatStore, DEFAULT_USER, getChatStore } from '../../chat/store.js';
import { conversationToJson, conversationToMarkdown, exportFileName, isExportFormat } from '../../chat/export.js';

/**
 * The web chat's saved conversations (see `core/chat/store.ts`). The sidebar of the chat screen is built from these.
 *
 *   GET    /api/chat/conversations?q=&archived=1&limit=&offset=    the list: pinned first, then newest; `q` searches titles and messages
 *   POST   /api/chat/conversations  { title?, id? }                 an empty conversation (sending a message creates one too)
 *   DELETE /api/chat/conversations?confirm=all                      every conversation of the user
 *   GET    /api/chat/conversations/:id?limit=&before=               the conversation and its latest messages; `before` is a message `seq` (older page)
 *   PATCH  /api/chat/conversations/:id  { title?, pinned?, archived?, activeMessageId? }   (`activeMessageId`: show the branch holding that message)
 *   GET    /api/chat/conversations/:id/export?format=markdown|json&all=1   the chat as a download (`all`: every branch, JSON only)
 *   DELETE /api/chat/conversations/:id
 *
 * `?user=` names whose chats (default `web-user`, what `POST /api/chat` uses too).
 */
const userOf = (ctx: ServerRouteContext): string => ctx.url.searchParams.get('user')?.trim() || DEFAULT_USER;

const intParam = (ctx: ServerRouteContext, name: string): number | undefined => {
  const raw = ctx.url.searchParams.get(name);
  const n = raw === null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) ? n : undefined;
};

/** Runs `fn` with the store, or answers that chat history is off. */
function withStore(handler: (ctx: ServerRouteContext, store: ChatStore, send: ServerRouteContext['sendJson']) => void | Promise<void>): ServerRoute['handler'] {
  return async (ctx) => {
    const send = ctx.sendJson ?? sendJson;
    const store = getChatStore();
    if (!store) {
      send(ctx.res, 404, { error: 'Saving chats on the server is turned off on this server (PIPELINE_CHAT_DB=off)', disabled: true });
      return true;
    }
    try {
      await handler(ctx, store, send);
    } catch (err: any) {
      send(ctx.res, err instanceof ChatError ? err.status : 500, { error: err?.message || 'Server error' });
    }
    return true;
  };
}

const readBody = async (ctx: ServerRouteContext): Promise<Record<string, unknown>> => {
  const body = await ctx.readJson(ctx.req);
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
};

export const routes: ServerRoute[] = [
  {
    name: 'chat_conversations_list',
    method: 'GET',
    path: '/api/chat/conversations',
    handler: withStore((ctx, store, send) => {
      const archived = /^(1|true|yes)$/i.test(ctx.url.searchParams.get('archived') ?? '');
      const conversations = store.list({
        userId: userOf(ctx),
        q: ctx.url.searchParams.get('q') ?? undefined,
        archived,
        limit: intParam(ctx, 'limit'),
        offset: intParam(ctx, 'offset'),
      });
      send(ctx.res, 200, { conversations });
    }),
  },
  {
    name: 'chat_conversations_create',
    method: 'POST',
    path: '/api/chat/conversations',
    handler: withStore(async (ctx, store, send) => {
      const body = await readBody(ctx);
      const conversation = store.create({
        userId: userOf(ctx),
        id: typeof body.id === 'string' ? body.id : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
      });
      send(ctx.res, 201, { conversation });
    }),
  },
  {
    name: 'chat_conversations_delete_all',
    method: 'DELETE',
    path: '/api/chat/conversations',
    handler: withStore((ctx, store, send) => {
      if (ctx.url.searchParams.get('confirm') !== 'all') {
        send(ctx.res, 400, { error: 'Deleting every conversation needs ?confirm=all' });
        return;
      }
      send(ctx.res, 200, { deleted: store.deleteAll(userOf(ctx)) });
    }),
  },
  {
    name: 'chat_conversation_get',
    method: 'GET',
    path: '/api/chat/conversations/:id',
    handler: withStore((ctx, store, send) => {
      const conversation = store.get(ctx.params.id, userOf(ctx));
      if (!conversation) {
        send(ctx.res, 404, { error: 'No such conversation' });
        return;
      }
      const page = store.messages(conversation.id, { limit: intParam(ctx, 'limit'), beforeSeq: intParam(ctx, 'before') });
      send(ctx.res, 200, { conversation, messages: page.messages, hasMore: page.hasMore });
    }),
  },
  {
    name: 'chat_conversation_export',
    method: 'GET',
    path: '/api/chat/conversations/:id/export',
    handler: withStore((ctx, store, send) => {
      const conversation = store.get(ctx.params.id, userOf(ctx));
      if (!conversation) return void send(ctx.res, 404, { error: 'No such conversation' });
      const format = ctx.url.searchParams.get('format') ?? 'markdown';
      if (!isExportFormat(format)) return void send(ctx.res, 400, { error: 'format must be markdown or json' });
      const all = /^(1|true|yes)$/i.test(ctx.url.searchParams.get('all') ?? '');
      const messages = all && format === 'json' ? store.allMessages(conversation.id) : store.messages(conversation.id, { limit: 1000 }).messages;
      const body = format === 'json' ? conversationToJson(conversation, messages, all) : conversationToMarkdown(conversation, messages);
      ctx.res.writeHead(200, {
        'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="${exportFileName(conversation.title, format)}"`,
        'cache-control': 'no-store',
      });
      ctx.res.end(body);
    }),
  },
  {
    name: 'chat_conversation_update',
    method: 'PATCH',
    path: '/api/chat/conversations/:id',
    handler: withStore(async (ctx, store, send) => {
      const body = await readBody(ctx);
      const patch: { title?: string; pinned?: boolean; archived?: boolean; activeMessageId?: string } = {};
      if (body.activeMessageId !== undefined) {
        if (typeof body.activeMessageId !== 'string') return void send(ctx.res, 400, { error: 'activeMessageId must be a message id' });
        patch.activeMessageId = body.activeMessageId;
      }
      if (body.title !== undefined) {
        if (typeof body.title !== 'string') return void send(ctx.res, 400, { error: 'title must be text' });
        patch.title = body.title;
      }
      for (const key of ['pinned', 'archived'] as const) {
        if (body[key] === undefined) continue;
        if (typeof body[key] !== 'boolean') return void send(ctx.res, 400, { error: `${key} must be true or false` });
        patch[key] = body[key] as boolean;
      }
      const conversation = store.update(ctx.params.id, patch, userOf(ctx));
      if (!conversation) return void send(ctx.res, 404, { error: 'No such conversation' });
      send(ctx.res, 200, { conversation });
    }),
  },
  {
    name: 'chat_conversation_delete',
    method: 'DELETE',
    path: '/api/chat/conversations/:id',
    handler: withStore((ctx, store, send) => {
      if (!store.delete(ctx.params.id, userOf(ctx))) return void send(ctx.res, 404, { error: 'No such conversation' });
      send(ctx.res, 200, { deleted: true });
    }),
  },
];
