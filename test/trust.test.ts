import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { PresenceBus, type Happening } from '../src/core/presence/bus.js';
import { describeEvent, refOf, salienceOf } from '../src/core/presence/scoring.js';
import { assessRisk, escalate, within, riskLimitsFromEnv, type RiskFacts, type RiskLevel } from '../src/core/trust/risk.js';
import { TrustStore } from '../src/core/trust/store.js';
import { TrustService, TrustError, matchesGrant, pathsIn, trustSettings, type TrustSettings } from '../src/core/trust/service.js';
import { handleTrustMessage } from '../src/core/trust/commands.js';
import { ceilingFor, isOwner, ownerIds, routeOf } from '../src/core/trust/owner.js';
import { FakeLauncher } from './support/fake_launcher.js';

const done = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done', usage: { totalTokens: 0 } };
const failed = { status: 'FAILED_EXECUTION', summary: 'gate failed' };
const suspended = { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'waiting', executiveBrief: { actionRequired: 'sign off' } };
const sleep = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

describe('risk: a fixed rule set that can only raise a level', () => {
  const limits = riskLimitsFromEnv({});

  it('rates plain work low and says why for anything else', () => {
    expect(assessRisk({}, limits)).toEqual({ level: 'low', reasons: [] });
    expect(assessRisk({ paths: ['src/ui/Button.tsx'], estimatedCostUsd: 0.2 }, limits).level).toBe('low');
    const r = assessRisk({ profileSensitive: true }, limits);
    expect(r.level).toBe('medium');
    expect(r.reasons[0]).toMatch(/money, access or code/);
  });

  it.each<[string, RiskFacts, RiskLevel]>([
    ['a high-impact task', { highImpact: true }, 'medium'],
    ['a sensitive profile', { profileSensitive: true }, 'medium'],
    ['confidential data', { classification: 'confidential' }, 'high'],
    ['text from outside the owner', { tainted: true }, 'high'],
    ['a guarded device', { deviceClass: 'guarded' }, 'medium'],
    ['a lock, a door, an alarm', { deviceClass: 'critical' }, 'high'],
    ['a light', { deviceClass: 'reversible' }, 'low'],
    ['a sensor', { deviceClass: 'read' }, 'low'],
    ['an env file', { paths: ['.env'] }, 'high'],
    ['an auth module', { paths: ['src/auth/login.ts'] }, 'high'],
    ['a migration', { paths: ['db/migrations/001.sql'] }, 'high'],
    ['a deployment workflow', { paths: ['.github/workflows/ci.yml'] }, 'high'],
    ['a change that needs review', { changeTier: 'review' }, 'high'],
    ['a large change', { changeTier: 'notify' }, 'medium'],
    ['a first failure', { recentFailures: 1 }, 'medium'],
    ['three failures', { recentFailures: 3 }, 'high'],
    ['a cost over the medium limit', { estimatedCostUsd: limits.mediumUsd }, 'medium'],
    ['a cost over the high limit', { estimatedCostUsd: limits.highUsd }, 'high'],
    ['a high-impact task an agent derived', { highImpact: true, origin: 'agent' }, 'high'],
    ['a high-impact task derived from an artifact', { highImpact: true, origin: 'artifact-derivation' }, 'high'],
    ['a high-impact task the owner asked for', { highImpact: true, origin: 'human' }, 'medium'],
  ])('%s', (_what, facts, level) => {
    expect(assessRisk(facts, limits).level).toBe(level);
  });

  it('never lowers: adding a fact to a rating never gives a lower level', () => {
    const facts: RiskFacts[] = [
      { profileSensitive: true },
      { highImpact: true },
      { tainted: true },
      { paths: ['.env'] },
      { estimatedCostUsd: 3 },
      { recentFailures: 1 },
      { changeTier: 'notify' },
      { deviceClass: 'guarded' },
      // facts that say nothing worrying must not be able to undo the ones that do
      { classification: 'public', estimatedCostUsd: 0, recentFailures: 0, deviceClass: 'read', changeTier: 'autonomous', paths: ['README.md'] },
    ];
    const order: RiskLevel[] = ['low', 'medium', 'high'];
    for (let mask = 0; mask < 1 << facts.length; mask++) {
      const base = Object.assign({}, ...facts.filter((_, i) => mask & (1 << i)));
      for (const extra of facts) {
        const before = order.indexOf(assessRisk(base, limits).level);
        const after = order.indexOf(assessRisk({ ...base, ...extra }, limits).level);
        // `extra` may overwrite a fact of the same name with a milder one, so only a fact that was not there is a pure addition
        const overwrites = Object.keys(extra).some((k) => k in base);
        if (!overwrites) expect(after).toBeGreaterThanOrEqual(before);
      }
    }
  });

  it('combines levels by taking the higher, and never the lower', () => {
    expect(escalate('low', 'medium')).toBe('medium');
    expect(escalate('high', 'low')).toBe('high');
    expect(escalate('medium', 'medium')).toBe('medium');
    expect(within('low', 'medium')).toBe(true);
    expect(within('high', 'medium')).toBe(false);
  });

  it('reads its cost limits from the settings, and keeps high at or above medium', () => {
    expect(riskLimitsFromEnv({ PIPELINE_TRUST_MEDIUM_USD: '3', PIPELINE_TRUST_HIGH_USD: '2' })).toEqual({ mediumUsd: 3, highUsd: 3 });
    expect(riskLimitsFromEnv({ PIPELINE_TRUST_MEDIUM_USD: 'nope' }).mediumUsd).toBe(1);
  });
});

