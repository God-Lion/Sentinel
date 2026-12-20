import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import { createServer } from '../src/core/server/index.js';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { TelegramAdapter } from '../src/core/channels/adapters/telegram.js';
import { WebAdapter } from '../src/core/channels/adapters/web.js';
import type { ChannelAdapter, ChannelId, InboundMessage, OutboundMessage } from '../src/core/channels/types.js';
import { PresenceBus } from '../src/core/presence/bus.js';
import { cardsFor } from '../src/core/presence/cards.js';
import type { NoticeItem } from '../src/core/presence/notifier.js';
import { TrustService, trustSettings } from '../src/core/trust/service.js';
import { TrustStore } from '../src/core/trust/store.js';
import { getTrust, resetTrust } from '../src/core/trust/runtime.js';
import { routes } from '../src/core/server/routes/trust.js';
import { FakeLauncher } from './support/fake_launcher.js';
import { serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

const suspended = { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'waiting', executiveBrief: { actionRequired: 'sign off' } };
const sleep = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

/** A channel that remembers what it was told to send and lets a test speak on it. */
class StubAdapter implements ChannelAdapter {
  readonly name = 'stub';
  readonly connected = true;
  onMessage: (msg: InboundMessage) => void = () => undefined;
  sent: OutboundMessage[] = [];
  constructor(readonly id: ChannelId) {}
  async start() {}
  async stop() {}
  async send(_thread: string, message: OutboundMessage) {
    this.sent.push(message);
  }
  say(text: string, over: Partial<InboundMessage> = {}): InboundMessage {
    return { channel: this.id, threadId: 'thread', userId: 'user', kind: text.startsWith('/') ? 'command' : 'text', text, raw: {}, timestamp: Date.now(), ...over };
  }
  get last(): string {
    return this.sent[this.sent.length - 1]?.text ?? '';
  }
}

describe('Telegram buttons', () => {
  const calls: Array<{ method: string; body: any }> = [];
  let adapter: TelegramAdapter;
  let heard: InboundMessage[];

  beforeEach(() => {
    calls.length = 0;
    heard = [];
    const fetchFn = async (url: string, init: { body?: string }) => {
      calls.push({ method: url.split('/').pop()!, body: init.body ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };
    adapter = new TelegramAdapter({ token: 'T', webhookSecret: 's', fetch: fetchFn as unknown as typeof fetch, log: () => undefined });
    adapter.onMessage = (m) => heard.push(m);
  });

  const tap = (data: string, fromId = 42) =>
    adapter.handleWebhookPayload({ update_id: 1, callback_query: { id: 'cb1', from: { id: fromId, username: 'me' }, message: { message_id: 5, chat: { id: fromId, type: 'private' }, date: 1 }, data } }, 's');

  it('turns a tap into the chat command it stands for, from the account that tapped', async () => {
    await tap('approve:task-1');
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ channel: 'telegram', userId: '42', threadId: '42', text: '/approve task-1', kind: 'command' });
    await tap('reject:task-2', 7);
    expect(heard[1]).toMatchObject({ userId: '7', text: '/reject task-2' });
    await tap('extend:2.5');
    expect(heard[2]).toMatchObject({ text: '/extend 2.5' });
  });

  it('answers every tap so the button stops spinning, and ignores what it does not know', async () => {
    await tap('drop:everything');
    await tap('approve:');
    await tap('approve:a b; rm');
    await tap('approve');
    expect(heard).toEqual([]);
    expect(calls.filter((c) => c.method === 'answerCallbackQuery')).toHaveLength(4);
  });

  it('sends a card as a message with buttons', async () => {
    await adapter.send('chat', {
      text: 'Update docs is waiting',
      card: {
        initiativeId: 'task-1',
        title: 't',
        summary: '',
        actions: [
          { id: 'approve', label: 'Approve', initiativeId: 'task-1' },
          { id: 'reject', label: 'Reject', initiativeId: 'task-1' },
        ],
      },
    });
    const sent = calls.find((c) => c.method === 'sendMessage')!;
    expect(sent.body.reply_markup.inline_keyboard[0]).toEqual([
      { text: 'Approve', callback_data: 'approve:task-1' },
      { text: 'Reject', callback_data: 'reject:task-1' },
    ]);
  });

  it('sends a plain message without buttons', async () => {
    await adapter.send('chat', { text: 'hello' });
    expect(calls.find((c) => c.method === 'sendMessage')!.body.reply_markup).toBeUndefined();
  });
});

describe('buttons for notices', () => {
  const item = (over: Partial<NoticeItem>): NoticeItem => ({ seq: 1, kind: 'task.settled', ref: 'task:t1', line: '"Docs" [t1] is waiting for your approval (godlion).', salience: 0.9, ...over });

  it('puts Approve and Reject on a run waiting at the gate', () => {
    const [card] = cardsFor([item({})]);
    expect(card.card.actions.map((a) => `${a.id}:${a.initiativeId}`)).toEqual(['approve:t1', 'reject:t1']);
  });

  it('puts one tap on a budget request, with the amount asked for', () => {
    const [card] = cardsFor([item({ kind: 'trust.ask', ref: 'trust:budget-1', line: 'Budget is used up: Say "extend" to add $2.5 for today, or reply /extend 2.5.' })]);
    expect(card.card.actions).toEqual([expect.objectContaining({ id: 'extend', value: '2.5', label: 'Add $2.5 for today' })]);
  });

  it('puts Do it and Drop it on something Seraph asked to do to the house', () => {
    const [card] = cardsFor([item({ kind: 'trust.ask', ref: 'trust:act-1a2b3c', line: 'Waiting for your OK: unlock: Front Door (critical)' })]);
    expect(card.card.actions.map((a) => `${a.id}:${a.initiativeId}:${a.label}`)).toEqual(['approve:act-1a2b3c:Do it', 'reject:act-1a2b3c:Drop it']);
  });

  it('puts nothing on notices that ask for nothing, and at most three cards', () => {
    expect(cardsFor([item({ line: 'Docs finished' }), item({ kind: 'alert.raised', ref: 'alert:x' })])).toEqual([]);
    expect(cardsFor(Array.from({ length: 6 }, (_, i) => item({ ref: `task:t${i}` })))).toHaveLength(3);
  });
});

describe('the gateway and the owner', () => {
  let store: BoardStore;
  let board: BoardService;
  let launcher: FakeLauncher;
  let trust: TrustService;
  let gateway: ChannelGateway;
  let telegram: StubAdapter;
  let web: WebAdapter;
  let clock: number;
  const prevOwners = process.env.PIPELINE_OWNER_IDS;

  beforeEach(() => {
    delete process.env.PIPELINE_OWNER_IDS;
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    trust = new TrustService({ store: new TrustStore(':memory:'), board, money: store, bus: new PresenceBus({ now: () => clock, log: () => undefined }), now: () => clock, settings: trustSettings({}), log: () => undefined }).start();
    resetTrust(trust);
    telegram = new StubAdapter('telegram');
    web = new WebAdapter({ log: () => undefined, timeoutMs: 5000 });
    gateway = new ChannelGateway({ adapters: [telegram, web], board, launcher, defaultApp: 'godlion', log: () => undefined });
  });
  afterEach(() => {
    resetTrust(undefined);
    trust.close();
    store.close();
    if (prevOwners === undefined) delete process.env.PIPELINE_OWNER_IDS;
    else process.env.PIPELINE_OWNER_IDS = prevOwners;
  });

  const park = async (title = 'Update docs') => {
    clock += 1000;
    const task = board.create('godlion', { title, description: 'Tidy the docs', assignee: { kind: 'team' } });
    board.run(task.id);
    launcher.finish(task.id, { report: suspended });
    await board.settled();
    return task.id;
  };

  it('refuses /approve from a messaging account nobody named as the owner, and tells how to name it', async () => {
    const id = await park();
    await gateway.handleInbound(telegram.say(`/approve ${id}`, { userId: '999' }));
    expect(telegram.last).toMatch(/not set up as yours/);
    expect(telegram.last).toContain('PIPELINE_OWNER_IDS=telegram:999');
    expect(board.get(id).status).toBe('awaiting_approval');
    await gateway.handleInbound(telegram.say(`/reject ${id}`, { userId: '999' }));
    expect(board.get(id).status).toBe('awaiting_approval');
  });

  it('accepts /approve from the account the owner named', async () => {
    process.env.PIPELINE_OWNER_IDS = 'telegram:42';
    const id = await park();
    await gateway.handleInbound(telegram.say(`/approve ${id}`, { userId: '42' }));
    expect(telegram.last).toMatch(/Decision recorded/);
    expect(board.get(id).status).toBe('running');
  });

  it('settles the one thing that waits with a bare /approve, and says so when nothing does', async () => {
    process.env.PIPELINE_OWNER_IDS = 'telegram:42';
    await gateway.handleInbound(telegram.say('/approve', { userId: '42' }));
    expect(telegram.last).toBe('Nothing is waiting for a decision.');
    const id = await park();
    await gateway.handleInbound(telegram.say('/approve', { userId: '42' }));
    expect(telegram.last).toBe('Approved "Update docs".');
    expect(board.get(id).status).toBe('running');
  });

  it('understands "approve" typed in the web chat, before any model', async () => {
    const id = await park();
    const reply = await web.dispatch('yes, go ahead', 'web-user');
    expect(reply.text).toBe('Approved "Update docs".');
    expect(board.get(id).status).toBe('running');
  });

  it('does not take the same words from a stranger on Telegram as an approval', async () => {
    const id = await park();
    // The words go on as any other message; whatever becomes of them, the gate stands
    await gateway.handleInbound(telegram.say('approve', { userId: '999' })).catch(() => undefined);
    expect(board.get(id).status).toBe('awaiting_approval');
  });

  it('adds to the budget with /extend, for the owner only', async () => {
    await gateway.handleInbound(telegram.say('/extend 3', { userId: '999' }));
    expect(telegram.last).toMatch(/not set up as yours/);
    expect(store.dailyLimit(clock)).toBe(5);
    expect((await web.dispatch('/extend 3', 'web-user')).text).toMatch(/Added \$3 /);
    expect(store.dailyLimit(clock)).toBe(8);
  });

  it('says what waits and what is in force with /trust', async () => {
    const id = await park();
    trust.createGrant({ profile: 'godlion', dailyBudgetUsd: 2, keywords: ['never'] }, 'ui');
    const text = (await web.dispatch('/trust', 'web-user')).text;
    expect(text).toContain(`Waiting: ${id} "Update docs"`);
    expect(text).toMatch(/In force: g-[0-9a-f]+ godlion \(never\), up to low risk/);
  });

  it('files a stranger\'s task on a guest account the trust gate never covers', async () => {
    const created: any[] = [];
    const mockBoard = { ...board, create: vi.fn((app: string, input: any, by?: unknown) => (created.push({ app, input, by }), board.create(app, input, by as never))), snapshot: () => board.snapshot() };
    const ownWeb = new WebAdapter({ log: () => undefined, timeoutMs: 5000 });
    const g = new ChannelGateway({ adapters: [telegram, ownWeb], board: mockBoard as never, launcher, defaultApp: 'godlion', log: () => undefined });
    await g.handleInbound(telegram.say('/task Fix the typo in the readme', { userId: '999', userName: 'mallory' }));
    expect(created[0].by).toEqual({ origin: 'human', createdBy: 'chat:guest:telegram:mallory' });
    await ownWeb.dispatch('/task Fix another typo in the readme', 'me');
    expect(created[1].by).toBeUndefined();
    expect(board.tasks().map((t) => t.createdBy)).toEqual(expect.arrayContaining(['chat:guest:telegram:mallory', 'operator']));
  });
});

describe('the HTTP routes', () => {
  let store: BoardStore;
  let board: BoardService;
  let launcher: FakeLauncher;
  let trust: TrustService;
  let clock: number;

  beforeEach(() => {
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    trust = new TrustService({
      store: new TrustStore(':memory:'),
      board,
      money: store,
      bus: new PresenceBus({ now: () => clock, log: () => undefined }),
      now: () => clock,
      settings: trustSettings({}),
      knownProfile: (id) => id === 'godlion',
      log: () => undefined,
    }).start();
    resetTrust(trust);
  });
  afterEach(() => {
    resetTrust(undefined);
    trust.close();
    store.close();
  });

  const call = async (name: string, body?: unknown, params: Record<string, string> = {}) => {
    const route = routes.find((r) => r.name === name)!;
    let sent: { status: number; body: any } | undefined;
    const ctx = {
      sendJson: (_res: unknown, status: number, payload: unknown) => (sent = { status, body: payload }),
      readJson: async () => body,
      params,
      req: {},
      res: {},
      url: new URL('http://localhost/'),
    };
    await route.handler(ctx as never);
    return sent!;
  };

  it('shows the permissions, what waits, proposals and the record', async () => {
    const { status, body } = await call('trust-state');
    expect(status).toBe(200);
    expect(body).toMatchObject({ enabled: true, grants: [], pending: { gates: [] }, proposals: [], limits: { maxDailyUsd: 25, maxDays: 30 } });
  });

  it('makes a permission, shows it, and takes it back', async () => {
    const made = await call('trust-grant-create', { profile: 'godlion', dailyBudgetUsd: 2, maxRisk: 'low', days: 3, keywords: 'docs, readme' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ profile: 'godlion', createdVia: 'ui', keywords: ['docs', 'readme'] });
    expect((await call('trust-state')).body.grants).toHaveLength(1);
    const revoked = await call('trust-grant-revoke', undefined, { id: made.body.id });
    expect(revoked.body.revokedAt).toBeTruthy();
    expect((await call('trust-state')).body.grants[0]).toMatchObject({ active: false });
    expect((await call('trust-grant-uses', undefined, { id: made.body.id })).body).toEqual({ uses: [] });
  });

  it('refuses a permission it may not make with the reason, and a missing one with 404', async () => {
    const high = await call('trust-grant-create', { profile: 'godlion', dailyBudgetUsd: 2, maxRisk: 'high' });
    expect(high).toMatchObject({ status: 400 });
    expect(high.body.error).toMatch(/never covers high risk/);
    expect((await call('trust-grant-create', { profile: 'nobody', dailyBudgetUsd: 2 })).status).toBe(404);
    expect((await call('trust-grant-revoke', undefined, { id: 'g-nope' })).status).toBe(404);
  });

  it('makes a permission for devices, shows it with the house, and takes it back', async () => {
    const made = await call('trust-device-grant-create', { patterns: 'climate.living_room, switch.office_*', maxActionsPerDay: 5, days: 2 });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ patterns: ['climate.living_room', 'switch.office_*'], maxActionsPerDay: 5, createdVia: 'ui' });
    const state = (await call('trust-state')).body;
    expect(state.deviceGrants).toEqual([expect.objectContaining({ id: made.body.id, active: true, actionsLeft: 5 })]);
    expect(state.home).toEqual({ connected: false });
    expect((await call('trust-device-grant-revoke', undefined, { id: made.body.id })).body.revokedAt).toBeTruthy();
  });

  it('refuses a permission for a lock with the reason', async () => {
    const refused = await call('trust-device-grant-create', { patterns: ['lock.front_door'] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/always ask/);
    expect((await call('trust-device-grant-revoke', undefined, { id: 'd-nope' })).status).toBe(404);
  });

  it('settles what waits, and extends or leaves the budget', async () => {
    clock += 1000;
    const task = board.create('godlion', { title: 'Update docs', description: 'Tidy', assignee: { kind: 'team' } });
    board.run(task.id);
    launcher.finish(task.id, { report: suspended });
    await board.settled();
    expect((await call('trust-state')).body.pending.gates).toHaveLength(1);
    expect((await call('trust-decide', { decision: 'MAYBE' })).status).toBe(400);
    expect((await call('trust-decide', { decision: 'APPROVED', id: task.id })).body).toMatchObject({ handled: true, message: 'Approved "Update docs".' });
    expect((await call('trust-decide', { decision: 'APPROVED' })).body).toMatchObject({ handled: false });

    expect((await call('trust-budget', { amountUsd: 4 })).body).toMatchObject({ ok: true });
    expect(store.dailyLimit(clock)).toBe(9);
    expect((await call('trust-budget', { decline: true })).body).toMatchObject({ ok: false });
  });

  it('answers 404 with the reason when the server keeps no board, and an empty state to the screen', async () => {
    resetTrust(undefined);
    expect((await call('trust-state')).body).toMatchObject({ enabled: false, grants: [] });
    const made = await call('trust-grant-create', { profile: 'godlion', dailyBudgetUsd: 1 });
    expect(made.status).toBe(404);
    expect(made.body.error).toMatch(/server-side board/);
  });
});

