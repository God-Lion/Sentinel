import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ActivityWatcher } from '../src/core/channels/activity.js';
import { buildSystemSnapshot, detectTopics, resetSnapshotSources, useSnapshotSources } from '../src/core/channels/system_snapshot.js';
import { PresenceBus, type PresenceEvent } from '../src/core/presence/bus.js';
import { SituationModel, describeEvent, salienceOf } from '../src/core/presence/situation.js';
import { PresenceNotifier, inQuietHours, parseQuietHours, renderNotice } from '../src/core/presence/notifier.js';
import { GraphFreshness } from '../src/core/presence/graph_freshness.js';
import { channelText, presenceSettings, startPresence, getPresence } from '../src/core/presence/runtime.js';
import { AST_REFRESHED_NS } from '../src/core/runtime/idle_dream.js';
import { routes } from '../src/core/server/routes/presence.js';

/**
 * Seraph's live awareness: events on the bus are scored and kept as a picture of what happened since the owner last spoke, the
 * notable ones are told unprompted (coalesced, deduplicated, rate-limited, quiet at night), and a run that changed files refreshes
 * its workspace's code graph without waiting for a quiet hour.
 */

let clock: number;
const now = () => clock;

const settled = (taskId: string, outcome: string, extra: Partial<Extract<PresenceEvent, { kind: 'task.settled' }>> = {}): PresenceEvent => ({
  kind: 'task.settled',
  taskId,
  title: `Task ${taskId}`,
  app: 'software-engineering',
  outcome,
  trigger: 'human',
  transient: false,
  ...extra,
});

const runFinished = (extra: Partial<Extract<PresenceEvent, { kind: 'run.finished' }>> = {}): PresenceEvent => ({
  kind: 'run.finished',
  initiativeId: 'init-1',
  profile: 'software-engineering',
  workspace: '/ws/a',
  status: 'EXECUTED_SUCCESSFULLY',
  filesChanged: 3,
  ...extra,
});

beforeEach(() => {
  clock = new Date(2026, 9, 7, 14, 0, 0).getTime();
});

afterEach(() => {
  vi.useRealTimers();
  resetSnapshotSources();
});

describe('PresenceBus', () => {
  it('numbers events, hands them to listeners and keeps the newest', () => {
    const bus = new PresenceBus({ now, keep: 2 });
    const heard: number[] = [];
    const off = bus.subscribe((e) => heard.push(e.seq));
    bus.publish(settled('a', 'completed'));
    bus.publish(settled('b', 'completed'));
    off();
    bus.publish(settled('c', 'completed'));
    expect(heard).toEqual([1, 2]);
    expect(bus.since().map((e) => e.seq)).toEqual([2, 3]);
    expect(bus.since(2).map((e) => e.seq)).toEqual([3]);
    expect(bus.lastSeq).toBe(3);
  });

  it('a listener that throws does not keep the others from hearing', () => {
    const bus = new PresenceBus({ now, log: () => undefined });
    const heard: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe((e) => heard.push(e.kind));
    expect(() => bus.publish(settled('a', 'failed'))).not.toThrow();
    expect(heard).toEqual(['task.settled']);
  });
});

describe('salience and description', () => {
  const at = (e: PresenceEvent) => ({ ...e, seq: 1, at: clock }) as any;

  it('ranks what the owner must act on above what merely finished', () => {
    const approval = salienceOf(at(settled('a', 'suspended')));
    const failure = salienceOf(at(settled('a', 'failed')));
    const mine = salienceOf(at(settled('a', 'completed')));
    const autopilot = salienceOf(at(settled('a', 'completed', { trigger: 'autopilot' })));
    const retrying = salienceOf(at(settled('a', 'failed', { trigger: 'autopilot', transient: true })));
    const critical = salienceOf(at({ kind: 'alert.raised', key: 'k', alertKind: 'x', severity: 'critical', title: 't', detail: '' }));
    expect(critical).toBeGreaterThan(approval);
    expect(approval).toBeGreaterThan(failure);
    expect(failure).toBeGreaterThan(mine);
    expect(mine).toBeGreaterThan(autopilot);
    expect(autopilot).toBeGreaterThan(retrying);
  });

  it('a run that is a board task is background: its board event speaks for it', () => {
    const e = at(runFinished({ status: 'FAILED_EXECUTION' }));
    expect(salienceOf(e, () => true)).toBeLessThan(0.3);
    expect(salienceOf(e, () => false)).toBeGreaterThanOrEqual(0.6);
    expect(salienceOf(at(runFinished({ status: 'SUSPENDED_AWAITING_APPROVAL' })))).toBeGreaterThan(0.8);
  });

  it('says what to do about a task waiting at the gate', () => {
    expect(describeEvent(at(settled('t-9', 'suspended')))).toContain('/approve t-9');
    expect(describeEvent(at(runFinished()))).toContain('3 file(s) changed');
  });
});

