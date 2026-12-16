import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { serafort } from './support/apps.js';
import { startBoardServer, type BoardServer } from './support/board_server.js';
import { parseProfileMention, placeTask } from '../src/core/a2a/task_placement.js';
import { useA2ARuntime } from '../src/core/a2a/state.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { setActiveProfile } from '../src/ui/services/apiClient.js';
import { useTaskBoardStore } from '../src/ui/hooks/useTaskBoardStore.js';

/**
 * A task made for Seraph (from chat or from its board) is placed on the specialist profile that does that work, and the owner is asked
 * when two profiles fit about as well. Nothing is created until they choose.
 */

let backend: BoardServer;
const headers = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };

const candidate = (profile: string) => ({ profile, score: 1, capabilities: [] as string[] });
const decisions = {
  route: { outcome: 'route', chosen: candidate('godlion'), confidence: 0.9, candidates: [candidate('godlion')], ambiguous: false, scorer: 'lexical', degraded: false, reason: 'godlion fits best' },
  ask: {
    outcome: 'ask_owner',
    chosen: candidate('godlion'),
    confidence: 0.4,
    candidates: [candidate('godlion'), candidate('serafort')],
    ambiguous: true,
    scorer: 'lexical',
    degraded: false,
    reason: 'too close',
    question: 'This could be handled by godlion or serafort. Which did you mean?',
  },
  none: { outcome: 'no_match', confidence: 0, candidates: [], ambiguous: false, scorer: 'lexical', degraded: false, reason: 'nothing fits' },
};
const fakeRuntime = (decision: unknown) =>
  ({
    registry: () => ({ list: () => [{ id: 'godlion' }, { id: 'serafort' }, { id: 'accounting' }] }),
    router: { route: vi.fn(async () => decision) },
    contextFor: () => ({ trace_id: 'trace-1' }),
  }) as any;

beforeAll(async () => {
  backend = await startBoardServer(serafort.createInitiativeService({ runAgent: async () => 'ok' }));
});

afterAll(async () => {
  await backend.close();
});

afterEach(() => useA2ARuntime(undefined));

const list = async (query: string) => (await (await fetch(`${backend.apiBase}/board/tasks${query}`, { headers })).json()) as any;

describe('placeTask', () => {
  it('reads a leading @profile only when it names a registered profile', () => {
    const known = ['godlion', 'serafort'];
    expect(parseProfileMention('@godlion Fix the login page', known)).toEqual({ profile: 'godlion', rest: 'Fix the login page' });
    expect(parseProfileMention('@GODLION: fix it', known)).toEqual({ profile: 'godlion', rest: 'fix it' });
    expect(parseProfileMention('@nobody fix it', known)).toEqual({ rest: '@nobody fix it' });
    expect(parseProfileMention('email @godlion about it', known)).toEqual({ rest: 'email @godlion about it' });
  });

  it('uses a named profile without asking the router, the routers clear choice, and asks when it is unsure', async () => {
    const named = fakeRuntime(decisions.route);
    expect(await placeTask('@serafort assess the cloud move', named)).toMatchObject({ kind: 'placed', app: 'serafort', explicit: true, text: 'assess the cloud move' });
    expect(named.router.route).not.toHaveBeenCalled();

    expect(await placeTask('Fix the login bug', fakeRuntime(decisions.route))).toMatchObject({ kind: 'placed', app: 'godlion', explicit: false });
    expect(await placeTask('Look at the thing', fakeRuntime(decisions.ask))).toEqual({ kind: 'ask', question: decisions.ask.question, candidates: ['godlion', 'serafort'] });
    expect(await placeTask('Something odd', fakeRuntime(decisions.none))).toMatchObject({ kind: 'none' });
  });

  it('never blocks a task on a router that fails or is absent', async () => {
    const broken = {
      registry: () => ({ list: () => [] }),
      router: {
        route: async () => {
          throw new Error('embedding server down');
        },
      },
      contextFor: () => ({ trace_id: 't' }),
    } as any;
    expect(await placeTask('Fix it', broken)).toMatchObject({ kind: 'none', reason: expect.stringContaining('embedding server down') });
    expect(await placeTask('Fix it', undefined)).toMatchObject({ kind: 'none' });
  });
});

