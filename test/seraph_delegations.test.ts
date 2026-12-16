import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { serafort } from './support/apps.js';
import { startBoardServer, type BoardServer } from './support/board_server.js';
import { TaskLedger } from '../src/core/a2a/task_ledger.js';
import { delegationCards } from '../src/core/a2a/delegation_cards.js';
import { useA2ARuntime } from '../src/core/a2a/state.js';
import { createContext, createTask, replyFailure, replyPendingInput, replySuccess } from '../src/core/a2a/types.js';
import { useTaskBoardStore } from '../src/ui/hooks/useTaskBoardStore.js';
import { setActiveProfile } from '../src/ui/services/apiClient.js';

/**
 * Work Seraph hands to a specialist shows on Seraph's board as a card built from the A2A ledger: it is never a board row, so the board
 * cannot run it, claim it, or close it after a restart.
 */

const DAY = 86_400_000;
let clock = Date.now() - 3600_000;
const newLedger = () => new TaskLedger(':memory:', () => clock);

const add = (ledger: TaskLedger, recipient: string, instruction: string, target?: { mode: 'agent'; agent: string }) => {
  clock += 1000;
  const task = createTask({ sender: 'assistant', recipient, instruction, context: createContext({ principal: { id: 'owner', roles: ['owner'] } }), ...(target && { target }) });
  ledger.create(task);
  return task;
};

describe('delegationCards', () => {
  it('maps each ledger state to a board column, and keeps the profile, the assignee and the answer', () => {
    const ledger = newLedger();
    add(ledger, 'godlion', 'queued job');
    const running = add(ledger, 'godlion', 'running job');
    ledger.markRunning(running.task_id);
    const done = add(ledger, 'serafort', 'Assess the cloud move');
    ledger.markRunning(done.task_id);
    ledger.complete(done.task_id, replySuccess(done, {}, 'Move in Q2, with a rollback plan'));
    const asked = add(ledger, 'accounting', 'Reconcile March');
    ledger.complete(asked.task_id, replyPendingInput(asked, ['Which bank account?']));
    const gated = add(ledger, 'godlion', 'Ship the fix', { mode: 'agent', agent: 'software-engineer' });
    ledger.complete(gated.task_id, replyPendingInput(gated, ['Approve the change in godlion'], [], undefined,{ type: 'approval', profile: 'godlion', initiative_id: 'init-9' }));
    const failed = add(ledger, 'godlion', 'Break things');
    ledger.complete(failed.task_id, replyFailure(failed, 'internal', 'the build is red'));
    const stopped = add(ledger, 'godlion', 'Stopped by the owner');
    ledger.setState(stopped.task_id, 'cancelled');

    const cards = delegationCards(ledger, { now: () => clock });
    const byTitle = Object.fromEntries(cards.map((c) => [c.title, c]));

    expect(cards).toHaveLength(6);
    expect(byTitle['Stopped by the owner']).toBeUndefined();
    expect(byTitle['queued job'].status).toBe('running');
    expect(byTitle['running job'].status).toBe('running');
    expect(byTitle['Assess the cloud move']).toMatchObject({ status: 'done', app: 'serafort', note: 'Move in Q2, with a rollback plan' });
    expect(byTitle['Reconcile March']).toMatchObject({ status: 'awaiting_approval', note: 'Which bank account?' });
    expect(byTitle['Ship the fix']).toMatchObject({ status: 'awaiting_approval', note: 'Waiting for an approval in godlion.', assignee: { kind: 'agent', agentId: 'software-engineer' } });
    expect(byTitle['Break things']).toMatchObject({ status: 'failed', note: 'the build is red' });
    expect(byTitle['running job']).toMatchObject({
      origin: 'delegation',
      createdBy: 'agent:seraph',
      app: 'godlion',
      external: { kind: 'delegation', taskId: running.task_id, state: 'running', profile: 'godlion' },
    });
    expect(byTitle['running job'].id.startsWith('DELEG:')).toBe(true);
  });

  it('leaves out delegations older than the window and caps how many it shows', () => {
    const ledger = newLedger();
    const old = add(ledger, 'godlion', 'ancient job');
    ledger.complete(old.task_id, replySuccess(old, {}, 'done long ago'));
    clock += 8 * DAY;
    for (let i = 0; i < 5; i++) add(ledger, 'godlion', `recent ${i}`);

    const titles = delegationCards(ledger, { now: () => clock }).map((c) => c.title);
    expect(titles).not.toContain('ancient job');
    expect(titles).toHaveLength(5);
    expect(delegationCards(ledger, { now: () => clock, limit: 2 })).toHaveLength(2);
  });
});

