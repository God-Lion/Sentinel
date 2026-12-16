import { describe, it, expect, afterEach } from 'vitest';
import { formatTaskList } from '../src/core/channels/task_list.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { useBoardService } from '../src/core/board/service.js';

const task = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, title: `Title of ${id}`, status, app: 'serafort', ...extra });

describe('formatTaskList', () => {
  it('says the board is empty only when it has no tasks at all', () => {
    expect(formatTaskList([])).toBe('The board is empty: no tasks yet.');
  });

  it('still shows the finished task when nothing is running or queued (it used to say "idle")', () => {
    const out = formatTaskList([task('TASK-1', 'done', { updatedAt: '2026-10-06T18:00:00Z' })]);
    expect(out).toContain('1 done');
    expect(out).toContain('Nothing is running or queued right now.');
    expect(out).toContain('`TASK-1`');
    expect(out).toContain('Title of TASK-1');
    expect(out).toContain('(serafort)');
    expect(out).not.toMatch(/idle|No pending/i);
  });

  it('lists running before the approval gate before the queue, with the counts', () => {
    const out = formatTaskList([task('Q', 'todo'), task('A', 'awaiting_approval'), task('R', 'running'), task('B', 'backlog'), task('F', 'failed')]);
    expect(out).toContain('Board: 1 running, 1 awaiting approval, 1 to do, 1 backlog, 0 done, 1 failed.');
    expect(out.indexOf('`R`')).toBeLessThan(out.indexOf('`A`'));
    expect(out.indexOf('`A`')).toBeLessThan(out.indexOf('`Q`'));
    expect(out).toContain('Recently finished:');
    expect(out).toContain('[FAILED] `F`');
    expect(out).not.toContain('`B`'); // backlog is counted, not listed
  });

  it('shows the newest finished tasks first and caps both lists', () => {
    const finished = Array.from({ length: 8 }, (_, i) => task(`D${i}`, 'done', { updatedAt: new Date(Date.UTC(2026, 9, 1 + i)).toISOString() }));
    const queued = Array.from({ length: 12 }, (_, i) => task(`T${i}`, 'todo'));
    const out = formatTaskList([...finished, ...queued]);
    expect(out.indexOf('`D7`')).toBeLessThan(out.indexOf('`D6`'));
    expect(out).not.toContain('`D2`');
    expect(out).toContain('…and 2 more');
  });
});

describe('/task over the web channel', () => {
  afterEach(() => useBoardService(undefined));

  it('shows a lone finished task instead of "idle" (the reported screenshot)', async () => {
    const board: any = { snapshot: () => ({ tasks: [task('TASK-MUUG24PHD06E', 'done')] }), settings: () => ({}) };
    useBoardService(board);
    const web = new WebAdapter({ timeoutMs: 5000 });
    const gateway = new ChannelGateway({ adapters: [web], board, defaultApp: 'assistant' });
    await gateway.start();
    try {
      const reply = await web.dispatch('/task', 'alice');
      expect(reply.text).toContain('TASK-MUUG24PHD06E');
      expect(reply.text).toContain('1 done');
      expect(reply.text).not.toMatch(/idle/i);
    } finally {
      await gateway.stop();
    }
  });
});

describe('BoardService.snapshot(app).elsewhere', () => {
  const setup = async () => {
    const { BoardService } = await import('../src/core/board/service.js');
    const { BoardStore } = await import('../src/core/board/store.js');
    return new BoardService({ store: new BoardStore(':memory:'), launcher: {} as any, artifactsOf: async () => [], log: () => undefined });
  };
  const input = (title: string) => ({ title, description: `${title} description`, assignee: { kind: 'team' as const }, status: 'todo' as const });

  it('says where the work is when the requested profile has none', async () => {
    const board = await setup();
    board.create('godlion', input('One'));
    board.create('godlion', input('Two'));
    board.create('serafort', input('Three'));

    const snap = board.snapshot('assistant');
    expect(snap.tasks).toEqual([]);
    expect(snap.elsewhere).toEqual({ godlion: 2, serafort: 1 });
  });

  it('leaves it out when nothing is elsewhere, and for the whole-board snapshot', async () => {
    const board = await setup();
    board.create('godlion', input('One'));
    expect(board.snapshot('godlion').elsewhere).toBeUndefined();
    expect(board.snapshot().elsewhere).toBeUndefined();
  });
});