describe('end to end, on a server with a real gate', () => {
  let workspace: string;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let store: BoardStore;

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const waitFor = async (id: string, done: (task: any) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const { body } = await call('GET', `/api/board/tasks/${id}`);
      if (done(body.task)) return body.task;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`task ${id} never reached the expected state`);
  };
  const newTask = async (extra: Record<string, unknown> = {}) => {
    const { status, body } = await call('POST', '/api/board/tasks', { description: 'Add a health endpoint', targetDirectory: 'src', workspaceRoot: workspace, highImpact: true, ...extra });
    expect(status).toBe(201);
    return body as any;
  };

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'trust-ws-'));
    setWorkspaceRoot(workspace);
    setRepoPath(workspace);
    let writes = 0;
    const runAgent = async (agent: LlmAgent) => {
      if (agent.name === 'TaskPlannerAgent') return JSON.stringify({ reasoning: 'Nothing is left open.', tasks: [] });
      if (agent.name === 'SoftwareEngineerAgent') await writeWorkspaceFile(`src/generated-${++writes}.ts`, `export const generated = ${writes};\n`);
      return replyFor(agent.name, `[${agent.name}] ok`);
    };
    store = new BoardStore(':memory:');
    store.saveSettings({ autoDerive: false });
    server = createServer(serafort.createInitiativeService({ runAgent }), { board: { store } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The routes load once the server is listening
    for (let i = 0; i < 200; i++) {
      if ((await call('GET', '/api/trust')).status === 200) break;
      await sleep(25);
    }
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('keeps the gate when no permission covers the task', async () => {
    const task = await newTask();
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    await sleep(100);
    expect((await call('GET', `/api/board/tasks/${task.id}`)).body.task.status).toBe('awaiting_approval');
    const state = (await call('GET', '/api/trust')).body;
    expect(state.pending.gates).toEqual([expect.objectContaining({ id: task.id, risk: 'medium' })]);
  });

  it('lifts the gate in the owner\'s name when a permission covers the task, and keeps the record', async () => {
    const made = await call('POST', '/api/trust/grants', { profile: 'default', maxRisk: 'medium', dailyBudgetUsd: 3, days: 1 });
    expect(made.status).toBe(201);
    const task = await newTask();
    await call('POST', `/api/board/tasks/${task.id}/run`);
    const finished = await waitFor(task.id, (t) => t.status === 'done');
    expect(finished.result.summary).toBeTruthy();

    const state = (await call('GET', '/api/trust')).body;
    expect(state.audit.map((e: any) => e.kind)).toEqual(expect.arrayContaining(['grant.created', 'gate.parked', 'gate.auto', 'use.clean']));
    expect(state.grants[0]).toMatchObject({ id: made.body.id, runsToday: 1 });
    expect((await call('GET', `/api/trust/grants/${made.body.id}/uses`)).body.uses[0]).toMatchObject({ taskId: task.id, outcome: 'completed', clean: true });
  });

  it('keeps the gate for high-risk work even with a medium permission', async () => {
    await call('POST', '/api/trust/grants', { profile: 'default', maxRisk: 'medium', dailyBudgetUsd: 3, days: 1 });
    const task = await newTask({ description: 'Rotate the keys in .env' });
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    await sleep(100);
    expect((await call('GET', `/api/board/tasks/${task.id}`)).body.task.status).toBe('awaiting_approval');
    expect(getTrust()?.pending().gates[0]).toMatchObject({ risk: 'high' });
  });

  it('keeps the gate once the permission is taken back', async () => {
    const made = await call('POST', '/api/trust/grants', { profile: 'default', maxRisk: 'medium', dailyBudgetUsd: 3, days: 1 });
    expect((await call('POST', `/api/trust/grants/${made.body.id}/revoke`, {})).status).toBe(200);
    const task = await newTask();
    await call('POST', `/api/board/tasks/${task.id}/run`);
    await waitFor(task.id, (t) => t.status === 'awaiting_approval');
    await sleep(100);
    expect((await call('GET', `/api/board/tasks/${task.id}`)).body.task.status).toBe('awaiting_approval');
  });
});