describe('who is the owner', () => {
  it('is the web app and the webhook, and a messaging account only once it is named', () => {
    expect(isOwner({ channel: 'web' }, {})).toBe(true);
    expect(isOwner({ channel: 'webhook', userId: 'webhook' }, {})).toBe(true);
    expect(isOwner({ channel: 'telegram', userId: '42' }, {})).toBe(false);
    expect(isOwner({ channel: 'telegram', userId: '42' }, { PIPELINE_OWNER_IDS: 'telegram:42, slack:U1' })).toBe(true);
    expect(isOwner({ channel: 'telegram', userId: '43' }, { PIPELINE_OWNER_IDS: 'telegram:42' })).toBe(false);
    expect(isOwner({ channel: 'slack', userId: 'u1' }, { PIPELINE_OWNER_IDS: 'slack:U1' })).toBe(true);
    expect(isOwner({ channel: 'telegram' }, { PIPELINE_OWNER_IDS: 'telegram:42' })).toBe(false);
  });

  it('counts a private Telegram alert chat but not a group', () => {
    expect([...ownerIds({ TELEGRAM_ALERT_CHAT_ID: '777' })]).toEqual(['telegram:777']);
    expect([...ownerIds({ TELEGRAM_ALERT_CHAT_ID: '-100999' })]).toEqual([]);
    expect([...ownerIds({ PIPELINE_OWNER_IDS: 'garbage, telegram:1' })]).toEqual(['telegram:1']);
  });

  it('lets a voice settle less than a tap', () => {
    expect(ceilingFor('voice')).toBe('medium');
    expect(ceilingFor('ui')).toBe('high');
    expect(ceilingFor('chat')).toBe('high');
    expect(routeOf({ channel: 'web', voice: true })).toBe('voice');
    expect(routeOf({ channel: 'web' })).toBe('chat');
    expect(routeOf({ channel: 'telegram' })).toBe('channel');
  });
});