describe('SituationModel', () => {
  it('reports what happened since the owner last spoke, most notable first, latest per task', () => {
    const bus = new PresenceBus({ now });
    const activity = new ActivityWatcher(now);
    const situation = new SituationModel({ bus, activity, now }).start();

    bus.publish(settled('old', 'completed'));
    clock += 60_000;
    activity.touch('web'); // the owner speaks
    clock += 10 * 60_000; // ...and goes away
    bus.publish(settled('a', 'completed', { trigger: 'autopilot' }));
    clock += 1000;
    bus.publish(settled('b', 'running-ish'));
    clock += 1000;
    bus.publish(settled('a', 'failed'));
    clock += 1000;
    bus.publish(settled('c', 'suspended'));
    bus.publish({ kind: 'graph.refreshed', workspace: '/ws', summary: 'ok' });

    const unseen = situation.unseen();
    expect(unseen.map((s) => s.ref)).toEqual(['task:c', 'task:a']);
    expect(unseen[1].line).toContain('failed');
    expect(situation.hasNotableUnseen()).toBe(true);

    // The owner comes back: their new message must not hide what they missed
    clock += 60_000;
    activity.touch('web');
    expect(situation.unseen().map((s) => s.ref)).toEqual(['task:c', 'task:a']);
    const lines = situation.lines('brief');
    expect(lines[0]).toMatch(/2 thing\(s\) happened since you last spoke/);

    // Minutes later, a further message: those were told, so nothing is new
    clock += 5 * 60_000;
    activity.touch('web');
    clock += 5 * 60_000;
    activity.touch('web');
    expect(situation.unseen()).toEqual([]);
    expect(situation.lines('brief')[0]).toMatch(/^Nothing new since you last spoke/);
  });

  it('a click in the UI is not the owner speaking', () => {
    const bus = new PresenceBus({ now });
    const activity = new ActivityWatcher(now);
    const situation = new SituationModel({ bus, activity, now }).start();
    clock += 1000;
    bus.publish(settled('a', 'failed'));
    clock += 10 * 60_000;
    activity.touch('http');
    expect(situation.unseen()).toHaveLength(1);
  });
});