// ---- over HTTP: Seraph's board holds them, a specialist's board does not, and they can be cancelled ----

let backend: BoardServer;
const headers = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };
const list = async (query: string) => (await (await fetch(`${backend.apiBase}/board/tasks${query}`, { headers })).json()) as any;

beforeAll(async () => {
  backend = await startBoardServer(serafort.createInitiativeService({ runAgent: async () => 'ok' }));
});
afterAll(async () => {
  await backend.close();
});
afterEach(() => useA2ARuntime(undefined));

const runtimeWith = (ledger: TaskLedger, cancel = vi.fn(() => ({ cancelled: true, state: 'cancelled' }))) => ({ ledger, runner: { cancel } }) as any;

describe('GET /api/board/tasks with delegations', () => {
  it('puts them on the personal assistants board, next to the profiles own tasks', async () => {
    const ledger = newLedger();
    const task = add(ledger, 'godlion', 'Fix the login bug');
    ledger.markRunning(task.task_id);
    useA2ARuntime(runtimeWith(ledger));

    const board = await list('?app=assistant');
    expect(board.scope).toBe('all');
    const card = board.tasks.find((t: any) => t.external);
    expect(card).toMatchObject({ app: 'godlion', status: 'running', title: 'Fix the login bug', origin: 'delegation' });
  });

  it('is sent whole every time while there are delegations, since the board revision does not say when one changed', async () => {
    const ledger = newLedger();
    add(ledger, 'godlion', 'A delegated job');
    useA2ARuntime(runtimeWith(ledger));
    const first = await list('?app=assistant');
    const again = await list(`?app=assistant&since=${first.revision}`);
    expect(again.unchanged).toBeUndefined();
    expect(again.tasks.some((t: any) => t.external)).toBe(true);
  });

  it('still answers "unchanged" when nothing was delegated, and keeps a specialists board to its own tasks', async () => {
    useA2ARuntime(runtimeWith(newLedger()));
    const first = await list('?app=assistant');
    expect((await list(`?app=assistant&since=${first.revision}`)).unchanged).toBe(true);

    const ledger = newLedger();
    add(ledger, 'godlion', 'Not for the specialists own board');
    useA2ARuntime(runtimeWith(ledger));
    expect((await list('?app=godlion')).tasks.some((t: any) => t.external)).toBe(false);
  });
});

describe('POST /api/board/delegations/:taskId/cancel', () => {
  const cancel = (taskId: string) => fetch(`${backend.apiBase}/board/delegations/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', headers, body: '{}' });

  it('stops the delegation through the runner, with the id as the ledger knows it', async () => {
    const ledger = newLedger();
    const task = add(ledger, 'godlion', 'Long job');
    const runner = vi.fn(() => ({ cancelled: true, state: 'cancelled' }));
    useA2ARuntime(runtimeWith(ledger, runner));

    const res = await cancel(task.task_id);
    expect(res.status).toBe(200);
    expect(runner).toHaveBeenCalledWith(task.task_id);
  });

  it('says so when it cannot be stopped, and when delegation is not available', async () => {
    const refused = vi.fn(() => ({ cancelled: false, state: 'succeeded', reason: 'It had already finished' }));
    useA2ARuntime(runtimeWith(newLedger(), refused));
    expect((await cancel('tr_x:y')).status).toBe(409);

    useA2ARuntime(undefined);
    expect((await cancel('tr_x:y')).status).toBe(404);
  });
});

describe('the board store with delegations', () => {
  it('keeps them apart from the boards own tasks, so none of them can look like a running board task', async () => {
    const ledger = newLedger();
    const task = add(ledger, 'godlion', 'Delegated and running');
    ledger.markRunning(task.task_id);
    useA2ARuntime(runtimeWith(ledger));
    setActiveProfile('assistant');
    try {
      await useTaskBoardStore.getState().refresh(true);
      const state = useTaskBoardStore.getState();
      expect(state.scope).toBe('all');
      expect(state.delegated.map((t) => t.title)).toEqual(['Delegated and running']);
      // A running delegation is not a running board task: the Run buttons stay enabled and no run is followed
      expect(state.tasks.some((t) => t.external)).toBe(false);
      expect(state.tasks.some((t) => t.status === 'running')).toBe(false);
    } finally {
      setActiveProfile(null);
    }
  });
});
