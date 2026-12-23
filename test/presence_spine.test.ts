import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import WebSocket from 'ws';
import { PresenceBus, CHATTER_KINDS, resetPresenceBus, type PresenceEvent } from '../src/core/presence/bus.js';
import { announceRunEvent, announceA2ATask, observeRoutines } from '../src/core/presence/announce.js';
import { SituationModel, salienceOf } from '../src/core/presence/situation.js';
import { GraphFreshness } from '../src/core/presence/graph_freshness.js';
import { WorkspaceWatcher, isWatchedPath } from '../src/core/presence/workspace_watch.js';
import { presenceSettings, startPresence, type PresenceRuntime } from '../src/core/presence/runtime.js';
import { attachPresenceSocket, PRESENCE_WS_PATH, type PresenceSocket } from '../src/core/presence/ws.js';
import { TaskLedger } from '../src/core/a2a/task_ledger.js';
import { Scheduler, ScheduleStore, type ScheduleLauncher } from '../src/core/scheduler/index.js';
import { LOCAL_HOST, isLocalRequest } from '../src/core/server/local_origin.js';
import type { Routines } from '../src/core/entity/routine_policy.js';

/**
 * Phase 0 of Seraph's presence: the event spine. Everything that happens is announced on one bus (runs and their steps, board
 * outcomes, alerts, delegated tasks, schedule firings, routine outcomes, file changes) and one WebSocket carries it to a page.
 */

const settled = (taskId: string, outcome = 'failed'): PresenceEvent => ({
  kind: 'task.settled',
  taskId,
  title: `Task ${taskId}`,
  app: 'software-engineering',
  outcome,
  trigger: 'human',
  transient: false,
});

const step = (n: number): PresenceEvent => ({ kind: 'run.event', initiativeId: 'i-1', type: 'node', name: `step ${n}`, status: 'started', summary: '' });

afterEach(() => {
  vi.useRealTimers();
  resetPresenceBus(undefined);
});

describe('the bus keeps chatter apart', () => {
  it('a busy run cannot push out the events that matter', () => {
    const bus = new PresenceBus({ keep: 3, keepChatter: 2 });
    bus.publish(settled('a'));
    for (let i = 0; i < 10; i++) bus.publish(step(i));
    bus.publish(settled('b'));
    const kept = bus.since();
    expect(kept.filter((e) => e.kind === 'task.settled').map((e: any) => e.taskId)).toEqual(['a', 'b']);
    expect(kept.filter((e) => e.kind === 'run.event')).toHaveLength(2);
    // still in the order they happened
    expect(kept.map((e) => e.seq)).toEqual([...kept.map((e) => e.seq)].sort((a, b) => a - b));
    expect(bus.since(0, new Set(['task.settled']))).toHaveLength(2);
  });

  it('knows which kinds are chatter', () => {
    expect([...CHATTER_KINDS].sort()).toEqual([
      'a2a.task',
      'home.state',
      'run.event',
      'slm.dispatch',
      'slm.model_state',
      'workspace.changed',
    ]);
  });
});

describe('announcing what runs do', () => {
  it('announces the steps worth following live, and not the rest', () => {
    const bus = new PresenceBus();
    resetPresenceBus(bus);
    announceRunEvent('i-1', 'node', { name: 'architect', kind: 'agent', status: 'started' });
    announceRunEvent('i-1', 'node', { name: 'architect', kind: 'agent', status: 'failed', summary: 'timed out' });
    announceRunEvent('i-1', 'tool_result', { agent: 'engineer', tool: 'bash', ok: true, ms: 3, detail: 'fine' });
    announceRunEvent('i-1', 'tool_result', { agent: 'engineer', tool: 'bash', ok: false, ms: 3, detail: 'exit 1' });
    announceRunEvent('i-1', 'log', { level: 'info', component: 'Backend', message: 'routine' });
    announceRunEvent('i-1', 'log', { level: 'security', component: 'Guard', message: 'blocked rm -rf' });
    announceRunEvent('i-1', 'thought', { text: 'hmm' });
    announceRunEvent('i-1', 'result', { status: 'done' });
    announceRunEvent('i-1', 'node', null);
    const steps = bus.since().map((e: any) => `${e.name}|${e.status}`);
    expect(steps).toEqual(['architect|started', 'architect|failed', 'engineer: bash|failed', 'Guard|security']);
  });

  it('keeps secrets out of what it announces', () => {
    const bus = new PresenceBus();
    resetPresenceBus(bus);
    announceRunEvent('i-1', 'log', { level: 'error', component: 'Backend', message: 'call failed, api_key=sk-abcdefghijklmnopqrstuvwxyz0123456789' });
    expect((bus.since()[0] as any).summary).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
  });
});