describe('earned trust: the gate', () => {
  let board: BoardService;
  let store: BoardStore;
  let launcher: FakeLauncher;
  let trustStore: TrustStore;
  let bus: PresenceBus;
  let trust: TrustService;
  let clock: number;
  let events: Happening[];
  let woken: number;
  const sensitive = new Set<string>();

  const settings = (extra: Partial<TrustSettings> = {}): TrustSettings => ({ ...trustSettings({}), ...extra });
  const make = (extra: Partial<TrustSettings> = {}) => {
    trust?.stop();
    trust = new TrustService({
      store: trustStore,
      board,
      money: store,
      bus,
      now: () => clock,
      settings: settings(extra),
      profile: (id) => ({ sensitive: sensitive.has(id), classification: 'internal' }),
      knownProfile: (id) => ['godlion', 'serafort'].includes(id),
      wake: () => void woken++,
      log: () => undefined,
    }).start();
  };

  beforeEach(() => {
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    board.saveSettings({ autoDerive: false });
    trustStore = new TrustStore(':memory:');
    bus = new PresenceBus({ now: () => clock, log: () => undefined });
    events = [];
    bus.subscribe((e) => events.push(e));
    woken = 0;
    sensitive.clear();
    make();
  });
  afterEach(() => {
    trust.close();
    store.close();
  });

  /** A task parked at the approval gate. */
  const park = async (extra: Record<string, unknown> = {}, by?: { origin: 'agent' | 'human'; createdBy: string }): Promise<string> => {
    clock += 1000;
    const task = board.create('godlion', { title: 'Update docs', description: 'Tidy the docs', assignee: { kind: 'team' }, ...extra }, by);
    board.run(task.id);
    launcher.finish(task.id, { report: suspended });
    await board.settled();
    return task.id;
  };
  const grant = (extra: Record<string, unknown> = {}) => trust.createGrant({ profile: 'godlion', dailyBudgetUsd: 2, ...extra }, 'ui');
  const finish = async (id: string, report: Record<string, unknown> = done) => {
    launcher.finish(id, { report });
    await board.settled();
  };

  describe('making a permission', () => {
    it('is made in the app and kept, with an end and an allowance', () => {
      const g = grant({ keywords: [' Docs ', 'README', 'docs'], maxRunsPerDay: 3, days: 2, note: 'weekly tidy' });
      expect(g).toMatchObject({ profile: 'godlion', maxRisk: 'low', dailyBudgetUsd: 2, maxRunsPerDay: 3, keywords: ['docs', 'readme'], createdVia: 'ui', note: 'weekly tidy' });
      expect(g.expiresAt - g.createdAt).toBe(2 * 86_400_000);
      expect(trust.grants()).toHaveLength(1);
      expect(trust.audit()[0]).toMatchObject({ kind: 'grant.created', via: 'ui', subject: g.id });
    });

    it('refuses what a permission may never be', () => {
      expect(() => grant({ maxRisk: 'high' })).toThrow(/never covers high risk/);
      expect(() => grant({ maxRisk: 'extreme' })).toThrow(/low' or 'medium/);
      expect(() => grant({ dailyBudgetUsd: 1000 })).toThrow(/at most 25/);
      expect(() => grant({ dailyBudgetUsd: 0 })).toThrow(/above 0/);
      expect(() => grant({ dailyBudgetUsd: 'lots' })).toThrow(/above 0/);
      expect(() => grant({ days: 365 })).toThrow(/always ends/);
      expect(() => grant({ days: 0 })).toThrow(/always ends/);
      expect(() => grant({ maxRunsPerDay: 0 })).toThrow(/1 to 50/);
      expect(() => grant({ keywords: Array.from({ length: 11 }, (_, i) => `w${i}`) })).toThrow(/keywords/);
      expect(() => trust.createGrant({ dailyBudgetUsd: 1 }, 'ui')).toThrow(/profile/);
      expect(() => grant({ profile: 'nobody' })).toThrow(expect.objectContaining({ status: 404 }));
      expect(trust.grants()).toHaveLength(0);
    });

    it('cannot be made by a voice or in a chat, only in the app', () => {
      for (const via of ['voice', 'chat', 'channel'] as const) {
        expect(() => trust.createGrant({ profile: 'godlion', dailyBudgetUsd: 1 }, via)).toThrow(expect.objectContaining({ status: 403 }));
      }
      expect(trust.createGrant({ profile: 'godlion', dailyBudgetUsd: 1 }, 'api').createdVia).toBe('api');
    });

    it('has a cap for one run: by default the smaller of $1 and the day, and never more than the day', () => {
      expect(grant({ dailyBudgetUsd: 5 }).maxRunUsd).toBe(1);
      expect(grant({ dailyBudgetUsd: 0.4 }).maxRunUsd).toBe(0.4);
      expect(grant({ dailyBudgetUsd: 5, maxRunUsd: 2.5 }).maxRunUsd).toBe(2.5);
      expect(() => grant({ dailyBudgetUsd: 2, maxRunUsd: 3 })).toThrow(/no more than the daily allowance/);
      expect(() => grant({ maxRunUsd: 0 })).toThrow(/above 0/);
      expect(() => grant({ maxRunUsd: 'lots' })).toThrow(/above 0/);
    });

    it('can be taken back at once, and the record shows it', () => {
      const g = grant();
      expect(trust.revokeGrant(g.id, 'ui').revokedAt).toBe(clock);
      expect(trust.grants()[0]).toMatchObject({ active: false });
      expect(trust.audit().map((e) => e.kind)).toContain('grant.revoked');
      expect(() => trust.revokeGrant('g-nope', 'ui')).toThrow(TrustError);
    });

    it('covers a task by its words when it has any', () => {
      expect(matchesGrant({ keywords: [] }, { title: 'Anything', description: '' })).toBe(true);
      expect(matchesGrant({ keywords: ['docs'] }, { title: 'Update DOCS', description: '' })).toBe(true);
      expect(matchesGrant({ keywords: ['docs'] }, { title: 'Fix the build', description: 'rewrite docs index' })).toBe(true);
      expect(matchesGrant({ keywords: ['docs'] }, { title: 'Fix the build', description: 'nothing' })).toBe(false);
      expect(pathsIn('edit src/auth/login.ts and .env, then the Dockerfile')).toEqual(expect.arrayContaining(['src/auth/login.ts', '.env', 'Dockerfile']));
    });
  });

  describe('lifting the gate', () => {
    it('asks nobody when no permission covers the task: the gate stands', async () => {
      const id = await park();
      expect(trust.evaluate(id)).toMatchObject({ kind: 'uncovered' });
      expect(board.get(id).status).toBe('awaiting_approval');
      expect(launcher.launched).toHaveLength(1);
    });

    it('lifts it in the permission\'s name, as a person would, and keeps the record', async () => {
      const g = grant();
      const id = await park();
      const result = trust.evaluate(id);
      expect(result).toMatchObject({ kind: 'approved', grant: { id: g.id } });
      expect(board.get(id).status).toBe('running');
      const decision = launcher.launched[1].decision as { decision: string; decidedBy: string; justification: string };
      expect(decision.decision).toBe('APPROVED');
      expect(decision.decidedBy).toContain(g.id);
      expect(decision.decidedBy).toContain('granted by the owner');
      expect(decision.justification).toContain('low risk');
      expect(decision.justification).toContain('at most $1 a run');
      // The run it lets go ahead is held to the permission's cap
      expect((launcher.launched[1].decision as { costLimit: unknown }).costLimit).toEqual({ usd: 1, flatUsdPerMTok: 1 });
      expect(trust.audit().find((e) => e.kind === 'gate.auto')).toMatchObject({ subject: id, via: 'grant' });
      const told = events.find((e) => e.kind === 'trust.auto');
      expect(told).toMatchObject({ kind: 'trust.auto', taskId: id, grantId: g.id, risk: 'low' });
      expect(trust.grants()[0]).toMatchObject({ runsToday: 1 });
    });

    it('does it by itself when a run parks, without anyone calling', async () => {
      grant();
      const id = await park();
      await sleep();
      expect(board.get(id).status).toBe('running');
      expect(trust.audit().map((e) => e.kind)).toEqual(expect.arrayContaining(['gate.parked', 'gate.auto']));
    });

    it('does not do it when the permission is off', async () => {
      grant();
      make({ enabled: false });
      const id = await park();
      await sleep();
      expect(trust.evaluate(id)).toEqual({ kind: 'off' });
      expect(board.get(id).status).toBe('awaiting_approval');
    });

    it('covers only the profile it was made for', async () => {
      trust.createGrant({ profile: 'serafort', dailyBudgetUsd: 2 }, 'ui');
      const id = await park();
      expect(trust.evaluate(id).kind).toBe('uncovered');
    });

    it('covers only the kind of work it names', async () => {
      grant({ keywords: ['changelog'] });
      const other = await park({ title: 'Fix the build', description: 'Repair the pipeline' });
      expect(trust.evaluate(other).kind).toBe('uncovered');
      const covered = await park({ title: 'Update the changelog', description: 'Add the new entries' });
      expect(trust.evaluate(covered).kind).toBe('approved');
    });

    it('does not use an expired or a revoked permission', async () => {
      const expiring = grant({ days: 1 });
      const id = await park();
      clock += 2 * 86_400_000;
      expect(trust.evaluate(id).kind).toBe('uncovered');
      const revoked = grant();
      trust.revokeGrant(revoked.id, 'ui');
      expect(trust.evaluate(id).kind).toBe('uncovered');
      expect(expiring.id).not.toBe(revoked.id);
    });

    it('never lifts a gate a second time for the same task', async () => {
      grant();
      const id = await park();
      expect(trust.evaluate(id).kind).toBe('approved');
      // The run stops at a gate again (a second checkpoint): that one is the owner's
      launcher.finish(id, { report: suspended });
      await board.settled();
      expect(board.get(id).status).toBe('awaiting_approval');
      expect(trust.evaluate(id).kind).toBe('already');
      expect(board.get(id).status).toBe('awaiting_approval');
    });

    it('waits while another task is running', async () => {
      grant();
      const first = await park();
      const second = await park();
      expect(trust.evaluate(first).kind).toBe('approved');
      expect(trust.evaluate(second).kind).toBe('busy');
      await finish(first);
      expect(trust.evaluate(second).kind).toBe('approved');
    });
  });

  describe('the risk it will cover', () => {
    it('does not cover medium risk with a low permission, and does with a medium one', async () => {
      sensitive.add('godlion');
      grant({ maxRisk: 'low' });
      const id = await park();
      expect(trust.assess(board.get(id))).toMatchObject({ level: 'medium' });
      expect(trust.evaluate(id).kind).toBe('uncovered');
      grant({ maxRisk: 'medium' });
      expect(trust.evaluate(id)).toMatchObject({ kind: 'approved' });
      expect(events.find((e) => e.kind === 'trust.auto')).toMatchObject({ risk: 'medium' });
    });

    it('never covers high risk, whatever the permission says', async () => {
      grant({ maxRisk: 'medium' });
      const touchesSecrets = await park({ description: 'Rotate the keys in .env and src/auth/login.ts' });
      expect(trust.assess(board.get(touchesSecrets))).toMatchObject({ level: 'high' });
      expect(trust.evaluate(touchesSecrets).kind).toBe('high');
      expect(board.get(touchesSecrets).status).toBe('awaiting_approval');
    });

    it('never covers work a stranger put on the board', async () => {
      grant({ maxRisk: 'medium' });
      const id = await park({}, { origin: 'human', createdBy: 'chat:guest:telegram:mallory' });
      expect(trust.assess(board.get(id)).reasons.join(' ')).toMatch(/outside the owner/);
      expect(trust.evaluate(id).kind).toBe('high');
    });

    it('never covers high-impact work an agent derived', async () => {
      grant({ maxRisk: 'medium' });
      const id = await park({ highImpact: true });
      expect(trust.assess(board.get(id)).level).toBe('medium');
      expect(trust.assess({ ...board.get(id), origin: 'agent' }).level).toBe('high');
      expect(trust.assess({ ...board.get(id), origin: 'artifact-derivation' }).level).toBe('high');
    });

    it('raises the risk of the next run after one fails, so a good record has to be kept to be used', async () => {
      grant();
      const first = await park();
      expect(trust.evaluate(first).kind).toBe('approved');
      await finish(first, failed);
      expect(trust.audit().map((e) => e.kind)).toContain('use.unclean');

      const next = await park();
      const assessment = trust.assess(board.get(next));
      expect(assessment.level).toBe('medium');
      expect(assessment.reasons.join(' ')).toMatch(/failed or were rolled back/);
      expect(trust.evaluate(next).kind).toBe('uncovered');
    });

    it('keeps a clean run on the record with what it cost', async () => {
      grant();
      const id = await park();
      trust.evaluate(id);
      await finish(id, { ...done, usage: { totalTokens: 1_500_000 } });
      expect(trust.audit().map((e) => e.kind)).toContain('use.clean');
      const uses = trust.uses(trust.grants()[0].id);
      expect(uses[0]).toMatchObject({ taskId: id, outcome: 'completed', clean: true });
      expect(uses[0].costUsd).toBeCloseTo(1.5, 5);
    });

    it('does not call a run clean when its change needed review', async () => {
      grant();
      const id = await park();
      trust.evaluate(id);
      await finish(id, { ...done, pullRequest: { branch: 'agent/x', tier: 'review', tierReasons: ['touches auth'] } });
      expect(trust.uses(trust.grants()[0].id)[0]).toMatchObject({ clean: false });
    });
  });

  describe('the allowance, and the day\'s ceiling', () => {
    it('stops at the permission\'s own allowance for the day, and starts again tomorrow', async () => {
      grant({ dailyBudgetUsd: 1, maxRunsPerDay: 1 });
      const first = await park();
      expect(trust.evaluate(first).kind).toBe('approved');
      await finish(first);
      const second = await park();
      expect(trust.evaluate(second)).toMatchObject({ kind: 'allowance' });
      expect(board.get(second).status).toBe('awaiting_approval');
      clock += 86_400_000;
      expect(trust.evaluate(second).kind).toBe('approved');
    });

    it('reserves each run at its cap, so a second run that could not fit is not started', async () => {
      grant({ dailyBudgetUsd: 1, maxRunUsd: 0.6 });
      const first = await park();
      const second = await park();
      expect(trust.evaluate(first).kind).toBe('approved');
      expect(trust.grants()[0]).toMatchObject({ spentTodayUsd: 0.6, remainingUsd: 0.4 });
      // 0.6 + 0.6 could be more than the day's $1, whatever the first one ends up costing
      expect(trust.evaluate(second)).toMatchObject({ kind: 'allowance' });
    });

    it('counts what a run cost once it ended, in place of its reservation', async () => {
      grant({ dailyBudgetUsd: 1, maxRunUsd: 0.6 });
      const first = await park();
      trust.evaluate(first);
      await finish(first, { ...done, usage: { totalTokens: 100_000 } });
      expect(trust.grants()[0]).toMatchObject({ spentTodayUsd: 0.1, remainingUsd: 0.9 });
      const second = await park();
      expect(trust.evaluate(second).kind).toBe('approved');
    });

    it('asks the owner for more, once, when the day\'s ceiling is reached: it neither goes on nor stops silently', async () => {
      grant();
      store.addExternalSpend({ initiativeId: 'x', profile: 'godlion', source: 'ui', status: 'done', startedAt: clock, finishedAt: clock, tokens: 6_000_000, costUsd: 6 });
      const id = await park();
      expect(trust.evaluate(id)).toMatchObject({ kind: 'ceiling' });
      expect(board.get(id).status).toBe('awaiting_approval');
      const asks = events.filter((e) => e.kind === 'trust.ask');
      expect(asks).toHaveLength(1);
      expect(asks[0]).toMatchObject({ ask: 'budget', amountUsd: 2.5 });
      expect(describeEvent(asks[0])).toMatch(/extend/);
      expect(salienceOf(asks[0])).toBeGreaterThanOrEqual(0.9);

      // Asking again the same day does not ask again, even after a restart
      expect(trust.evaluate(id).kind).toBe('ceiling');
      make();
      expect(trust.evaluate(id).kind).toBe('ceiling');
      expect(events.filter((e) => e.kind === 'trust.ask')).toHaveLength(1);
      expect(trust.pending().budget).toMatchObject({ status: 'open', amountUsd: 2.5 });
    });

    it('goes ahead after the owner extends the budget, and wakes Autopilot', async () => {
      grant();
      store.addExternalSpend({ initiativeId: 'x', profile: 'godlion', source: 'ui', status: 'done', startedAt: clock, finishedAt: clock, tokens: 6_000_000, costUsd: 6 });
      const id = await park();
      trust.evaluate(id);
      const result = trust.extendBudget(undefined, 'chat');
      expect(result).toMatchObject({ ok: true });
      expect(result.message).toMatch(/Added \$2\.50/);
      expect(store.dailyLimit(clock)).toBe(7.5);
      expect(woken).toBe(1);
      // $6 spent of $7.5: the next run fits
      expect(trust.evaluate(id).kind).toBe('approved');
      expect(trust.pending().budget).toBeUndefined();
    });

    it('never adds more than the most a word may add in a day, in all', () => {
      expect(trust.extendBudget(100, 'voice')).toMatchObject({ ok: true });
      expect(store.dailyLimit(clock)).toBe(5 + 25);
      const again = trust.extendBudget(1, 'voice');
      expect(again.ok).toBe(false);
      expect(again.message).toMatch(/the most a word or a tap can add/);
      expect(store.dailyLimit(clock)).toBe(30);
    });

    it('says so when there is nothing to extend for', () => {
      expect(trust.extendBudget(undefined, 'chat')).toMatchObject({ ok: false });
      expect(trust.extendBudget(-3, 'chat')).toMatchObject({ ok: false });
      expect(trust.declineBudget('chat')).toMatchObject({ ok: false });
    });

    it('asks at a sweep when the budget is gone and work waits, and not when nothing waits', async () => {
      store.addExternalSpend({ initiativeId: 'x', profile: 'godlion', source: 'ui', status: 'done', startedAt: clock, finishedAt: clock, tokens: 6_000_000, costUsd: 6 });
      trust.sweep();
      expect(events.filter((e) => e.kind === 'trust.ask')).toHaveLength(0);
      board.create('godlion', { description: 'Something to do', assignee: { kind: 'team' } });
      trust.sweep();
      trust.sweep();
      expect(events.filter((e) => e.kind === 'trust.ask')).toHaveLength(1);
    });

    it('lets the owner leave the budget as it is, once', () => {
      store.addExternalSpend({ initiativeId: 'x', profile: 'godlion', source: 'ui', status: 'done', startedAt: clock, finishedAt: clock, tokens: 6_000_000, costUsd: 6 });
      board.create('godlion', { description: 'Something to do', assignee: { kind: 'team' } });
      trust.sweep();
      expect(trust.declineBudget('ui')).toMatchObject({ ok: true });
      trust.sweep();
      expect(events.filter((e) => e.kind === 'trust.ask')).toHaveLength(1);
      expect(trust.pending().budget).toBeUndefined();
      expect(store.dailyLimit(clock)).toBe(5);
    });
  });

  describe('quick decisions', () => {
    it('settles the one thing that waits', async () => {
      const id = await park();
      expect(trust.decideQuick('APPROVED', 'chat')).toEqual({ handled: true, message: 'Approved "Update docs".' });
      expect(board.get(id).status).toBe('running');
      expect((launcher.launched[1].decision as { decidedBy: string }).decidedBy).toBe('Owner (chat)');
      expect(trust.audit()[0]).toMatchObject({ kind: 'gate.owner', via: 'chat', subject: id });
    });

    it('rejects the one that waits', async () => {
      const id = await park();
      expect(trust.decideQuick('REJECTED', 'ui').message).toBe('Rejected "Update docs".');
      expect((launcher.launched[1].decision as { decision: string }).decision).toBe('REJECTED');
      expect(id).toBeTruthy();
    });

    it('does nothing, and says it was not about this, when nothing waits', () => {
      expect(trust.decideQuick('APPROVED', 'chat')).toEqual({ handled: false, message: '' });
    });

    it('lists what waits rather than guess when there are several', async () => {
      await park();
      await park({ title: 'Other job' });
      const result = trust.decideQuick('APPROVED', 'chat');
      expect(result.handled).toBe(true);
      expect(result.message).toMatch(/2 things are waiting/);
      expect(launcher.launched).toHaveLength(2);
    });

    it('takes an id when there are several', async () => {
      await park();
      const second = await park({ title: 'Other job' });
      expect(trust.decideQuick('APPROVED', 'chat', second).message).toBe('Approved "Other job".');
    });

    it('lets a voice settle medium risk but not high, which waits for a tap or a typed command', async () => {
      sensitive.add('godlion');
      const medium = await park();
      expect(trust.decideQuick('APPROVED', 'voice').message).toMatch(/Approved/);
      await finish(medium);

      sensitive.clear();
      const high = await park({ description: 'Edit .env' });
      const refused = trust.decideQuick('APPROVED', 'voice');
      expect(refused.handled).toBe(true);
      expect(refused.message).toMatch(/high risk/);
      expect(refused.message).toMatch(/in the app/);
      expect(board.get(high).status).toBe('awaiting_approval');
      // The same words typed, or tapped, settle it
      expect(trust.decideQuick('APPROVED', 'chat').message).toMatch(/Approved/);
    });

    it('settles a budget request when it is the one thing that waits', async () => {
      store.addExternalSpend({ initiativeId: 'x', profile: 'godlion', source: 'ui', status: 'done', startedAt: clock, finishedAt: clock, tokens: 6_000_000, costUsd: 6 });
      board.create('godlion', { description: 'Something to do', assignee: { kind: 'team' } });
      trust.sweep();
      const result = trust.decideQuick('APPROVED', 'voice');
      expect(result.message).toMatch(/Added \$2\.50/);
      expect(store.dailyLimit(clock)).toBe(7.5);
    });
  });

  describe('proposals: Seraph suggests, the owner decides', () => {
    /** A task that stopped at the gate, was approved by the owner and ended. */
    const earned = async (end: Record<string, unknown> = done, extra: Record<string, unknown> = {}) => {
      const id = await park(extra);
      board.decide(id, { decision: 'APPROVED' });
      await finish(id, end);
      return id;
    };

    it('suggests a permission with the evidence once enough gated runs went well', async () => {
      for (let i = 0; i < 5; i++) await earned();
      const [p] = trust.proposals();
      expect(p).toMatchObject({ profile: 'godlion', runs: 5, clean: 5, failed: 0, neededReview: 0, maxRisk: 'low', suggestedDays: 7 });
      expect(p.line).toMatch(/5 gated tasks/);
      expect(p.line).toMatch(/0 failures, 0 rollbacks/);
    });

    it('suggests nothing from too few runs, a failure, or a change that needed review', async () => {
      for (let i = 0; i < 4; i++) await earned();
      expect(trust.proposals()).toEqual([]);
      await earned(failed);
      expect(trust.proposals()).toEqual([]);
    });

    it('suggests nothing when a run needed review', async () => {
      for (let i = 0; i < 5; i++) await earned(i === 2 ? { ...done, pullRequest: { branch: 'b', tier: 'review' } } : done);
      expect(trust.proposals()).toEqual([]);
    });

    it('suggests nothing once a permission covers the profile', async () => {
      for (let i = 0; i < 5; i++) await earned();
      grant();
      expect(trust.proposals()).toEqual([]);
    });

    it('suggests a medium permission for work that was rated medium, and none for work rated high', async () => {
      sensitive.add('godlion');
      for (let i = 0; i < 5; i++) await earned();
      expect(trust.proposals()[0]).toMatchObject({ maxRisk: 'medium' });
    });

    it('does not count work the owner never saw at the gate', async () => {
      for (let i = 0; i < 6; i++) {
        clock += 1000;
        const task = board.create('godlion', { description: 'No gate here', assignee: { kind: 'team' } });
        board.run(task.id);
        await finish(task.id);
      }
      expect(trust.proposals()).toEqual([]);
    });

    it('says so once on the bus, and not again within a week', async () => {
      for (let i = 0; i < 5; i++) await earned();
      trust.sweep();
      trust.sweep();
      expect(events.filter((e) => e.kind === 'trust.proposal')).toHaveLength(1);
      expect(describeEvent(events.find((e) => e.kind === 'trust.proposal')!)).toMatch(/5 gated tasks/);
      clock += 8 * 86_400_000;
      // The evidence is older than a day now but still inside the window
      trust.sweep();
      expect(events.filter((e) => e.kind === 'trust.proposal')).toHaveLength(2);
    });

    it('is only a suggestion: nothing is lifted by it', async () => {
      for (let i = 0; i < 5; i++) await earned();
      trust.sweep();
      const id = await park();
      expect(trust.evaluate(id).kind).toBe('uncovered');
      expect(trust.grants()).toHaveLength(0);
    });
  });

  describe('Autopilot', () => {
    it('looks at what waits on every tick, whether or not it is switched on', async () => {
      const autopilot = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, followUpMs: 1e9, trust, log: () => undefined });
      // Parked while no permission was in force, and nothing has looked at it since
      const id = await park();
      await sleep();
      expect(board.get(id).status).toBe('awaiting_approval');
      grant();
      expect(store.settings().autopilotEnabled).toBe(false);
      await autopilot.tick();
      expect(board.get(id).status).toBe('running');
      autopilot.stop();
    });

    it('survives a trust service that throws', async () => {
      const logs: string[] = [];
      const autopilot = new Autopilot({ board, store, launcher, now: () => clock, tickMs: 1e9, followUpMs: 1e9, trust: { sweep: () => { throw new Error('boom'); } }, log: (_l, m) => logs.push(m) });
      await autopilot.tick();
      expect(logs.join('\n')).toMatch(/trust sweep failed: boom/);
      autopilot.stop();
    });
  });
});

