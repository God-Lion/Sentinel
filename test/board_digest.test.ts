import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { Alerts } from '../src/core/board/alerts.js';
import { clipForChat, parseDigestTime, renderDigest, renderDigestSlack } from '../src/core/board/digest.js';
import { FakeLauncher } from './support/fake_launcher.js';

const HOUR = 3_600_000;

describe('the overnight digest', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let autopilot: Autopilot;
  let alerts: Alerts;
  let clock: number;

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    clock = new Date(2026, 9, 6, 22, 0, 0).getTime();
    alerts = new Alerts({ now: () => clock, log: () => undefined });
    board = new BoardService({ store, launcher, alerts, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    autopilot = new Autopilot({ board, store, launcher, alerts, now: () => clock, tickMs: 1e9, followUpMs: 1e9, log: () => undefined });
    board.saveSettings({ autoDerive: false, autopilotEnabled: true });
  });
  afterEach(() => {
    autopilot.stop();
    store.close();
  });

  const run = async (title: string, ending: Record<string, unknown>) => {
    clock += 1000;
    const task = board.create('godlion', { title, description: 'Do the thing', assignee: { kind: 'team' } });
    await autopilot.tick();
    clock += 5 * 60_000;
    launcher.finish(task.id, ending as never);
    await board.settled();
    return task;
  };

  it('says nothing needs a person when nothing happened', () => {
    const digest = board.digest();
    expect(digest).toMatchObject({ done: [], failed: [], awaitingApproval: [], runs: { total: 0 } });
    expect(renderDigest(digest)).toContain('Nothing needs you.');
  });

  it('lists what got done with its branch and pull request, and what failed with why', async () => {
    const good = await run('Add the thing', {
      report: { status: 'EXECUTED_SUCCESSFULLY', summary: 'added it', usage: { totalTokens: 1000 }, pullRequest: { branch: 'auto/add-thing', url: 'https://github.com/o/r/pull/7', tier: 'notify' } },
    });
    const bad = await run('Break the thing', { report: { status: 'FAILED_EXECUTION', summary: 'gate failed on tests' } });

    const digest = board.digest(12);
    expect(digest.done.map((t) => t.id)).toEqual([good.id]);
    expect(digest.failed).toMatchObject([{ id: bad.id, note: expect.stringContaining('gate failed') }]);
    expect(digest.branches).toEqual([{ taskId: good.id, title: 'Add the thing', branch: 'auto/add-thing', url: 'https://github.com/o/r/pull/7', note: undefined, tier: 'notify', tierReasons: undefined }]);
    expect(digest.runs).toMatchObject({ total: 2, autopilot: 2 });

    const text = renderDigest(digest);
    expect(text).toContain('1 thing(s) need you.');
    expect(text).toContain('Failed (1)');
    expect(text).toContain('`auto/add-thing`');
    expect(text).toContain('[NOTIFY] `auto/add-thing`');
    expect(text).toContain('https://github.com/o/r/pull/7');
  });

  it('renders Slack mrkdwn: single-star bold, escaped markup, pull request links and blocks within Slack limits', async () => {
    await run('Fix <b>&</b> *bold*', {
      report: { status: 'EXECUTED_SUCCESSFULLY', summary: 'done', usage: { totalTokens: 1000 }, pullRequest: { branch: 'auto/fix', url: 'https://github.com/o/r/pull/9', tier: 'review', tierReasons: ['no build or test command ran'] } },
    });
    await run('Break it', { report: { status: 'FAILED_EXECUTION', summary: 'gate failed on <tests>' } });
    const { text, blocks } = renderDigestSlack(board.digest(12));
    const json = JSON.stringify(blocks);
    expect(text).toContain('1 thing(s) need you');
    expect(blocks[0]).toMatchObject({ type: 'header' });
    expect(json).not.toContain('**');
    expect(json).not.toContain('## ');
    expect(json).toContain('Fix &lt;b&gt;&amp;&lt;/b&gt; bold');
    expect(json).toContain('gate failed on &lt;tests&gt;');
    expect(json).toContain('<https://github.com/o/r/pull/9|Open pull request>');
    expect(json).toContain(':rotating_light: *REVIEW REQUIRED*');
    expect(json).toContain('no build or test command ran');
    expect(blocks.length).toBeLessThanOrEqual(50);
    for (const b of blocks as Array<{ text?: { text: string } }>) expect(b.text?.text.length ?? 0).toBeLessThanOrEqual(3000);
  });

  it('shows a run parked at the gate as needing a person, however long ago it got there', async () => {
    const parked = await run('Needs sign-off', { report: { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'waiting', executiveBrief: { actionRequired: 'sign off' } } });
    clock += 40 * HOUR;
    const digest = board.digest(12);
    expect(digest.awaitingApproval.map((t) => t.id)).toEqual([parked.id]);
    expect(digest.runs.total).toBe(0);
  });

  it('counts spend of runs the board did not launch, and leaves out runs before the period', async () => {
    await run('Old work', { report: { status: 'EXECUTED_SUCCESSFULLY', summary: 'ok', usage: { totalTokens: 10 } } });
    clock += 30 * HOUR;
    store.addExternalSpend({ initiativeId: 'ui-1', profile: 'godlion', source: 'ui', status: 'completed', startedAt: clock - 1000, finishedAt: clock, tokens: 2000, costUsd: 0.5 });
    const digest = board.digest(12);
    expect(digest.done).toEqual([]);
    expect(digest.runs.total).toBe(0);
    expect(digest.spend).toMatchObject({ otherUsd: 0.5, tokens: 2000 });
  });

  describe('the scheduled push', () => {
    const at = (h: number, m = 0) => new Date(2026, 9, 7, h, m, 0).getTime();
    let posts: Array<{ url: string; body: any }>;
    let webhookStatus: number;
    let scheduled: BoardService;

    beforeEach(() => {
      posts = [];
      webhookStatus = 200;
      const hook = new Alerts({
        webhookUrl: 'https://hooks.example/x',
        now: () => clock,
        log: () => undefined,
        fetch: (async (url: string, init: { body: string }) => {
          posts.push({ url, body: JSON.parse(init.body) });
          return { ok: webhookStatus === 200, status: webhookStatus };
        }) as never,
      });
      scheduled = new BoardService({ store, launcher, alerts: hook, digestAt: '07:00', now: () => clock, artifactsOf: async () => [], log: () => undefined });
    });

    it('parses a time of day and nothing else', () => {
      expect(parseDigestTime('07:00')).toEqual({ hour: 7, minute: 0 });
      expect(parseDigestTime(' 7:5 ')).toEqual({ hour: 7, minute: 5 });
      for (const bad of [undefined, '', 'off', '0', '24:00', '07:60', '7', '07:00pm']) expect(parseDigestTime(bad)).toBeUndefined();
    });

    it('waits for the time, sends once, and is quiet until the next day', async () => {
      clock = at(6, 59);
      expect(await scheduled.sendDigestIfDue()).toBe(false);
      expect(posts).toHaveLength(0);

      clock = at(7, 0);
      expect(await scheduled.sendDigestIfDue()).toBe(true);
      expect(posts).toHaveLength(1);
      expect(posts[0].body).toMatchObject({ kind: 'daily_digest', content: expect.stringContaining('Overnight digest') });

      clock = at(7, 5);
      expect(await scheduled.sendDigestIfDue()).toBe(false);
      clock = at(23, 0);
      expect(await scheduled.sendDigestIfDue()).toBe(false);
      expect(posts).toHaveLength(1);

      clock = at(7, 0) + 24 * HOUR;
      expect(await scheduled.sendDigestIfDue()).toBe(true);
      expect(posts).toHaveLength(2);
    });

    it('sends late when the server was down at the time, and covers only the time since the last one', async () => {
      clock = at(7, 0);
      await scheduled.sendDigestIfDue();
      const first = clock;
      clock = at(15, 0) + 24 * HOUR;
      expect(await scheduled.sendDigestIfDue()).toBe(true);
      // 32 hours since the first one: the second says so
      expect(posts[1].body.content).toContain(`last ${Math.round((clock - first) / HOUR)} h`);
    });

    it('does not count a digest the webhook refused, and tries again after ten minutes', async () => {
      clock = at(7, 0);
      webhookStatus = 500;
      expect(await scheduled.sendDigestIfDue()).toBe(false);
      expect(store.getMeta('digest_sent_at')).toBeUndefined();
      clock += 5 * 60_000;
      webhookStatus = 200;
      expect(await scheduled.sendDigestIfDue()).toBe(false);
      expect(posts).toHaveLength(1);
      clock += 6 * 60_000;
      expect(await scheduled.sendDigestIfDue()).toBe(true);
      expect(store.getMeta('digest_sent_at')).toBe(clock);
    });

    it('sends nothing without a time or a webhook, and keeps a long digest within a chat limit', async () => {
      clock = at(8, 0);
      expect(await board.sendDigestIfDue()).toBe(false);
      const noHook = new BoardService({ store, launcher, digestAt: '07:00', now: () => clock, artifactsOf: async () => [], log: () => undefined });
      expect(await noHook.sendDigestIfDue()).toBe(false);
      expect(noHook.digestScheduled).toBe(false);
      expect(scheduled.digestScheduled).toBe(true);
      expect(clipForChat('x'.repeat(5000)).length).toBeLessThanOrEqual(1900);
      expect(clipForChat('short')).toBe('short');
    });

    it('sends Slack blocks next to the markdown, so Slack does not show literal # and ** symbols', async () => {
      clock = at(7, 0);
      await scheduled.sendDigestIfDue();
      const body = posts[0].body;
      expect(body.content).toContain('# Overnight digest');
      expect(body.text).not.toContain('#');
      expect(body.blocks[0]).toMatchObject({ type: 'header', text: { type: 'plain_text' } });
    });

    it('can be tried now without counting as the day\'s digest', async () => {
      clock = at(3, 0);
      expect(await scheduled.sendDigestNow()).toBe(true);
      expect(posts).toHaveLength(1);
      clock = at(7, 0);
      expect(await scheduled.sendDigestIfDue()).toBe(true);
      expect(posts).toHaveLength(2);
    });
  });

  it('keeps the window sane', () => {
    expect(board.digest(Number.NaN).to - board.digest(Number.NaN).from).toBe(12 * HOUR);
    expect(board.digest(100000).to - board.digest(100000).from).toBe(168 * HOUR);
    expect(board.digest(0).to - board.digest(0).from).toBe(HOUR);
  });
});