describe('the delegated-task ledger', () => {
  it('tells listeners when a task is created and whenever its state changes', () => {
    const ledger = new TaskLedger(':memory:');
    const seen: string[] = [];
    const off = ledger.onChange((t) => void seen.push(`${t.task_id}:${t.state}`));
    ledger.create({ task_id: 't1:1', trace_id: 't1', recipient: 'accounting', kind: 'task', payload: { instruction: 'Reconcile the ledger' } } as any);
    ledger.markRunning('t1:1');
    ledger.complete('t1:1', { kind: 'result', task_id: 't1:1', trace_id: 't1', payload: { summary: 'done', output: {} } } as any);
    ledger.setState('t1:1', 'interrupted');
    off();
    ledger.setState('t1:1', 'failed');
    expect(seen).toEqual(['t1:1:queued', 't1:1:running', 't1:1:succeeded', 't1:1:interrupted']);
    ledger.close();
  });

  it('a listener that throws does not break the ledger, and the bus gets the change', () => {
    const bus = new PresenceBus();
    resetPresenceBus(bus);
    const ledger = new TaskLedger(':memory:');
    ledger.onChange(() => {
      throw new Error('boom');
    });
    ledger.onChange(announceA2ATask);
    expect(() => ledger.create({ task_id: 't2:1', trace_id: 't2', recipient: 'research-and-writing', kind: 'task', payload: { instruction: 'x' } } as any, true)).not.toThrow();
    expect(bus.since()[0]).toMatchObject({ kind: 'a2a.task', taskId: 't2:1', recipient: 'research-and-writing', state: 'queued', background: true });
    ledger.close();
  });
});

describe('the scheduler announces its firings', () => {
  const launcher = (outcome: () => Promise<{ status: string; summary?: string }>): ScheduleLauncher => ({
    defaultApp: () => 'godlion',
    validate: () => undefined,
    launch: () => outcome(),
    isActive: () => false,
  });

  it('says when a firing starts and how it ended, and when a schedule switches itself off', async () => {
    let clock = Date.parse('2026-10-05T08:00:00Z');
    const events: string[] = [];
    let fail = false;
    const scheduler = new Scheduler({
      store: new ScheduleStore(':memory:'),
      launcher: launcher(async () => {
        if (fail) throw new Error('model is down');
        return { status: 'EXECUTED_SUCCESSFULLY', summary: 'ok' };
      }),
      now: () => clock,
      maxConsecutiveFailures: 2,
      log: () => undefined,
    });
    scheduler.onEvent((e) => void events.push(`${e.state}${e.disabled ? '+off' : ''}`));
    scheduler.onEvent(() => {
      throw new Error('a listener that fails changes nothing');
    });
    scheduler.create({ name: 'Nightly', schedule: { kind: 'interval', every: '1h' }, initiative: { title: 'Report', description: 'x' } });

    const fire = async () => {
      clock += 60 * 60_000;
      await scheduler.tick();
      await scheduler.settled();
    };
    await fire();
    fail = true;
    await fire();
    await fire();
    expect(events).toEqual(['fired', 'completed', 'fired', 'failed', 'fired', 'failed+off']);
  });
});