describe('PresenceNotifier', () => {
  const setup = (options: Partial<ConstructorParameters<typeof PresenceNotifier>[0]> = {}) => {
    vi.useFakeTimers({ now: clock });
    const bus = new PresenceBus();
    const situation = new SituationModel({ bus }).start();
    const delivered: string[] = [];
    const notifier = new PresenceNotifier({ situation, coalesceMs: 15_000, deliver: (n) => void delivered.push(n.text), ...options }).start();
    return { bus, notifier, delivered };
  };

  it('tells events that arrive close together as one notice, and leaves out what is not notable', async () => {
    const { bus, notifier, delivered } = setup();
    bus.publish(settled('a', 'failed'));
    bus.publish(settled('b', 'completed', { trigger: 'autopilot' })); // 0.5: below the threshold
    bus.publish(settled('c', 'suspended'));
    expect(notifier.list()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(15_000);
    const [notice] = notifier.list();
    expect(notice.items.map((i) => i.ref)).toEqual(['task:a', 'task:c']);
    expect(notice.text.split('\n')[0]).toBe('2 things you should know:');
    // Most notable first
    expect(notice.text.split('\n')[1]).toContain('waiting for your approval');
    expect(notice.severity).toBe('warning');
    expect(notifier.unread).toBe(1);
    expect(delivered).toHaveLength(1);
  });

  it('does not repeat the same thing within ten minutes, but does when its outcome changed', async () => {
    const { bus, notifier } = setup();
    bus.publish(settled('a', 'failed'));
    await vi.advanceTimersByTimeAsync(15_000);
    bus.publish(settled('a', 'failed'));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(notifier.list()).toHaveLength(1);
    bus.publish(settled('a', 'suspended'));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(notifier.list()).toHaveLength(2);
  });

  it('a critical alert goes out at once, even in the quiet hours', async () => {
    const { bus, notifier } = setup({ quiet: { start: 0, end: 1439 }, minuteOfDay: () => 600 });
    bus.publish({ kind: 'alert.raised', key: 'disk', alertKind: 'x', severity: 'critical', title: 'Disk full', detail: '' });
    await vi.advanceTimersByTimeAsync(0);
    expect(notifier.list()[0]?.severity).toBe('critical');
  });

  it('holds notices in the quiet hours and tells them together when they end', async () => {
    let minute = 23 * 60; // 23:00
    const { bus, notifier } = setup({ quiet: parseQuietHours('22:00-07:00'), minuteOfDay: () => minute });
    bus.publish(settled('a', 'failed'));
    await vi.advanceTimersByTimeAsync(15_000);
    bus.publish(settled('b', 'suspended'));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(notifier.list()).toHaveLength(0);
    expect(notifier.holding).toBe(2);
    minute = 7 * 60 + 1;
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(notifier.list()).toHaveLength(1);
    expect(notifier.list()[0].items).toHaveLength(2);
  });

  it('keeps to the hourly limit and tells what was held once the window allows', async () => {
    const { bus, notifier } = setup({ maxPerHour: 2, coalesceMs: 0 });
    for (const id of ['a', 'b', 'c']) {
      bus.publish(settled(id, 'failed'));
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(notifier.list()).toHaveLength(2);
    expect(notifier.holding).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(notifier.list()).toHaveLength(3);
  });

  it('marks notices read, one or all', async () => {
    const { bus, notifier } = setup({ coalesceMs: 0 });
    bus.publish(settled('a', 'failed'));
    await vi.advanceTimersByTimeAsync(1);
    bus.publish(settled('b', 'failed'));
    await vi.advanceTimersByTimeAsync(1);
    const [first] = notifier.list();
    expect(notifier.markRead([first.id])).toBe(1);
    expect(notifier.unread).toBe(1);
    expect(notifier.list({ unreadOnly: true })).toHaveLength(1);
    expect(notifier.markRead()).toBe(1);
    expect(notifier.unread).toBe(0);
  });
});

describe('quiet hours', () => {
  it('parses spans and handles one that wraps midnight', () => {
    const q = parseQuietHours('22:00-07:00')!;
    expect(inQuietHours(23 * 60, q)).toBe(true);
    expect(inQuietHours(6 * 60 + 59, q)).toBe(true);
    expect(inQuietHours(7 * 60, q)).toBe(false);
    expect(inQuietHours(12 * 60, parseQuietHours('12:00-13:00'))).toBe(true);
    expect(parseQuietHours('25:00-07:00')).toBeUndefined();
    expect(parseQuietHours('nonsense')).toBeUndefined();
    expect(parseQuietHours(undefined)).toBeUndefined();
  });
});

describe('GraphFreshness', () => {
  it('refreshes a changed workspace once after a burst of runs, and records it for the idle job', async () => {
    vi.useFakeTimers({ now: clock });
    const bus = new PresenceBus();
    const calls: string[] = [];
    const puts: Array<[string, string]> = [];
    const graph = new GraphFreshness({
      bus,
      debounceMs: 20_000,
      hasGraph: (ws) => ws === '/ws/a',
      exec: async (_cmd, args, { cwd }) => {
        calls.push(`${cwd}:${args.join(' ')}`);
        return 'graph updated';
      },
      store: { put: (ns, key) => void puts.push([ns, key]) },
      log: () => undefined,
    }).start();
    const refreshed: string[] = [];
    bus.subscribe((e) => e.kind === 'graph.refreshed' && refreshed.push(e.workspace));

    bus.publish(runFinished());
    await vi.advanceTimersByTimeAsync(10_000);
    bus.publish(runFinished());
    bus.publish(runFinished({ workspace: '/ws/no-graph' }));
    bus.publish(runFinished({ status: 'FAILED_EXECUTION' }));
    bus.publish(runFinished({ filesChanged: 0, workspace: '/ws/a' }));
    await vi.advanceTimersByTimeAsync(20_000);
    await graph.idle();

    expect(calls).toEqual(['/ws/a:update .']);
    expect(puts).toEqual([[AST_REFRESHED_NS, '/ws/a']]);
    expect(refreshed).toEqual(['/ws/a']);
    await graph.stop();
  });

  it('gives up on a workspace after three failures in a row, and says so once', async () => {
    vi.useFakeTimers({ now: clock });
    const bus = new PresenceBus();
    let calls = 0;
    const graph = new GraphFreshness({
      bus,
      debounceMs: 0,
      hasGraph: () => true,
      exec: async () => {
        calls++;
        throw new Error('graphify: command not found');
      },
      log: () => undefined,
    }).start();
    const failed: string[] = [];
    bus.subscribe((e) => e.kind === 'graph.refresh_failed' && failed.push(e.error));
    for (let i = 0; i < 5; i++) {
      bus.publish(runFinished());
      await vi.advanceTimersByTimeAsync(1);
      await graph.idle();
    }
    expect(calls).toBe(3);
    expect(failed).toHaveLength(1);
    await graph.stop();
  });
});

describe('startPresence', () => {
  it('publishes board outcomes and alerts, and sends notices to chat channels without the alerts', async () => {
    vi.useFakeTimers({ now: clock });
    let onSettled: ((e: any) => void) | undefined;
    let onAlert: ((r: any) => void) | undefined;
    const sent: string[] = [];
    const presence = startPresence({
      bus: new PresenceBus(),
      board: {
        onSettled: (l) => ((onSettled = l), () => undefined),
        get: (id: string) => ({ id, title: 'Fix the login page', app: 'software-engineering', note: 'tests failed' }) as any,
      },
      alerts: { addListener: (l) => ((onAlert = l), () => undefined) },
      adapterFor: (id) => (id === 'telegram' ? { connected: true, send: async (_t: string, m: { text: string }) => void sent.push(m.text) } : undefined),
      settings: { ...presenceSettings({}), channels: ['telegram'], liveGraphRefresh: false },
      log: () => undefined,
    });
    expect(getPresence()).toBe(presence);

    onSettled!({ taskId: 't-1', outcome: 'failed', trigger: 'human', transient: false });
    onAlert!({ key: 'budget', kind: 'budget_exhausted', severity: 'warning', title: 'Budget spent', detail: '' });
    await vi.advanceTimersByTimeAsync(15_000);

    const [notice] = presence.notifier.list();
    expect(notice.items.map((i) => i.ref)).toEqual(['task:t-1', 'alert:budget']);
    expect(notice.text).toContain('"Fix the login page" [t-1] failed (software-engineering): tests failed');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Fix the login page');
    expect(sent[0]).not.toContain('Budget spent');

    await presence.stop();
    expect(getPresence()).toBeUndefined();
  });

  it('a notice made only of alerts is not sent to chat channels again', () => {
    expect(channelText({ id: 1, at: 0, severity: 'warning', read: false, text: '', items: [{ seq: 1, kind: 'alert.raised', ref: 'alert:x', line: 'Alert: x', salience: 0.75 }] })).toBeUndefined();
  });

  it('reads its settings from the environment', () => {
    const s = presenceSettings({ PIPELINE_PRESENCE: '0', PIPELINE_PRESENCE_NOTIFY_MIN: '0.8', PIPELINE_PRESENCE_QUIET: '23:00-06:30', PIPELINE_PRESENCE_CHANNELS: 'Telegram, slack', PIPELINE_GRAPH_LIVE_REFRESH: 'off' });
    expect(s).toMatchObject({ enabled: false, threshold: 0.8, quiet: { start: 23 * 60, end: 6 * 60 + 30 }, channels: ['telegram', 'slack'], liveGraphRefresh: false });
    expect(presenceSettings({ PIPELINE_PRESENCE_NOTIFY_MIN: '7' }).threshold).toBe(0.6);
  });
});

describe('the chat snapshot', () => {
  it('asks about news by topic, and puts notable news in front even when the question is about something else', () => {
    expect(detectTopics('what did I miss?')).toContain('recent');
    expect(detectTopics("what's new")).toContain('recent');
    expect(detectTopics('show me the schedules')).not.toContain('recent');

    const bus = new PresenceBus({ now });
    const situation = new SituationModel({ bus, now }).start();
    useSnapshotSources({ situation });
    clock += 1000;
    bus.publish(settled('t-5', 'suspended'));

    const snapshot = buildSystemSnapshot({ text: 'show me the schedules', budgetChars: 600, now });
    const keys = snapshot.sections.map((s) => s.key);
    expect(keys).toContain('recent');
    expect(snapshot.text).toContain('Since you last spoke');
    expect(snapshot.text).toContain('/approve t-5');
  });
});

describe('routes', () => {
  const route = (name: string) => routes.find((r) => r.name === name)!;
  const ctx = (overrides: Record<string, unknown> = {}) => {
    const out: { status?: number; body?: any } = {};
    return {
      out,
      ctx: {
        url: new URL('http://localhost/api/presence'),
        req: { headers: {} },
        res: {},
        readJson: async () => ({}),
        sendJson: (_res: unknown, status: number, body: unknown) => Object.assign(out, { status, body }),
        ...overrides,
      } as any,
    };
  };

  it('answers that the layer is off when no presence is running', async () => {
    const { out, ctx: c } = ctx();
    await route('presence-state').handler(c);
    expect(out.body).toMatchObject({ enabled: false, unread: 0 });
  });

  it('lists notices and marks them read', async () => {
    vi.useFakeTimers({ now: clock });
    const presence = startPresence({ bus: new PresenceBus(), settings: { ...presenceSettings({}), coalesceMs: 0, liveGraphRefresh: false }, log: () => undefined });
    presence.bus.publish(settled('a', 'failed'));
    await vi.advanceTimersByTimeAsync(1);

    const state = ctx();
    await route('presence-state').handler(state.ctx);
    expect(state.out.body.enabled).toBe(true);
    expect(state.out.body.unread).toBe(1);
    expect(state.out.body.events[0]).toMatchObject({ kind: 'task.settled' });

    const read = ctx({ readJson: async () => ({ ids: [state.out.body.notices[0].id] }) });
    await route('presence-read').handler(read.ctx);
    expect(read.out.body).toEqual({ changed: 1, unread: 0 });
    await presence.stop();
  });
});
