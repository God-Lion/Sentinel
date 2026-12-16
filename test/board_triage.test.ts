import { describe, it, expect, beforeEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { triageBacklog, wordsOf } from '../src/core/board/triage.js';
import { FakeLauncher } from './support/fake_launcher.js';
import { serafort } from './support/apps.js';
import { startBoardServer, type BoardServer } from './support/board_server.js';

const DAY = 86_400_000;

describe('board grooming suggestions', () => {
  let board: BoardService;
  let clock: number;
  const start = Date.parse('2026-08-01T10:00:00Z');

  beforeEach(() => {
    clock = start;
    board = new BoardService({ store: new BoardStore(':memory:'), launcher: new FakeLauncher(), now: () => clock, artifactsOf: async () => [], log: () => {} });
  });

  const make = (description: string, extra: Record<string, unknown> = {}) => board.create('godlion', { description, ...extra });
  const later = (days: number) => (clock = start + days * DAY);

  it('suggests an idea nobody has touched for 30 days, with the reason', () => {
    const old = make('Try that random css library for the settings page');
    later(45);
    const fresh = make('Rotate the signing keys every quarter');

    const flags = board.grooming.triage();
    expect(flags.map((f) => f.taskId)).toEqual([old.id]);
    expect(flags[0]).toMatchObject({ kind: 'stale', app: 'godlion' });
    expect(flags[0].reason).toMatch(/45 days/);
    expect(flags.some((f) => f.taskId === fresh.id)).toBe(false);
  });

  it('never suggests work that matters: high impact, high priority, or one with follow-ups', () => {
    const impact = make('Fix multi-tenant data leaks before launch', { highImpact: true });
    const urgent = make('Tidy the login page copy', { priority: 2 });
    const parent = make('Plan the cache layer');
    const plain = make('Evaluate a graph database for recommendations');
    later(60);
    // A follow-up that an agent filed under the parent (the parent is done with it, but it hangs on the parent)
    const tasks = board.tasks().map((t) => ({ ...t }));
    tasks.push({ ...tasks.find((t) => t.id === plain.id)!, id: 'TASK-CHILD', title: 'Write cache tests', description: 'unrelated wording', parentTaskId: parent.id, status: 'done' });

    const ids = new Set(triageBacklog(tasks, [], { now: clock }).map((f) => f.taskId));
    expect(ids.has(impact.id)).toBe(false);
    expect(ids.has(urgent.id)).toBe(false);
    expect(ids.has(parent.id)).toBe(false);
    expect(ids.has(plain.id)).toBe(true);
  });

  it('keeps a stale idea that an active goal is about', () => {
    const task = make('Improve the onboarding email deliverability and bounce handling');
    board.createGoal('godlion', { title: 'Better onboarding email deliverability', objective: 'Cut bounce rate of onboarding email', budgetUsd: 1 });
    later(60);
    expect(board.grooming.triage().map((f) => f.taskId)).not.toContain(task.id);
  });

  it('flags the newer of two ideas that say the same thing, and keeps the older', () => {
    const first = make('Add rate limiting to the public login endpoint');
    later(1);
    const second = make('Add rate limiting to the login endpoint (public)');
    const flags = board.grooming.triage();
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ taskId: second.id, kind: 'duplicate', duplicateOf: first.id });
    expect(flags[0].score).toBeGreaterThanOrEqual(0.7);
  });

  it('does not call two different ideas duplicates', () => {
    make('Add rate limiting to the login endpoint');
    make('Write a changelog generator for releases');
    expect(board.grooming.triage()).toEqual([]);
  });

  it('only looks at the backlog', () => {
    make('Old idea in To Do', { assignee: { kind: 'team' } });
    later(90);
    expect(board.grooming.triage()).toEqual([]);
  });

  it('remembers a turned-down suggestion until the task is edited', () => {
    const task = make('Look into that obscure build tool someday');
    later(40);
    expect(board.grooming.triage()).toHaveLength(1);
    board.grooming.dismiss(task.id);
    expect(board.grooming.triage()).toEqual([]);
    // An edit touches the task, which also restarts its clock
    board.update(task.id, { description: 'Look into the obscure build tool, it halves CI time' });
    expect(board.grooming.triage()).toEqual([]);
    later(80);
    expect(board.grooming.triage().map((f) => f.taskId)).toEqual([task.id]);
  });

  it('archives a backlog task with the reason and restores it', () => {
    const task = make('Old idea');
    const archived = board.grooming.archive(task.id, 'Superseded by the new settings page');
    expect(archived).toMatchObject({ status: 'archived', note: 'Superseded by the new settings page' });
    expect(board.grooming.restore(task.id)).toMatchObject({ status: 'backlog' });
    expect(board.get(task.id).note).toBeUndefined();
  });

  it('archives only from the backlog, and restores only what is archived', () => {
    const todo = make('Ready work', { assignee: { kind: 'team' } });
    expect(() => board.grooming.archive(todo.id)).toThrow(/Backlog/);
    const idea = make('An idea');
    expect(() => board.grooming.restore(idea.id)).toThrow(/archived/);
  });

  it('an archived task is neither run nor suggested again', () => {
    const task = make('Old idea about caching');
    board.grooming.archive(task.id);
    later(90);
    expect(board.grooming.triage()).toEqual([]);
    expect(() => board.run(task.id)).toThrow();
  });

  it('wordsOf drops filler and short words', () => {
    expect([...wordsOf('Add the new API to a CLI for you')]).toEqual(['api', 'cli']);
  });

  it('limits and ranks the suggestions', () => {
    for (let i = 0; i < 3; i++) make(`Distinct idea number ${['alpha', 'bravo', 'charlie'][i]} regarding ${['kafka', 'graphql', 'sharding'][i]}`);
    later(100);
    const tasks = board.tasks();
    const flags = triageBacklog(tasks, [], { now: clock, limit: 2 });
    expect(flags).toHaveLength(2);
    expect(flags[0].score).toBeGreaterThanOrEqual(flags[1].score);
  });
});

