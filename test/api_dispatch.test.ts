import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/core/server/index.js';
import { API_HANDLERS, NEXT, type ApiHandler } from '../src/core/server/api/index.js';
import { registerServerRoute, clearCustomRoutes } from '../src/core/server/routes/index.js';
import { BoardStore } from '../src/core/board/store.js';
import { createInitiativeService } from './support/apps.js';

/** How a request finds its handler: the built-in sections in order, then pluggable routes, then 404. */
describe('API dispatch', () => {
  let server: ReturnType<typeof createServer>;
  let base: string;
  let store: BoardStore;

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };

  beforeEach(async () => {
    clearCustomRoutes();
    store = new BoardStore(':memory:');
    server = createServer(createInitiativeService(), { board: { store, autoStart: false } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    clearCustomRoutes();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  });

  it('answers a request the built-in sections know', async () => {
    const apps = await call('GET', '/api/apps');
    expect(apps.status).toBe(200);
    expect(Array.isArray(apps.body.apps)).toBe(true);

    const board = await call('GET', '/api/board/tasks');
    expect(board.status).toBe(200);
    expect(board.body).toMatchObject({ tasks: [] });
  });

  it('is told 404 by every section for a path none of them knows, even under a prefix one of them owns', async () => {
    expect((await call('GET', '/api/nothing-here')).status).toBe(404);
    // `/api/board/` belongs to the board section, which answers NEXT for what it does not know
    const unknownBoard = await call('GET', '/api/board/nothing-here');
    expect(unknownBoard.status).toBe(404);
    expect(unknownBoard.body).toEqual({ error: 'Not found' });
  });

  it('refuses a method a section owns the path of, rather than passing it on', async () => {
    expect((await call('PUT', '/api/board/tasks/NOPE-1/run')).status).toBe(405);
  });

  it('does not let a pluggable route take over a built-in one', async () => {
    registerServerRoute({
      name: 'hijack_apps',
      method: 'GET',
      path: '/api/apps',
      handler: (ctx) => ctx.sendJson(ctx.res, 200, { hijacked: true }),
    });
    const apps = await call('GET', '/api/apps');
    expect(apps.body).not.toHaveProperty('hijacked');
    expect(apps.body).toHaveProperty('apps');
  });

  it('serves a pluggable route on a path no built-in section knows', async () => {
    registerServerRoute({
      name: 'extra',
      method: 'GET',
      path: '/api/v2/extra',
      handler: (ctx) => ctx.sendJson(ctx.res, 200, { extra: true }),
    });
    expect(await call('GET', '/api/v2/extra')).toEqual({ status: 200, body: { extra: true } });
  });

  it('turns an error thrown in a section into its status', async () => {
    const missing = await call('GET', '/api/board/tasks/NOPE-1');
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBeTruthy();
  });
});

describe('the built-in sections', () => {
  it('are functions that answer NEXT for a request that is not theirs', async () => {
    expect(API_HANDLERS.length).toBeGreaterThan(5);
    const rq: any = { req: { method: 'GET', headers: {} }, res: {}, url: new URL('http://localhost/not/an/api/path'), route: 'GET /not/an/api/path' };
    const deps: any = { needBoard: () => { throw new Error('a section that does not own the path must not ask for its service'); } };
    for (const handle of API_HANDLERS as readonly ApiHandler[]) {
      expect(await handle(rq, deps)).toBe(NEXT);
    }
  });
});
