/**
 * Seraph's live awareness over HTTP.
 *
 *   GET  /api/presence          notices (newest last), how many are unread, and the scored events behind them
 *   GET  /api/presence/stream   Server-Sent Events: `notice` for each notice as it goes out (unread ones after `?after=<id>` first)
 *   POST /api/presence/read     { ids?: number[] } marks those notices read (all of them without ids)
 *
 * The stream is read with fetch (the UI sends its client header), not EventSource, which cannot send headers.
 */
import { getPresence } from '../../presence/runtime.js';
import type { ServerRoute } from './registry.js';

const HEARTBEAT_MS = 15_000;

const disabled = { enabled: false, notices: [], unread: 0, events: [] };

export const routes: ServerRoute[] = [
  {
    name: 'presence-state',
    method: 'GET',
    path: '/api/presence',
    description: 'Notices Seraph raised unprompted, and the events it scored',
    handler: (ctx) => {
      const presence = getPresence();
      if (!presence) {
        ctx.sendJson(ctx.res, 200, disabled);
        return true;
      }
      const limit = Math.min(Math.max(Number(ctx.url.searchParams.get('limit')) || 50, 1), 200);
      ctx.sendJson(ctx.res, 200, {
        enabled: true,
        notices: presence.notifier.list({ limit }),
        unread: presence.notifier.unread,
        holding: presence.notifier.holding,
        events: presence.situation.recent(limit).map((s) => ({ seq: s.event.seq, at: s.event.at, kind: s.event.kind, salience: s.salience, line: s.line })),
      });
      return true;
    },
  },
  {
    name: 'presence-stream',
    method: 'GET',
    path: '/api/presence/stream',
    description: 'Live stream of the notices Seraph raises unprompted',
    handler: (ctx) => {
      const presence = getPresence();
      if (!presence) {
        ctx.sendJson(ctx.res, 404, { error: 'The presence layer is off (PIPELINE_PRESENCE=0)' });
        return true;
      }
      const { res } = ctx;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders?.();
      const write = (event: string, data: unknown, id?: number) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const raw = Number(ctx.url.searchParams.get('after') ?? ctx.req.headers['last-event-id']);
      const after = Number.isInteger(raw) && raw >= 0 ? raw : undefined;
      for (const notice of presence.notifier.list({ afterId: after, unreadOnly: true })) write('notice', notice, notice.id);
      write('ready', { unread: presence.notifier.unread });

      const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return cleanup();
        res.write(': heartbeat\n\n');
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      const unsubscribe = presence.notifier.onNotice((notice) => write('notice', notice, notice.id));
      function cleanup() {
        clearInterval(heartbeat);
        unsubscribe();
      }
      res.on('close', cleanup);
      return true;
    },
  },
  {
    name: 'presence-read',
    method: 'POST',
    path: '/api/presence/read',
    description: 'Marks notices read',
    handler: async (ctx) => {
      const presence = getPresence();
      if (!presence) {
        ctx.sendJson(ctx.res, 200, { changed: 0, unread: 0 });
        return true;
      }
      const body = (await ctx.readJson(ctx.req)) ?? {};
      const ids = Array.isArray(body.ids) ? body.ids.filter((n: unknown): n is number => Number.isInteger(n)) : undefined;
      const changed = presence.notifier.markRead(ids);
      ctx.sendJson(ctx.res, 200, { changed, unread: presence.notifier.unread });
      return true;
    },
  },
];
