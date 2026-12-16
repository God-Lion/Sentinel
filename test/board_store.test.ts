import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { BoardStore, boardDefaults, boardStoreFromEnv, type NewTaskRecord } from '../src/core/board/store.js';
import { DEFAULT_BOARD_SETTINGS } from '../src/core/board/types.js';

const task = (id: string, extra: Partial<NewTaskRecord> = {}): NewTaskRecord => ({
  id,
  app: 'godlion',
  title: `Task ${id}`,
  description: 'Do the thing',
  status: 'backlog',
  assignee: null,
  priority: 1,
  highImpact: false,
  autonomous: false,
  targetDirectory: 'src',
  workspaceRoot: null,
  budgetUsd: 100,
  verificationCommands: null,
  requireChanges: false,
  referenceArtifactIds: null,
  origin: 'human',
  createdBy: 'operator',
  parentTaskId: null,
  rootTaskId: id,
  depth: 0,
  sourceArtifactIds: [],
  fingerprint: null,
  createdByRunId: null,
  ...extra,
});

describe('BoardStore', () => {
  const stores: BoardStore[] = [];
  const open = (file = ':memory:') => {
    const store = new BoardStore(file);
    stores.push(store);
    return store;
  };
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  it('stores a task and reads it back, newest first, per application', () => {
    const store = open();
    store.insert(task('TASK-A'), 1000);
    store.insert(task('TASK-B', { app: 'serafort', assignee: { kind: 'team' }, status: 'todo' }), 2000);
    store.insert(task('TASK-C', { verificationCommands: ['npm test'], referenceArtifactIds: ['art-1'] }), 3000);

    expect(store.list().map((t) => t.id)).toEqual(['TASK-C', 'TASK-B', 'TASK-A']);
    expect(store.list({ app: 'serafort' }).map((t) => t.id)).toEqual(['TASK-B']);
    expect(store.get('TASK-B')).toMatchObject({ status: 'todo', assignee: { kind: 'team' } });
    expect(store.get('TASK-C')).toMatchObject({ verificationCommands: ['npm test'], referenceArtifactIds: ['art-1'], createdAt: 3000 });
    expect(store.get('TASK-NOPE')).toBeUndefined();
  });

  it('bumps the revision on every change, so a client can ask cheaply whether it is up to date', () => {
    const store = open();
    const start = store.revision;
    store.insert(task('TASK-A'), 1);
    const afterInsert = store.revision;
    expect(afterInsert).toBeGreaterThan(start);
    store.update('TASK-A', { title: 'Renamed' }, 2);
    expect(store.revision).toBeGreaterThan(afterInsert);
    const afterUpdate = store.revision;
    store.remove('TASK-A');
    expect(store.revision).toBeGreaterThan(afterUpdate);
    // Reading changes nothing
    const settled = store.revision;
    store.list();
    expect(store.revision).toBe(settled);
  });

  it('refuses a task in To Do without an assignee, on insert and on update', () => {
    const store = open();
    expect(() => store.insert(task('TASK-A', { status: 'todo' }), 1)).toThrow(/assignee/);
    store.insert(task('TASK-B'), 1);
    expect(() => store.update('TASK-B', { status: 'todo' }, 2)).toThrow(/assignee/);
    expect(store.update('TASK-B', { status: 'todo', assignee: { kind: 'team' } }, 2)).toMatchObject({ status: 'todo' });
    // Clearing the assignee of a To Do task is the same mistake
    expect(() => store.update('TASK-B', { assignee: null }, 3)).toThrow(/assignee/);
  });

  it('lets only one of two claims win while a task is running', () => {
    const store = open();
    store.insert(task('TASK-A'), 1);
    store.insert(task('TASK-B'), 1);

    expect(store.claim('TASK-A', 'worker-1', 10)).toBe(true);
    expect(store.claim('TASK-B', 'worker-2', 11)).toBe(false);
    expect(store.running().map((t) => t.id)).toEqual(['TASK-A']);
    expect(store.get('TASK-A')).toMatchObject({ status: 'running', claimedBy: 'worker-1', startedAt: 10 });

    // The same task cannot be claimed twice either
    expect(store.claim('TASK-A', 'worker-2', 12)).toBe(false);

    // Once it ends, the next can start, and the claim is released
    store.update('TASK-A', { status: 'done' }, 20);
    expect(store.get('TASK-A')?.claimedBy).toBeNull();
    expect(store.claim('TASK-B', 'worker-2', 21)).toBe(true);
  });

  it('claims only from the statuses it is told, so a finished task is not run again by accident', () => {
    const store = open();
    store.insert(task('TASK-A', { status: 'done' }), 1);
    store.insert(task('TASK-B', { status: 'awaiting_approval' }), 1);
    expect(store.claim('TASK-A', 'w', 5)).toBe(false);
    expect(store.claim('TASK-B', 'w', 5)).toBe(false);
    expect(store.claim('TASK-B', 'w', 5, ['awaiting_approval'])).toBe(true);
  });

  it('orders what is ready by priority, then depth, then age', () => {
    const store = open();
    const ready = { status: 'todo' as const, assignee: { kind: 'team' as const } };
    store.insert(task('TASK-OLD', ready), 1);
    store.insert(task('TASK-HIGH', { ...ready, priority: 2 }), 2);
    store.insert(task('TASK-DEEP', { ...ready, depth: 2, rootTaskId: 'TASK-OLD' }), 0);
    store.insert(task('TASK-NEW', ready), 3);
    store.insert(task('TASK-BACKLOG'), 0);
    expect(store.nextTodo().map((t) => t.id)).toEqual(['TASK-HIGH', 'TASK-OLD', 'TASK-NEW', 'TASK-DEEP']);
    expect(store.nextTodo('serafort')).toEqual([]);
  });

  it('finds a duplicate among open tasks of the app, or anywhere in the same tree', () => {
    const store = open();
    store.insert(task('TASK-ROOT'), 1);
    store.insert(task('TASK-A', { fingerprint: 'fp-1', rootTaskId: 'TASK-ROOT', depth: 1 }), 2);
    store.insert(task('TASK-B', { fingerprint: 'fp-2', status: 'done' }), 3);

    expect(store.findDuplicate('godlion', 'fp-1', 'TASK-OTHER')?.id).toBe('TASK-A');
    // A finished task of another tree does not block the same work being asked again
    expect(store.findDuplicate('godlion', 'fp-2', 'TASK-OTHER')).toBeUndefined();
    // but within one tree it does, so a retry cannot loop
    expect(store.findDuplicate('godlion', 'fp-2', 'TASK-B')?.id).toBe('TASK-B');
    expect(store.findDuplicate('serafort', 'fp-1', 'TASK-OTHER')).toBeUndefined();
    expect(store.tree('TASK-ROOT').map((t) => t.id)).toEqual(['TASK-ROOT', 'TASK-A']);
  });

  it('adds up spend per day and per tree, and leaves the runs of a deleted task behind with it', () => {
    const store = open();
    store.insert(task('TASK-A'), 1);
    store.insert(task('TASK-B', { rootTaskId: 'TASK-A', depth: 1 }), 1);
    const one = store.addRun({ taskId: 'TASK-A', rootTaskId: 'TASK-A', initiativeId: 'TASK-A', mode: 'team', trigger: 'human', startedAt: 1000 });
    store.finishRun(one, { status: 'completed', tokens: 2000, costUsd: 2, finishedAt: 1100 });
    const two = store.addRun({ taskId: 'TASK-B', rootTaskId: 'TASK-A', initiativeId: 'TASK-B', mode: 'agent', trigger: 'autopilot', startedAt: 5000 });
    store.finishRun(two, { status: 'completed', tokens: 500, costUsd: 0.5, finishedAt: 5100 });

    expect(store.spentSince(0)).toBeCloseTo(2.5);
    expect(store.spentSince(2000)).toBeCloseTo(0.5);
    expect(store.spentSince(0, 'autopilot')).toBeCloseTo(0.5);
    expect(store.spentByTree('TASK-A')).toBeCloseTo(2.5);

    store.addSpend('TASK-A', 2000, 2, 1200);
    expect(store.get('TASK-A')).toMatchObject({ tokensSpent: 2000, costUsd: 2 });

    store.remove('TASK-B');
    expect(store.runsOf('TASK-B')).toEqual([]);
  });

  it('closes runs a restart left open, except those still alive', () => {
    const store = open();
    store.insert(task('TASK-A'), 1);
    const dead = store.addRun({ taskId: 'TASK-A', rootTaskId: 'TASK-A', initiativeId: 'TASK-A', mode: 'team', trigger: 'human', startedAt: 1 });
    const alive = store.addRun({ taskId: 'TASK-A', rootTaskId: 'TASK-A', initiativeId: 'TASK-A', mode: 'team', trigger: 'human', startedAt: 2 });
    expect(store.abandonRuns(100, [alive])).toBe(1);
    expect(store.runsOf('TASK-A').find((r) => r.id === dead)).toMatchObject({ status: 'failed', finishedAt: 100 });
    expect(store.runsOf('TASK-A').find((r) => r.id === alive)?.finishedAt).toBeNull();
  });

  it('keeps settings with defaults, ignoring values of the wrong kind', () => {
    const store = open();
    expect(store.settings()).toEqual(DEFAULT_BOARD_SETTINGS);
    expect(store.settings().autopilotEnabled).toBe(false);
    expect(store.saveSettings({ autopilotEnabled: true, dailyBudgetUsd: 2.5 })).toMatchObject({ autopilotEnabled: true, dailyBudgetUsd: 2.5, maxDepth: 2 });
    // An unknown key is not stored
    store.saveSettings({ nonsense: 1 } as never);
    expect(Object.keys(store.settings()).sort()).toEqual(Object.keys(DEFAULT_BOARD_SETTINGS).sort());
  });

  it('prices a token from PIPELINE_USD_PER_MTOK until a person sets a price, and ignores a value that is not a price', () => {
    const saved = process.env.PIPELINE_USD_PER_MTOK;
    try {
      const store = open();
      expect(store.settings().usdPerMillionTokens).toBe(1);
      process.env.PIPELINE_USD_PER_MTOK = '3.5';
      expect(store.settings().usdPerMillionTokens).toBe(3.5);
      // A person's own choice wins over the environment
      store.saveSettings({ usdPerMillionTokens: 8 });
      expect(store.settings().usdPerMillionTokens).toBe(8);
      for (const bad of ['', 'free', '-2']) {
        process.env.PIPELINE_USD_PER_MTOK = bad;
        expect(boardDefaults().usdPerMillionTokens).toBe(1);
      }
    } finally {
      if (saved === undefined) delete process.env.PIPELINE_USD_PER_MTOK;
      else process.env.PIPELINE_USD_PER_MTOK = saved;
    }
  });

  it('lets one process hold the lease at a time, and another take it over when it runs out or is given up', () => {
    const store = open();
    expect(store.acquireLease('a', 1000, 500)).toBe(true);
    expect(store.acquireLease('b', 1200, 500)).toBe(false);
    // The holder renews
    expect(store.acquireLease('a', 1400, 500)).toBe(true);
    // Expired: another takes over
    expect(store.acquireLease('b', 2000, 500)).toBe(true);
    expect(store.acquireLease('a', 2100, 500)).toBe(false);
    store.releaseLease('b');
    expect(store.acquireLease('a', 2100, 500)).toBe(true);
  });

  it('survives a restart: the board is read back from the file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-db-'));
    try {
      const file = path.join(dir, 'nested', 'board.db');
      const first = open(file);
      first.insert(task('TASK-KEEP', { description: 'Remember me' }), 1);
      first.saveSettings({ maxDepth: 1 });
      first.close();

      const second = open(file);
      expect(second.get('TASK-KEEP')?.description).toBe('Remember me');
      expect(second.settings().maxDepth).toBe(1);
    } finally {
      for (const store of stores.splice(0)) store.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the board database setting', () => {
  it('is off when PIPELINE_BOARD_DB says so, and opened lazily otherwise', async () => {
    expect(boardStoreFromEnv({ PIPELINE_BOARD_DB: 'off' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(boardStoreFromEnv({ PIPELINE_BOARD_DB: 'No' } as NodeJS.ProcessEnv)).toBeUndefined();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-env-'));
    try {
      const store = boardStoreFromEnv({ PIPELINE_BOARD_DB: path.join(dir, 'never-opened.db') } as NodeJS.ProcessEnv);
      expect(store).toBeInstanceOf(BoardStore);
      await expect(fs.access(path.join(dir, 'never-opened.db'))).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