describe('routines', () => {
  const record = (extra: Record<string, unknown> = {}) => ({ lastExecutedAt: null, status: 'idle', ...extra });
  const routines = (patch: Record<string, unknown>): Routines => ({ dream: record(), patrol: record(), reflect: record(), ideate: record(), orient: record(), ...patch }) as Routines;

  it('announces the routine that ended between two saves, once', () => {
    const bus = new PresenceBus();
    resetPresenceBus(bus);
    const saved: Routines[] = [];
    const store = observeRoutines({ load: () => ({ dream: record({ lastExecutedAt: 100, status: 'completed' }) as any }), save: (r) => void saved.push(r) });
    store.load();
    store.save(routines({ dream: record({ lastExecutedAt: 100, status: 'completed' }) })); // nothing new
    store.save(routines({ patrol: record({ lastExecutedAt: 200, status: 'completed', summary: 'all quiet' }) }));
    store.save(routines({ patrol: record({ lastExecutedAt: 200, status: 'completed', summary: 'all quiet' }) })); // the same run again
    store.save(routines({ reflect: record({ lastExecutedAt: 300, status: 'failed', error: 'model timed out', consecutiveFailures: 2 }) }));
    expect(saved).toHaveLength(4);
    expect(bus.since()).toMatchObject([
      { kind: 'routine.settled', name: 'patrol', ok: true, summary: 'all quiet' },
      { kind: 'routine.settled', name: 'reflect', ok: false, error: 'model timed out', failuresInRow: 2 },
    ]);
  });
});

describe('the situation model leaves chatter out of the picture', () => {
  it('scores chatter 0 and does not keep it', () => {
    const bus = new PresenceBus();
    const situation = new SituationModel({ bus }).start();
    bus.publish(step(1));
    bus.publish({ kind: 'workspace.changed', workspace: '/ws', files: 3, sample: ['a.ts'] });
    bus.publish({ kind: 'a2a.task', taskId: 't', traceId: 't', recipient: 'x', state: 'running', background: false });
    expect(situation.recent()).toEqual([]);
    bus.publish({ kind: 'a2a.task', taskId: 't', traceId: 't', recipient: 'x', state: 'succeeded', background: true });
    expect(situation.recent()).toHaveLength(1);
  });

  it('a schedule switching itself off is news; a routine that failed is a line in the picture', () => {
    const at = (e: PresenceEvent) => ({ ...e, seq: 1, at: 0 }) as any;
    expect(salienceOf(at({ kind: 'schedule.event', scheduleId: 's', name: 'N', state: 'failed', disabled: true }))).toBeGreaterThanOrEqual(0.6);
    expect(salienceOf(at({ kind: 'schedule.event', scheduleId: 's', name: 'N', state: 'failed' }))).toBeLessThan(0.6);
    expect(salienceOf(at({ kind: 'routine.settled', name: 'dream', ok: false, error: 'x', failuresInRow: 1 }))).toBeGreaterThanOrEqual(0.3);
  });
});

describe('the workspace watcher', () => {
  it('ignores the folders and files that change constantly', () => {
    expect(isWatchedPath('src/app.ts')).toBe(true);
    expect(isWatchedPath('README.md')).toBe(true);
    for (const ignored of ['node_modules/x/index.js', '.git/HEAD', 'graphify-out/graph.json', 'db/chat.db', 'dist/app.js', 'run.log', 'a/b.swp', 'x.db-wal', '']) {
      expect(isWatchedPath(ignored), ignored).toBe(false);
    }
    expect(isWatchedPath('packages\\core\\node_modules\\y.js')).toBe(false);
  });

  it('reports a burst once, after it has been quiet, and again if it never goes quiet', () => {
    vi.useFakeTimers();
    const bus = new PresenceBus();
    const watcher = new WorkspaceWatcher({ bus, roots: () => [], debounceMs: 1000, maxWaitMs: 5000, log: () => undefined });
    for (const f of ['a.ts', 'b.ts', 'a.ts', 'node_modules/z.js']) watcher.touch('/ws', f);
    vi.advanceTimersByTime(900);
    expect(bus.since()).toHaveLength(0);
    watcher.touch('/ws', 'c.ts'); // not quiet yet
    vi.advanceTimersByTime(900);
    expect(bus.since()).toHaveLength(0);
    vi.advanceTimersByTime(200);
    expect(bus.since()).toMatchObject([{ kind: 'workspace.changed', workspace: '/ws', files: 3, sample: ['a.ts', 'b.ts', 'c.ts'] }]);

    // A burst that never pauses is still reported
    for (let t = 0; t < 8; t++) {
      watcher.touch('/ws', `f${t}.ts`);
      vi.advanceTimersByTime(800);
    }
    expect(bus.since().filter((e) => e.kind === 'workspace.changed').length).toBeGreaterThanOrEqual(2);
    watcher.stop();
  });

  it('sees a real file change in a real folder', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'presence-watch-'));
    const bus = new PresenceBus();
    const watcher = new WorkspaceWatcher({ bus, roots: () => [dir], debounceMs: 50, log: () => undefined });
    try {
      expect(watcher.start()).toBe(1);
      await fs.mkdir(path.join(dir, 'src'));
      await fs.writeFile(path.join(dir, 'src', 'main.ts'), 'export {}');
      await fs.mkdir(path.join(dir, 'node_modules'));
      await fs.writeFile(path.join(dir, 'node_modules', 'ignored.js'), '');
      await vi.waitFor(() => expect(bus.since().length).toBeGreaterThan(0), { timeout: 3000 });
      const paths = bus.since().flatMap((e: any) => e.sample as string[]);
      expect(paths.some((p) => p.endsWith('main.ts'))).toBe(true);
      expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
    } finally {
      watcher.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a workspace that cannot be watched is reported, not fatal', () => {
    const logged: string[] = [];
    const watcher = new WorkspaceWatcher({
      bus: new PresenceBus(),
      roots: () => ['/nowhere'],
      watch: (() => {
        throw new Error('ENOENT');
      }) as any,
      log: (_l, m) => void logged.push(m),
    });
    expect(watcher.start()).toBe(0);
    expect(logged[0]).toMatch(/cannot watch.*ENOENT/);
  });
});