describe('/api/board grooming routes', () => {
  let backend: BoardServer;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${backend.origin}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  it('suggests, archives, restores and remembers a "keep it"', async () => {
    backend = await startBoardServer(serafort.createInitiativeService({ runAgent: async () => '' }));
    try {
      const made = await call('POST', '/api/board/tasks', { description: 'Evaluate that obscure build tool' });
      const id = made.body.id ?? made.body.task?.id;
      expect(id).toBeTruthy();
      // Age it by editing the row directly: the clock of the server is real
      const age = () => (backend.store as any).db.prepare('UPDATE board_tasks SET updated_at = ?, created_at = ?').run(Date.now() - 45 * DAY, Date.now() - 45 * DAY);
      age();

      const flagged = await call('GET', '/api/board/triage');
      expect(flagged.body.flags.map((f: any) => f.taskId)).toEqual([id]);

      expect((await call('POST', `/api/board/tasks/${id}/archive`, { reason: 'Not now' })).body.task).toMatchObject({ status: 'archived', note: 'Not now' });
      expect((await call('GET', '/api/board/triage')).body.flags).toEqual([]);
      expect((await call('POST', `/api/board/tasks/${id}/archive`, {})).status).toBe(409);

      expect((await call('POST', `/api/board/tasks/${id}/restore`, {})).body.task.status).toBe('backlog');
      // Restoring touches the task, so it is not flagged again at once: its clock starts over
      expect((await call('GET', '/api/board/triage')).body.flags).toEqual([]);
      age();
      expect((await call('GET', '/api/board/triage')).body.flags).toHaveLength(1);
      expect((await call('POST', `/api/board/tasks/${id}/dismiss-triage`, {})).status).toBe(200);
      expect((await call('GET', '/api/board/triage')).body.flags).toEqual([]);
    } finally {
      await backend.close();
    }
  });
});