describe('POST /api/board/tasks on the personal assistants board', () => {
  const create = (body: Record<string, unknown>, app = 'assistant') =>
    fetch(`${backend.apiBase}/board/tasks?app=${app}`, { method: 'POST', headers, body: JSON.stringify({ description: 'details', assignee: { kind: 'team' }, status: 'todo', ...body }) });

  it('files the task on the specialist the router picks', async () => {
    useA2ARuntime(fakeRuntime(decisions.route));
    const res = await create({ title: 'Fix the login bug' });
    expect(res.status).toBe(201);
    expect((await res.json()).app).toBe('godlion');
  });

  it('asks which profile when two fit about as well, and creates nothing', async () => {
    useA2ARuntime(fakeRuntime(decisions.ask));
    const before = (await list('?app=assistant')).tasks.length;
    const res = await create({ title: 'Look at the thing' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ needsProfile: true, candidates: ['godlion', 'serafort'], error: decisions.ask.question });
    expect((await list('?app=assistant')).tasks.length).toBe(before);
  });

  it('keeps it on the assistant when no profile fits, and obeys a profile that was chosen', async () => {
    useA2ARuntime(fakeRuntime(decisions.none));
    expect((await (await create({ title: 'Remind me to stretch' })).json()).app).toBe('assistant');
    useA2ARuntime(fakeRuntime(decisions.ask));
    expect((await (await create({ title: 'Look at the thing', app: 'serafort' })).json()).app).toBe('serafort');
  });

  it('does not route a task made on a specialists own board', async () => {
    const runtime = fakeRuntime(decisions.route);
    useA2ARuntime(runtime);
    expect((await (await create({ title: 'Plan the audit' }, 'serafort')).json()).app).toBe('serafort');
    expect(runtime.router.route).not.toHaveBeenCalled();
  });
});

describe('the board store when the assistant has to ask', () => {
  it('offers the likely profiles, then makes the task on the one chosen', async () => {
    setActiveProfile('assistant');
    try {
      useA2ARuntime(fakeRuntime(decisions.ask));
      expect(await useTaskBoardStore.getState().addTask({ prompt: 'Look at the thing in detail', title: 'Look at the thing' })).toBe('');
      expect(useTaskBoardStore.getState().placement).toMatchObject({ question: decisions.ask.question, candidates: ['godlion', 'serafort'] });
      expect(useTaskBoardStore.getState().error).toBeNull();

      const id = await useTaskBoardStore.getState().choosePlacement('serafort');
      expect(id).not.toBe('');
      expect(useTaskBoardStore.getState().placement).toBeNull();
      expect(useTaskBoardStore.getState().tasks.find((t) => t.id === id)?.app).toBe('serafort');
    } finally {
      setActiveProfile(null);
    }
  });
});

describe('/task in chat for the personal assistant', () => {
  const setup = async (defaultApp: string) => {
    const board: any = { snapshot: () => ({ tasks: [] }), create: vi.fn((app: string, input: any) => ({ id: 'task-1', app, assignee: { kind: 'team' }, ...input })) };
    const web = new WebAdapter({ timeoutMs: 5000 });
    const gateway = new ChannelGateway({ adapters: [web], board, defaultApp });
    await gateway.start();
    return { board, web, gateway };
  };

  it('places the task on the specialist and says where it went', async () => {
    useA2ARuntime(fakeRuntime(decisions.route));
    const { board, web, gateway } = await setup('assistant');
    try {
      const reply = await web.dispatch('/task Fix the login bug', 'alice');
      expect(board.create).toHaveBeenCalledWith('godlion', expect.objectContaining({ title: 'Fix the login bug' }));
      expect(reply.text).toContain('Created Task `task-1`');
      expect(reply.text).toContain('profile: godlion');
    } finally {
      await gateway.stop();
    }
  });

  it('asks the owner instead of guessing, and accepts @profile as the answer', async () => {
    useA2ARuntime(fakeRuntime(decisions.ask));
    const { board, web, gateway } = await setup('assistant');
    try {
      const asked = await web.dispatch('/task Look at the thing', 'alice');
      expect(board.create).not.toHaveBeenCalled();
      expect(asked.text).toContain('Which did you mean');
      expect(asked.text).toContain('/task @<profile>');

      await web.dispatch('/task @serafort Look at the thing', 'alice');
      expect(board.create).toHaveBeenCalledWith('serafort', expect.objectContaining({ title: 'Look at the thing' }));
    } finally {
      await gateway.stop();
    }
  });

  it('keeps the old behaviour on a gateway whose default profile is not the assistant', async () => {
    useA2ARuntime(fakeRuntime(decisions.route));
    const { board, web, gateway } = await setup('default');
    try {
      await web.dispatch('/task Fix the login bug', 'alice');
      expect(board.create).toHaveBeenCalledWith('default', expect.anything());
    } finally {
      await gateway.stop();
    }
  });
});