describe('earned trust: deciding by a word', () => {
  let board: BoardService;
  let store: BoardStore;
  let launcher: FakeLauncher;
  let trust: TrustService;
  let clock: number;
  const OWNER_TELEGRAM = { PIPELINE_OWNER_IDS: 'telegram:42' };

  beforeEach(() => {
    clock = new Date(2026, 9, 1, 10, 0, 0).getTime();
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    board = new BoardService({ store, launcher, now: () => clock, artifactsOf: async () => [], log: () => undefined });
    trust = new TrustService({ store: new TrustStore(':memory:'), board, money: store, bus: new PresenceBus({ now: () => clock, log: () => undefined }), now: () => clock, settings: trustSettings({}), log: () => undefined }).start();
  });
  afterEach(() => {
    trust.close();
    store.close();
  });

  const park = async (title = 'Update docs') => {
    clock += 1000;
    const task = board.create('godlion', { title, description: 'Tidy the docs', assignee: { kind: 'team' } });
    board.run(task.id);
    launcher.finish(task.id, { report: suspended });
    await board.settled();
    return task.id;
  };
  const say = (text: string, over: Partial<Parameters<typeof handleTrustMessage>[1]> = {}, env: NodeJS.ProcessEnv = {}) =>
    handleTrustMessage(trust, { channel: 'web', text, ...over }, env);

  it.each(['approve', 'Approve it', 'approve that.', 'ok, approve', 'yes, go ahead', 'go ahead', 'do it', 'Yes do it please', 'sign off', 'approved', 'confirm'])('hears %j as an approval', async (words) => {
    const id = await park();
    expect(say(words)).toBe('Approved "Update docs".');
    expect(board.get(id).status).toBe('running');
  });

  it.each(['reject', 'deny it', 'No, reject that', "don't do it", 'decline', 'veto'])('hears %j as a rejection', async (words) => {
    await park();
    expect(say(words)).toBe('Rejected "Update docs".');
  });

  it.each([
    'go ahead and refactor the router',
    'I would approve of that if the tests passed',
    'do it again tomorrow',
    'what should I approve?',
    'approve the pull request on GitHub for me and then email the team about it today',
    '/approve',
    '',
    'yes',
    'maybe',
  ])('leaves %j to the conversation, even with a gate waiting', async (words) => {
    const id = await park();
    expect(say(words)).toBeUndefined();
    expect(board.get(id).status).toBe('awaiting_approval');
  });

  it('is not an approval when nothing waits: a "go ahead" in a conversation stays a conversation', () => {
    expect(say('go ahead')).toBeUndefined();
    expect(say('approve it')).toBeUndefined();
  });

  it('hears "extend" with or without an amount', () => {
    expect(say('extend')).toMatch(/Nothing is waiting for more budget/);
    expect(say('extend 5')).toMatch(/Added \$5 /);
    expect(store.dailyLimit(clock)).toBe(10);
    expect(say('Extend the budget by $3')).toMatch(/Added \$3 /);
    expect(say('yes, extend today\'s budget by 2 dollars')).toMatch(/Added \$2 /);
    expect(store.dailyLimit(clock)).toBe(15);
    expect(say('extend my patience')).toBeUndefined();
  });

  it('answers a stranger on a messaging account with nothing at all', async () => {
    const id = await park();
    expect(say('approve', { channel: 'telegram', userId: '999' }, OWNER_TELEGRAM)).toBeUndefined();
    expect(say('approve', { channel: 'telegram' }, OWNER_TELEGRAM)).toBeUndefined();
    expect(say('approve', { channel: 'slack', userId: '42' }, OWNER_TELEGRAM)).toBeUndefined();
    expect(board.get(id).status).toBe('awaiting_approval');
    expect(say('approve', { channel: 'telegram', userId: '42' }, OWNER_TELEGRAM)).toBe('Approved "Update docs".');
  });

  it('settles at most medium risk when spoken', async () => {
    const id = await park();
    // Rated low here: a voice may settle it
    expect(say('approve', { voice: true })).toBe('Approved "Update docs".');
    expect(board.get(id).status).toBe('running');
  });

  it('refuses a spoken yes to high-risk work and hands it back to the app', async () => {
    clock += 1000;
    const task = board.create('godlion', { title: 'Rotate keys', description: 'Edit .env', assignee: { kind: 'team' } });
    board.run(task.id);
    launcher.finish(task.id, { report: suspended });
    await board.settled();
    const spoken = say('approve it', { voice: true });
    expect(spoken).toMatch(/high risk/);
    expect(board.get(task.id).status).toBe('awaiting_approval');
    expect(say('approve it')).toBe('Approved "Rotate keys".');
  });

  it('says nothing when trust is not running on this server', () => {
    expect(handleTrustMessage(undefined, { channel: 'web', text: 'approve' }, {})).toBeUndefined();
  });
});

describe('the new events', () => {
  it('have a salience, a line and a subject each', () => {
    const at = { seq: 1, at: 0 };
    const ask: Happening = { ...at, kind: 'trust.ask', askId: 'budget-1', ask: 'budget', title: 'Budget is used up', detail: 'Say "extend".', amountUsd: 2 };
    const auto: Happening = { ...at, kind: 'trust.auto', taskId: 't1', title: 'Update docs', app: 'godlion', grantId: 'g-1', risk: 'low' };
    const proposal: Happening = { ...at, kind: 'trust.proposal', profile: 'godlion', runs: 5, line: 'godlion ran 5 times.' };
    expect(salienceOf(ask)).toBeGreaterThan(salienceOf(auto));
    expect(salienceOf(auto)).toBeGreaterThan(salienceOf(proposal));
    expect(describeEvent(auto)).toContain('standing permission g-1');
    expect(refOf(ask)).toBe('trust:budget-1');
    expect(refOf(auto)).toBe('trust:auto:t1');
    expect(refOf(proposal)).toBe('trust:proposal:godlion');
  });
});