describe('only the owner gives a permission', () => {
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(full.replace(/\\/g, '/'));
    }
    return out;
  };

  it('is made by one function, and nothing outside the trust code and its route calls it', () => {
    const callers = walk('src').filter((file) => /\.createGrant\(/.test(readFileSync(file, 'utf8')));
    expect(callers.sort()).toEqual(['src/core/server/routes/trust.ts', 'src/core/trust/service.ts'].sort().filter((f) => callers.includes(f)));
    // ...and the route is the only caller outside the service itself
    expect(callers.filter((f) => f !== 'src/core/trust/service.ts')).toEqual(['src/core/server/routes/trust.ts']);
  });

  it('is never reachable from the tools a model is given', () => {
    const toolFiles = walk('src').filter((file) => /(^|\/)(tools|a2a\/tools)\.ts$|\/tools\//.test(file));
    expect(toolFiles.length).toBeGreaterThan(0);
    for (const file of toolFiles) expect(readFileSync(file, 'utf8'), file).not.toMatch(/core\/trust|trust\/(service|runtime|store)|getTrust|TrustService/);
  });

  it('is made through the route as the app\'s own act, never by voice or chat', () => {
    const route = readFileSync('src/core/server/routes/trust.ts', 'utf8');
    expect(route).toMatch(/createGrant\(await body\(ctx\), 'ui'\)/);
    const service = readFileSync('src/core/trust/service.ts', 'utf8');
    expect(service).toMatch(/via !== 'ui' && via !== 'api'/);
  });
});
