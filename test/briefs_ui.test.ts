import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { vi } from 'vitest';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';
import { BoardStore } from '../src/core/board/store.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { IdleStateStore } from '../src/core/runtime/idle_store.js';
import { BRIEFS, briefFrom } from '../src/core/runtime/idle_board.js';
import { BRIEF_DISCLAIMER, ageText, briefsByTask, chipFor, riskLabel } from '../src/ui/data/briefs.js';
import { BriefApi } from '../src/ui/services/briefApi.js';
import { BoardApi } from '../src/ui/services/boardApi.js';
import { useBriefStore } from '../src/ui/hooks/useBriefStore.js';
import { setApiBase } from '../src/ui/services/apiClient.js';
import type { TaskBriefListing } from '../src/core/board/types.js';

const listing = (extra: Partial<TaskBriefListing> = {}): TaskBriefListing => ({
  taskId: 'T1',
  title: 'Task',
  basis: 'abc',
  risk: 'medium',
  riskLabel: undefined,
  riskReason: 'Touches the cart.',
  summary: 'Paginate the list.',
  steps: ['one'],
  likelyFiles: ['src/a.ts'],
  openQuestions: [],
  preparedAt: 0,
  origin: 'automatic',
  stale: false,
  status: 'backlog',
  ...extra,
} as TaskBriefListing);

describe('what the Board says about a brief', () => {
  it('names the risks in plain words and colors', () => {
    expect([riskLabel('low'), riskLabel('medium'), riskLabel('high')]).toEqual([
      { label: 'Low risk', color: 'success' },
      { label: 'Medium risk', color: 'warning' },
      { label: 'High risk', color: 'error' },
    ]);
  });

  it('shows the risk on the card, or that the brief no longer fits the task', () => {
    expect(chipFor({ risk: 'high', stale: false })).toEqual({ label: 'High risk', color: 'error', outlined: false });
    expect(chipFor({ risk: 'high', stale: true })).toEqual({ label: 'Brief out of date', color: 'default', outlined: true });
  });

  it('keeps only the briefs of tasks still waiting, by task', () => {
    const out = briefsByTask([
      listing({ taskId: 'A', status: 'backlog' }),
      listing({ taskId: 'B', status: 'todo' }),
      listing({ taskId: 'C', status: 'running' }),
      listing({ taskId: 'D', status: 'done' }),
      listing({ taskId: 'E', status: 'gone' }),
    ]);
    expect(Object.keys(out).sort()).toEqual(['A', 'B']);
  });

  it('says how long ago, and never claims the brief is checked', () => {
    const now = 10_000_000_000;
    expect([0, 30_000, 5 * 60_000, 3 * 3_600_000, 3 * 86_400_000].map((d) => ageText(now - d, now))).toEqual(['just now', 'just now', '5 min ago', '3 h ago', '3 d ago']);
    expect(ageText(now + 5000, now)).toBe('just now'); // a clock slightly ahead
    expect(BRIEF_DISCLAIMER).toMatch(/Nobody has checked it/);
  });
});

describe('the Board reading briefs from a server', () => {
  const saved = { ...process.env };
  const dirs: string[] = [];
  const servers: Array<ReturnType<typeof createServer>> = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    process.env = { ...saved };
    useBriefStore.setState({ byTask: {}, available: null });
  });

  const serve = async (idleWork: boolean) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefs-ui-'));
    dirs.push(dir);
    const dbFile = path.join(dir, 'idle.db');
    Object.assign(process.env, { PIPELINE_IDLE_DB: dbFile });
    if (idleWork) process.env.PIPELINE_IDLE_WORK = '1';
    else delete process.env.PIPELINE_IDLE_WORK;
    const service = new InitiativeService({ runInitiative: vi.fn(), allowedRoots: [process.cwd()] });
    const server = createServer(service, {
      board: { store: new BoardStore(':memory:'), autoStart: false },
      channels: { gateway: new ChannelGateway({ log: () => {} }), autoStart: false },
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    setApiBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
    return { dbFile };
  };

  /** What the quiet-hours job leaves: written through its own connection to the same file, as the server's job would. */
  const leaveBrief = (dbFile: string, task: any, extra: Record<string, unknown> = {}) => {
    const store = new IdleStateStore(dbFile);
    store.put(BRIEFS, task.id, briefFrom(task, { summary: 'Paginate the users list.', risk: 'low', riskReason: 'UI only.', steps: ['a', 'b'], likelyFiles: ['src/ui/users.ts'], openQuestions: ['Page size?'], ...extra }, Date.now()));
    store.close();
  };

  it('lists the briefs with where each task stands, and notices a task that changed or left', async () => {
    const { dbFile } = await serve(true);
    const task = (await BoardApi.create({ description: 'Add pagination to the users list', status: 'backlog' })) as any;
    leaveBrief(dbFile, task);

    let { available, briefs } = await BriefApi.list();
    expect(available).toBe(true);
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toMatchObject({ taskId: task.id, risk: 'low', status: 'backlog', stale: false, origin: 'automatic', steps: ['a', 'b'] });

    // the operator edits the task: the brief is no longer about what it says
    await BoardApi.update(task.id, { description: 'Add pagination and sorting to the users list' });
    ({ briefs } = await BriefApi.list());
    expect(briefs[0].stale).toBe(true);
    expect(chipFor(briefs[0]).label).toBe('Brief out of date');

    await BoardApi.remove(task.id);
    ({ briefs } = await BriefApi.list());
    expect(briefs[0].status).toBe('gone');
  });

  it('feeds the store only the briefs of tasks still waiting', async () => {
    const { dbFile } = await serve(true);
    const waiting = (await BoardApi.create({ description: 'An idea nobody took', status: 'backlog' })) as any;
    const queued = (await BoardApi.create({ description: 'Something ready to go', status: 'todo', assignee: { kind: 'team' } })) as any;
    leaveBrief(dbFile, waiting);
    leaveBrief(dbFile, queued, { risk: 'high', riskReason: 'Touches payments.' });

    await useBriefStore.getState().refresh();
    const { byTask, available } = useBriefStore.getState();
    expect(available).toBe(true);
    expect(Object.keys(byTask).sort()).toEqual([waiting.id, queued.id].sort());
    expect(byTask[queued.id].risk).toBe('high');
  });

  it('is not an error when the server has quiet-hours work off: nothing to show, and it stops asking', async () => {
    await serve(false);
    expect(await BriefApi.list()).toEqual({ available: false, briefs: [] });

    await useBriefStore.getState().refresh();
    expect(useBriefStore.getState().available).toBe(false);

    const asked = vi.spyOn(globalThis, 'fetch');
    await useBriefStore.getState().refresh();
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
  });

  it('leaves the board alone when the backend cannot be reached', async () => {
    setApiBase('http://127.0.0.1:1/api'); // nothing listens here
    useBriefStore.setState({ byTask: { T1: listing() }, available: true });
    await useBriefStore.getState().refresh();
    expect(useBriefStore.getState().byTask.T1).toBeDefined(); // what it had is kept
  });
});