describe('the code graph follows file changes from anyone', () => {
  it('refreshes the graph of a watched workspace once its files stop changing', async () => {
    vi.useFakeTimers();
    const bus = new PresenceBus();
    const calls: string[] = [];
    const graph = new GraphFreshness({ bus, debounceMs: 20_000, hasGraph: () => true, exec: async (_c, _a, { cwd }) => (calls.push(cwd), 'ok'), log: () => undefined }).start();
    bus.publish({ kind: 'workspace.changed', workspace: '/ws', files: 2, sample: ['a.ts'] });
    await vi.advanceTimersByTimeAsync(15_000);
    bus.publish({ kind: 'workspace.changed', workspace: '/ws', files: 1, sample: ['b.ts'] });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(6_000);
    await graph.idle();
    expect(calls).toEqual(['/ws']);
    await graph.stop();
  });
});

describe('startPresence on a scheduler and a watch', () => {
  it('turns schedule events into bus events and watches the workspace when asked', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'presence-rt-'));
    let emit: ((e: any) => void) | undefined;
    const presence = startPresence({
      bus: new PresenceBus(),
      scheduler: { onEvent: (l) => ((emit = l), () => undefined) },
      watchRoots: () => [dir],
      settings: { ...presenceSettings({}), liveGraphRefresh: false, codebaseWatch: false, watchWorkspace: true, watchDebounceMs: 30 },
      log: () => undefined,
    });
    try {
      emit!({ scheduleId: 's1', name: 'Nightly', state: 'failed', detail: 'model is down', disabled: true });
      expect(presence.bus.since()).toMatchObject([{ kind: 'schedule.event', scheduleId: 's1', state: 'failed', disabled: true }]);
      expect(presence.watcher?.watching).toHaveLength(1);
      await fs.writeFile(path.join(dir, 'x.ts'), 'x');
      await vi.waitFor(() => expect(presence.bus.since().some((e) => e.kind === 'workspace.changed')).toBe(true), { timeout: 3000 });
    } finally {
      await presence.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
    expect(presence.watcher?.watching).toEqual([]);
  });

  it('reads the watch settings', () => {
    expect(presenceSettings({})).toMatchObject({ watchWorkspace: false, watchDebounceMs: 2000 });
    expect(presenceSettings({ PIPELINE_PRESENCE_WATCH: '1', PIPELINE_PRESENCE_WATCH_DEBOUNCE_MS: '500' })).toMatchObject({ watchWorkspace: true, watchDebounceMs: 500 });
  });
});

