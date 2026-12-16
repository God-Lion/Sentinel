import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { serafort } from './support/apps.js';
import { startBoardServer, type BoardServer } from './support/board_server.js';

/**
 * Seraph (the personal assistant profile) sees the whole system on its Board tab; a specialist profile sees its own tasks.
 */

let backend: BoardServer;
const headers = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };

const post = (app: string, title: string) =>
  fetch(`${backend.apiBase}/board/tasks?app=${app}`, { method: 'POST', headers, body: JSON.stringify({ title, description: `${title} details`, assignee: { kind: 'team' }, status: 'todo' }) });
const list = async (query: string) => (await (await fetch(`${backend.apiBase}/board/tasks${query}`, { headers })).json()) as any;

beforeAll(async () => {
  backend = await startBoardServer(serafort.createInitiativeService({ runAgent: async () => 'ok' }));
  for (const [app, title] of [['godlion', 'Fix login'], ['godlion', 'Add tests'], ['serafort', 'Board review'], ['assistant', 'Plan my week']] as const) {
    expect((await post(app, title)).status).toBe(201);
  }
});

afterAll(async () => {
  await backend.close();
});

describe('GET /api/board/tasks', () => {
  it('gives the personal assistant every profile\'s tasks, each carrying its own profile', async () => {
    const board = await list('?app=assistant');
    expect(board.scope).toBe('all');
    expect(board.tasks.map((t: any) => `${t.app}:${t.title}`).sort()).toEqual(['assistant:Plan my week', 'godlion:Add tests', 'godlion:Fix login', 'serafort:Board review']);
    expect(board.elsewhere).toBeUndefined();
  });

  it('keeps a specialist profile on its own tasks, and says where the rest are', async () => {
    const board = await list('?app=godlion');
    expect(board.scope).toBeUndefined();
    expect(board.tasks.map((t: any) => t.title).sort()).toEqual(['Add tests', 'Fix login']);
    expect(board.elsewhere).toEqual({ serafort: 1, assistant: 1 });
  });

  it('lets the personal assistant ask for only its own tasks', async () => {
    const board = await list('?app=assistant&scope=profile');
    expect(board.scope).toBeUndefined();
    expect(board.tasks.map((t: any) => t.title)).toEqual(['Plan my week']);
  });

  it('acts on a task through its own profile, whichever board it is viewed from', async () => {
    const all = await list('?app=assistant');
    const fix = all.tasks.find((t: any) => t.title === 'Fix login');
    const res = await fetch(`${backend.apiBase}/board/tasks/${fix.id}`, { method: 'PATCH', headers: { ...headers, 'x-pipeline-app': 'assistant' }, body: JSON.stringify({ title: 'Fix login page' }) });
    expect(res.status).toBe(200);
    expect(((await list('?app=godlion')).tasks as any[]).some((t) => t.title === 'Fix login page')).toBe(true);
  });
});