describe('the local-request rule', () => {
  it('is the one the HTTP API applies', () => {
    expect(LOCAL_HOST.test('localhost:8787')).toBe(true);
    expect(isLocalRequest({ host: '127.0.0.1:8787' })).toBe(true);
    expect(isLocalRequest({ host: '127.0.0.1:8787', origin: 'http://localhost:5173' })).toBe(true);
    expect(isLocalRequest({ host: '127.0.0.1:8787', origin: 'https://evil.example' })).toBe(false);
    expect(isLocalRequest({ host: 'rebind.evil.example:8787' })).toBe(false);
    expect(isLocalRequest({})).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The WebSocket
// ---------------------------------------------------------------------------------------------------------------------------------

describe('the presence WebSocket', () => {
  let server: http.Server | undefined;
  let socket: PresenceSocket | undefined;
  let presence: PresenceRuntime | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    socket?.close();
    await presence?.stop();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = socket = presence = undefined;
  });

  async function start(options: { auth?: (headers: http.IncomingHttpHeaders) => Promise<unknown>; withRuntime?: boolean } = {}) {
    presence =
      options.withRuntime === false
        ? undefined
        : startPresence({ bus: new PresenceBus(), settings: { ...presenceSettings({}), coalesceMs: 0, liveGraphRefresh: false }, log: () => undefined });
    server = http.createServer((_req, res) => res.end('ok'));
    socket = attachPresenceSocket(server, {
      runtime: () => presence,
      ...(options.auth && { authenticate: { authenticate: options.auth as any } }),
      heartbeatMs: 60_000,
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  interface Client {
    ws: WebSocket;
    inbox: any[];
    send(message: unknown): void;
    until(predicate: (m: any) => boolean): Promise<any>;
  }

  function connect(port: number, options: { headers?: Record<string, string>; query?: string; path?: string } = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? PRESENCE_WS_PATH}${options.query ?? ''}`, { headers: options.headers ?? { 'x-pipeline-client': 'ui' } });
      sockets.push(ws);
      const inbox: any[] = [];
      ws.on('message', (data, isBinary) => !isBinary && inbox.push(JSON.parse(String(data))));
      const client: Client = {
        ws,
        inbox,
        send: (m) => ws.send(JSON.stringify(m)),
        until: (predicate) => vi.waitFor(() => (inbox.find(predicate) ?? Promise.reject(new Error('not yet'))) as any, { timeout: 3000, interval: 10 }) as Promise<any>,
      };
      ws.once('open', () => resolve(client));
      ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error(`refused ${res.statusCode}`), { status: res.statusCode })));
      ws.once('error', reject);
    });
  }

  const refusedWith = async (promise: Promise<unknown>) => (await promise.then(() => ({ status: 0 }), (e) => e)).status;

  it('greets, and sends the default feed without anyone asking: events and notices, but not chatter', async () => {
    const port = await start();
    const client = await connect(port);
    const hello = await client.until((m) => m.type === 'hello');
    expect(hello).toMatchObject({ protocol: 1, lastSeq: 0, unread: 0 });
    await client.until((m) => m.type === 'subscribed');

    presence!.bus.publish(step(1));
    presence!.bus.publish(settled('t-1'));
    const event = await client.until((m) => m.type === 'event' && m.event.kind === 'task.settled');
    expect(event.event).toMatchObject({ taskId: 't-1', seq: 2 });
    const notice = await client.until((m) => m.type === 'notice');
    expect(notice.notice.text).toContain('t-1');
    expect(client.inbox.some((m) => m.type === 'event' && m.event.kind === 'run.event')).toBe(false);
    expect(socket!.clients).toBe(1);
  });

  it('sends chatter to a page that asks for it, and replays what it missed', async () => {
    const port = await start();
    presence!.bus.publish(settled('old-1', 'completed'));
    presence!.bus.publish(step(1));
    presence!.bus.publish(step(2));
    const client = await connect(port);
    client.send({ type: 'subscribe', kinds: ['run.event'], since: 1, notices: false });
    await client.until((m) => m.type === 'subscribed' && m.kinds[0] === 'run.event');
    const replayedEvents = () => client.inbox.filter((m) => m.type === 'event' && m.replay);
    await vi.waitFor(() => expect(replayedEvents()).toHaveLength(2));
    expect(replayedEvents().map((m) => m.event.name)).toEqual(['step 1', 'step 2']);

    presence!.bus.publish(step(3));
    presence!.bus.publish(settled('t-9')); // not asked for
    const live = await client.until((m) => m.type === 'event' && m.event.name === 'step 3');
    expect(live.replay).toBeUndefined();
    expect(client.inbox.some((m) => m.type === 'event' && m.event.kind === 'task.settled' && !m.replay)).toBe(false);
    expect(client.inbox.some((m) => m.type === 'notice' && !m.replay)).toBe(false);
  });

  it('replays unread notices to a page that connects later, and marks them read on request', async () => {
    const port = await start();
    presence!.bus.publish(settled('t-1'));
    await vi.waitFor(() => expect(presence!.notifier.unread).toBe(1));
    const client = await connect(port);
    const replayed = await client.until((m) => m.type === 'notice' && m.replay);
    client.send({ type: 'read', ids: [replayed.notice.id] });
    expect(await client.until((m) => m.type === 'read')).toEqual({ type: 'read', changed: 1, unread: 0 });
    client.send({ type: 'ping' });
    await client.until((m) => m.type === 'pong');
  });

  it('answers a message it does not understand, and refuses binary frames', async () => {
    const port = await start();
    const client = await connect(port);
    client.ws.send('not json');
    await client.until((m) => m.type === 'error');
    client.send({ type: 'launch-missiles' });
    await client.until((m) => m.type === 'error' && /Unknown message type/.test(m.message));

    const closed = new Promise<number>((resolve) => client.ws.once('close', (code) => resolve(code)));
    client.ws.send(Buffer.from([1, 2, 3]));
    expect(await closed).toBe(1003);
  });

  it('applies the HTTP API rules: this machine only, a page or the UI header, the token', async () => {
    const port = await start({ auth: async (headers) => (headers['x-pipeline-token'] === 'sekret-token-0123456789' ? { kind: 'token' } : undefined) });
    const token = 'sekret-token-0123456789';
    const ui = { 'x-pipeline-client': 'ui' };
    expect(await refusedWith(connect(port, { headers: ui }))).toBe(401);
    expect(await refusedWith(connect(port, { headers: { ...ui, 'x-pipeline-token': 'wrong-wrong-wrong-wrong' } }))).toBe(401);
    expect(await refusedWith(connect(port, { headers: { 'x-pipeline-token': token } }))).toBe(403); // no page, no UI header
    expect(await refusedWith(connect(port, { headers: { origin: 'https://evil.example', 'x-pipeline-token': token } }))).toBe(403);
    expect(await refusedWith(connect(port, { headers: { ...ui, 'x-pipeline-token': token }, path: '/api/other' }))).toBe(404);

    const byHeader = await connect(port, { headers: { ...ui, 'x-pipeline-token': token } });
    await byHeader.until((m) => m.type === 'hello');
    // A browser cannot set headers: its page sends the token in the address
    const byQuery = await connect(port, { headers: { origin: 'http://localhost:5173' }, query: `?token=${token}` });
    await byQuery.until((m) => m.type === 'hello');
    expect(socket!.clients).toBe(2);
  });

  it('is unavailable while the presence layer is off', async () => {
    const port = await start({ withRuntime: false });
    expect(await refusedWith(connect(port))).toBe(503);
  });

  it('limits how many pages may connect', async () => {
    presence = startPresence({ bus: new PresenceBus(), settings: { ...presenceSettings({}), liveGraphRefresh: false }, log: () => undefined });
    server = http.createServer();
    socket = attachPresenceSocket(server, { runtime: () => presence, maxClients: 2, heartbeatMs: 60_000 });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    await connect(port);
    await connect(port);
    expect(await refusedWith(connect(port))).toBe(503);
  });

  it('stops listening to the bus when a page leaves', async () => {
    const port = await start();
    const client = await connect(port);
    await client.until((m) => m.type === 'subscribed');
    const before = presence!.bus.subscribe(() => undefined); // count listeners by behaviour: publish must not throw once the page is gone
    before();
    client.ws.close();
    await vi.waitFor(() => expect(socket!.clients).toBe(0));
    expect(() => presence!.bus.publish(settled('after'))).not.toThrow();
  });
});
