/**
 * P0 of the 2026-10-06 audit: the self-reflection loop must not be able to run away, feed on its own failures, poison lessons,
 * or leave an audit trail that disappears; and webhooks must prove who is calling.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Entity, resetEntityForTesting, computeNeuralCoherence } from '../src/core/entity/index.js';
import {
  BREAKER_THRESHOLD,
  MAX_BACKOFF_MS,
  ROUTINE_COOLDOWN_MS,
  ROUTINE_NAMES,
  backoffMs,
  metaRoutineStore,
  routineDue,
  type Routines,
} from '../src/core/entity/routine_policy.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { isSelfMaintenanceRun } from '../src/core/improvement/self_maintenance.js';
import { LessonStore } from '../src/core/memory/lessons.js';
import { createFailurePostmortemJobs } from '../src/core/runtime/idle_jobs.js';
import { IdleStateStore } from '../src/core/runtime/idle_store.js';
import { AuditStore } from '../src/core/telemetry/audit_store.js';
import { AUDIT_WINDOW, AuditQueue } from '../src/core/telemetry/event_stream.js';
import { allowUnsignedWebhooks, safeEqual, verifyHmacSha256 } from '../src/core/security/webhook_auth.js';
import { GitHubListener } from '../src/core/daemon/github_listener.js';
import { TelegramAdapter } from '../src/core/channels/adapters/telegram.js';
import { WebhookAdapter } from '../src/core/channels/adapters/webhook.js';
import { SlackAdapter } from '../src/core/channels/adapters/slack.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { createServer } from '../src/core/server/index.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';
import { getSharedDaemon, resetSharedDaemon } from '../src/core/daemon/index.js';

const run = (store: ImprovementStore, over: Partial<Parameters<ImprovementStore['recordRun']>[0]> = {}) =>
  store.recordRun({
    initiativeId: `i-${Math.random().toString(36).slice(2)}`,
    profile: 'godlion',
    workspace: '/w',
    archetype: 'ENGINEERING_FEATURE',
    activeAgents: [],
    status: 'EXECUTED_SUCCESSFULLY',
    durationMs: 1,
    ...over,
  });

const selfRun = (store: ImprovementStore, status = 'FAILED_EXECUTION') =>
  run(store, { profile: 'improver', archetype: 'REFLECT_PROMPT', initiativeId: `reflect-${Math.random().toString(36).slice(2)}`, status, error: 'Name what to improve' });

describe('self-maintenance runs', () => {
  it('are recognised by profile, route or initiative id', () => {
    expect(isSelfMaintenanceRun({ profile: 'improver', archetype: 'X', initiativeId: 'a' })).toBe(true);
    expect(isSelfMaintenanceRun({ profile: 'godlion', archetype: 'REFLECT_PROMPT', initiativeId: 'a' })).toBe(true);
    expect(isSelfMaintenanceRun({ profile: 'godlion', archetype: 'X', initiativeId: 'auto-heal-1' })).toBe(true);
    expect(isSelfMaintenanceRun({ profile: 'godlion', archetype: 'ENGINEERING_FEATURE', initiativeId: 'TASK-1' })).toBe(false);
  });

  it('are filtered before the window, so they cannot crowd the real runs out', () => {
    const store = new ImprovementStore(':memory:');
    run(store, { initiativeId: 'real-1' });
    for (let i = 0; i < 40; i++) selfRun(store);
    expect(store.recentRunsAll(30).every((r) => r.profile === 'improver')).toBe(true);
    const real = store.recentRunsAll(30, { excludeSelfMaintenance: true });
    expect(real.map((r) => r.initiativeId)).toEqual(['real-1']);
  });

  it('are removed by purgeSelfMaintenanceRuns and nothing else is', () => {
    const store = new ImprovementStore(':memory:');
    run(store);
    selfRun(store);
    selfRun(store);
    expect(store.purgeSelfMaintenanceRuns()).toBe(2);
    expect(store.recentRunsAll(10)).toHaveLength(1);
  });

  it('do not count against the entity health', () => {
    const store = new ImprovementStore(':memory:');
    useImprovementStore(store);
    run(store);
    for (let i = 0; i < 10; i++) selfRun(store);
    const health = computeNeuralCoherence();
    expect(health.unresolvedTraumas).toBe(0);
    expect(health.healthStatus).toBe('HEALTHY');
  });

  it('do not become lessons', async () => {
    const lessons = new LessonStore(':memory:');
    const store = new IdleStateStore(':memory:');
    const real = { id: 1, createdAt: 1, profile: 'godlion', workspace: '/w', archetype: 'ENGINEERING_FEATURE', initiativeId: 'TASK-1', activeAgents: [], status: 'FAILED_EXECUTION', durationMs: 1, error: 'tsc failed: TS2304' };
    const self = { ...real, id: 2, profile: 'improver', archetype: 'REFLECT_PROMPT', initiativeId: 'reflect-1', error: 'Name what to improve' };
    const jobs = createFailurePostmortemJobs({
      runs: () => [self, real] as any,
      lessons: () => lessons,
      scout: async () => '{"component":"build","errorClass":"TS2304","cause":"a name is not defined"}',
      architect: async () => '{"title":"Define names","lesson":"Declare the identifier before using it in the module."}',
      store,
    });
    for (const job of jobs) await job.run({ signal: new AbortController().signal, log: () => {} } as any);
    for (const job of jobs) await job.run({ signal: new AbortController().signal, log: () => {} } as any);
    const kept = lessons.recent('/w', 10);
    expect(kept).toHaveLength(1);
    expect(kept[0].title).toContain('[run 1]');
    expect(kept[0].verified).toBe(false);
  });
});

describe('routine backoff and persistence', () => {
  it('doubles the wait for each failure after the first, up to a day', () => {
    const c = ROUTINE_COOLDOWN_MS.reflect;
    expect(backoffMs(c, 0)).toBe(c);
    expect(backoffMs(c, 1)).toBe(c);
    expect(backoffMs(c, 2)).toBe(c * 2);
    expect(backoffMs(c, 3)).toBe(MAX_BACKOFF_MS); // 24 h, the cap
    expect(backoffMs(c, 30)).toBe(MAX_BACKOFF_MS);
    expect(backoffMs(ROUTINE_COOLDOWN_MS.dream, 3)).toBe(ROUTINE_COOLDOWN_MS.dream * 4);
  });

  it('is due when never run, and not before the wait has passed', () => {
    const c = ROUTINE_COOLDOWN_MS.ideate;
    expect(routineDue({ lastExecutedAt: null, status: 'idle' }, c, 5)).toBe(true);
    expect(routineDue({ lastExecutedAt: 1000, status: 'completed' }, c, 1000 + c - 1)).toBe(false);
    expect(routineDue({ lastExecutedAt: 1000, status: 'completed' }, c, 1000 + c + 1)).toBe(true);
    expect(routineDue({ lastExecutedAt: 1000, status: 'failed', consecutiveFailures: 3 }, c, 1000 + c + 1)).toBe(false);
  });

  it('survives a round trip through the improvement store, and a running routine is not running after a restart', () => {
    const store = new ImprovementStore(':memory:');
    const routines = metaRoutineStore(() => store);
    const all = Object.fromEntries(ROUTINE_NAMES.map((n) => [n, { lastExecutedAt: null, status: 'idle' }])) as unknown as Routines;
    all.reflect = { lastExecutedAt: 123, status: 'running', consecutiveFailures: 2, error: 'boom' };
    routines.save(all);
    const loaded = routines.load();
    expect(loaded.reflect).toMatchObject({ lastExecutedAt: 123, status: 'idle', consecutiveFailures: 2, error: 'boom' });
  });

  it('loads nothing from a corrupt value', () => {
    const store = new ImprovementStore(':memory:');
    store.setMeta('entity.routines', '{not json');
    expect(metaRoutineStore(() => store).load()).toEqual({});
  });
});

describe('Entity routines across restarts', () => {
  const saved = { work: process.env.PIPELINE_IDLE_WORK };
  let store: ImprovementStore;
  let now: number;

  const entityWith = (submit: ReturnType<typeof vi.fn>, alerts?: { raise: any; resolve: any }) =>
    new Entity({
      directory: { get: vi.fn(() => ({ service: { submit } })), defaultName: () => 'godlion', names: () => ['godlion'] } as any,
      routineStore: metaRoutineStore(() => store),
      alerts,
      now: () => now,
    });

  beforeEach(() => {
    resetEntityForTesting();
    store = new ImprovementStore(':memory:');
    useImprovementStore(store);
    now = 1_000_000_000_000;
    run(store);
    run(store);
  });
  afterEach(() => {
    if (saved.work === undefined) delete process.env.PIPELINE_IDLE_WORK;
    else process.env.PIPELINE_IDLE_WORK = saved.work;
    resetEntityForTesting();
  });

  it('remembers when a routine last ran, so a restart does not run it again', async () => {
    const submit = vi.fn(async () => ({ status: 'EXECUTED_SUCCESSFULLY' }));
    await entityWith(submit).reflect();
    expect(submit).toHaveBeenCalledTimes(1);

    const restarted = entityWith(submit);
    expect(restarted.getVitals().routines.reflect.lastExecutedAt).toBe(now);
    expect(restarted.getVitals().routines.reflect.status).toBe('completed');
  });

  it('does not start any routine after a restart when each ran moments ago', async () => {
    process.env.PIPELINE_IDLE_WORK = '1';
    const all = Object.fromEntries(ROUTINE_NAMES.map((n) => [n, { lastExecutedAt: now - 1000, status: 'completed' }])) as unknown as Routines;
    metaRoutineStore(() => store).save(all);
    const submit = vi.fn(async () => ({ status: 'EXECUTED_SUCCESSFULLY' }));
    await entityWith(submit).idle();
    expect(submit).not.toHaveBeenCalled();
  });

  it('counts a run that ended FAILED_EXECUTION as a failure, backs off, and raises one alert at the threshold', async () => {
    const submit = vi.fn(async () => ({ status: 'FAILED_EXECUTION', error: 'Name what to improve as targetDirectory' }));
    const alerts = { raise: vi.fn(), resolve: vi.fn() };
    const entity = entityWith(submit, alerts);

    for (let i = 1; i <= BREAKER_THRESHOLD + 2; i++) {
      await entity.reflect();
      const r = entity.getVitals().routines.reflect;
      expect(r.status).toBe('failed');
      expect(r.consecutiveFailures).toBe(i);
      now += 1000;
    }
    expect(alerts.raise).toHaveBeenCalledTimes(1);
    expect(alerts.raise.mock.calls[0][0]).toMatchObject({ key: 'routine-suspended:reflect', kind: 'routine_suspended' });
    // The wait is now the cap, and it is remembered by a restarted entity
    const again = entityWith(submit, alerts).getVitals().routines.reflect;
    expect(again.consecutiveFailures).toBe(BREAKER_THRESHOLD + 2);
    expect(routineDue(again, ROUTINE_COOLDOWN_MS.reflect, now + MAX_BACKOFF_MS - 10_000)).toBe(false);
  });

  it('clears the failure count and the alert on the next success', async () => {
    const submit = vi.fn();
    const alerts = { raise: vi.fn(), resolve: vi.fn() };
    const entity = entityWith(submit, alerts);
    submit.mockResolvedValue({ status: 'FAILED_EXECUTION', error: 'x' });
    for (let i = 0; i < BREAKER_THRESHOLD; i++) await entity.reflect();
    submit.mockResolvedValue({ status: 'EXECUTED_SUCCESSFULLY' });
    await entity.reflect();
    const r = entity.getVitals().routines.reflect;
    expect(r.status).toBe('completed');
    expect(r.consecutiveFailures).toBeUndefined();
    expect(alerts.resolve).toHaveBeenCalledWith('routine-suspended:reflect');
  });

  it('does not reflect on its own earlier failures', async () => {
    resetEntityForTesting();
    store = new ImprovementStore(':memory:');
    useImprovementStore(store);
    for (let i = 0; i < 10; i++) selfRun(store);
    const submit = vi.fn(async () => ({ status: 'EXECUTED_SUCCESSFULLY' }));
    expect(await entityWith(submit).reflect()).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('lessons', () => {
  const base = { workspace: '/w', outcome: 'failed' as const, route: 'ENGINEERING_FEATURE', files: [] };

  it('keeps one of several rewordings of the same advice', () => {
    const store = new LessonStore(':memory:');
    const a = store.record({ ...base, title: 'a', text: 'When running self-reflection tasks always name the targetDirectory as profile and agent, for example my-team/engineer.' });
    const b = store.record({ ...base, title: 'b', text: 'When running self-reflection tasks always name the targetDirectory as profile and agent, for example my-team/software.' });
    expect(a).toBeDefined();
    expect(b).toBeUndefined();
    expect(store.count('/w')).toBe(1);
  });

  it('keeps lessons that are about different things', () => {
    const store = new LessonStore(':memory:');
    expect(store.record({ ...base, title: 'a', text: 'The migration must enable row level security before the model is queried.' })).toBeDefined();
    expect(store.record({ ...base, title: 'b', text: 'Vite aliases were removed so the UI build needs none of the core shims.' })).toBeDefined();
  });

  it('marks unverified lessons and leaves them out when asked', () => {
    const store = new LessonStore(':memory:');
    store.record({ ...base, title: 'checked', text: 'Run the typecheck after editing the board service.', verified: true });
    store.record({ ...base, title: 'auto', text: 'Automatic post-mortem (unverified): prefer smaller commits.', verified: false });
    expect(store.recent('/w', 10)).toHaveLength(2);
    expect(store.recent('/w', 10, { verifiedOnly: true }).map((l) => l.title)).toEqual(['checked']);
    expect(store.recall('/w', 'typecheck commits', 10, { verifiedOnly: true }).map((l) => l.title)).toEqual(['checked']);
    expect(store.recent('/w', 10).find((l) => l.title === 'auto')?.verified).toBe(false);
  });

  it('purges what the self-maintenance loop left and marks the other automatic lessons unverified', () => {
    const store = new LessonStore(':memory:');
    store.record({ ...base, route: 'REFLECT_PROMPT', title: 'junk', text: 'Automatic post-mortem (unverified): name the targetDirectory.' });
    store.record({ ...base, route: 'synthesized-directive', title: 'junk synth', text: 'Automatic synthesis of earlier lessons (unverified): always give targetDirectory.' });
    store.record({ ...base, title: 'real auto', text: 'Automatic post-mortem (unverified): the build script is slow on first run.' });
    store.record({ ...base, title: 'human', text: 'Prefer the repository helper for path handling.' });
    expect(store.purgeSelfMaintenance()).toBe(2);
    expect(store.markAutomaticUnverified()).toBe(1);
    expect(store.recent('/w', 10, { verifiedOnly: true }).map((l) => l.title)).toEqual(['human']);
  });
});

describe('audit trail', () => {
  const job = (n: number) => ({
    runId: `r${n}`,
    tenantId: 't',
    workflowName: 'BASH_COMMAND',
    taskTree: { command: `echo ${n}` },
    tokenCount: 0,
    durationMs: n,
    actorId: 'system:telemetry',
    timestamp: new Date(1_700_000_000_000 + n).toISOString(),
  });
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audit-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('survives a restart and chains its rows', () => {
    const file = join(dir, 'audit.db');
    const first = new AuditStore(file);
    first.append(job(1));
    first.append(job(2));
    first.close();

    const second = new AuditStore(file);
    second.append(job(3));
    expect(second.count()).toBe(3);
    expect(second.recent({ limit: 1 })[0].runId).toBe('r3');
    expect(second.verify()).toEqual({ ok: true, checked: 3 });
    second.close();
  });

  it('shows a row that was edited after the fact', () => {
    const file = join(dir, 'audit.db');
    const store = new AuditStore(file);
    for (const n of [1, 2, 3]) store.append(job(n));
    store.close();

    const raw = new Database(file);
    raw.prepare(`UPDATE audit_log SET task_tree = '{"command":"echo nothing to see"}' WHERE id = 2`).run();
    raw.close();

    const check = new AuditStore(file);
    expect(check.verify()).toEqual({ ok: false, checked: 1, brokenAt: 2 });
    check.close();
  });

  it('shows a row that was removed from the middle', () => {
    const file = join(dir, 'audit.db');
    const store = new AuditStore(file);
    for (const n of [1, 2, 3]) store.append(job(n));
    store.close();
    const raw = new Database(file);
    raw.prepare('DELETE FROM audit_log WHERE id = 2').run();
    raw.close();
    const check = new AuditStore(file);
    expect(check.verify().ok).toBe(false);
    check.close();
  });

  it('prunes the oldest rows past the limit and the rest still verify', () => {
    const store = new AuditStore(':memory:', 3);
    for (let n = 1; n <= 6; n++) store.append(job(n));
    expect(store.prune()).toBe(3);
    expect(store.recent({ limit: 10 }).map((r) => r.runId)).toEqual(['r6', 'r5', 'r4']);
    expect(store.verify().ok).toBe(true);
  });

  it('is written through the queue, and the in-process window is bounded', async () => {
    const queue = new AuditQueue();
    const store = new AuditStore(':memory:');
    queue.attach(store);
    await queue.add('archive', job(1));
    expect(store.count()).toBe(1);
    expect(queue.durable).toBe(true);

    const plain = new AuditQueue();
    for (let n = 0; n < AUDIT_WINDOW + 25; n++) await plain.add('archive', job(n));
    expect(plain.jobs).toHaveLength(AUDIT_WINDOW);
    expect(plain.jobs[plain.jobs.length - 1].runId).toBe(`r${AUDIT_WINDOW + 24}`);
  });

  it('never makes the work fail when the file cannot be written', async () => {
    const queue = new AuditQueue();
    const broken = new AuditStore(':memory:');
    vi.spyOn(broken, 'append').mockImplementation(() => {
      throw new Error('disk full');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    queue.attach(broken);
    await expect(queue.add('archive', job(1))).resolves.toBeDefined();
    await queue.add('archive', job(2));
    expect(err).toHaveBeenCalledTimes(1); // said once
    err.mockRestore();
  });
});

describe('webhook authentication', () => {
  const saved = process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
  beforeEach(() => delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED);
  afterEach(() => {
    if (saved === undefined) delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
    else process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED = saved;
  });

  const sign = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  it('compares secrets without accepting empty or different ones', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(false);
    expect(safeEqual(undefined, 'abc')).toBe(false);
  });

  it('verifies a signature over the exact bytes, and rejects a changed body or a malformed header', () => {
    const body = '{"a": 1}';
    expect(verifyHmacSha256('s', body, sign('s', body))).toBe(true);
    expect(verifyHmacSha256('s', '{"a":1}', sign('s', body))).toBe(false);
    expect(verifyHmacSha256('s', body, 'sha256=zz')).toBe(false);
    expect(verifyHmacSha256('s', body, undefined)).toBe(false);
  });

  it('reads the override from the environment', () => {
    expect(allowUnsignedWebhooks({})).toBe(false);
    expect(allowUnsignedWebhooks({ PIPELINE_WEBHOOK_ALLOW_UNSIGNED: '1' } as any)).toBe(true);
  });

  it('GitHub: without a secret nothing verifies, with one the raw body must be given and signed', async () => {
    const body = '{"action":"opened"}';
    expect(new GitHubListener({}).verifySignature(body, undefined)).toBe(false);
    process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED = '1';
    expect(new GitHubListener({}).verifySignature(body, undefined)).toBe(true);
    delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;

    const listener = new GitHubListener({ webhookSecret: 's' }, async () => 'task-1');
    expect((await listener.handleWebhook('ping', {} as any, sign('s', body))).message).toMatch(/not provided/);
    expect((await listener.handleWebhook('ping', {} as any, sign('wrong', body), body)).message).toMatch(/Invalid webhook signature/);
    expect((await listener.handleWebhook('ping', {} as any, sign('s', body), body)).message).not.toMatch(/signature/);
  });

  it('Telegram: refuses a webhook with no secret configured, and a wrong secret', async () => {
    const open = new TelegramAdapter({ token: 't' });
    expect((await open.handleWebhookPayload({}, undefined)).status).toBe(401);
    const guarded = new TelegramAdapter({ token: 't', webhookSecret: 'good' });
    expect((await guarded.handleWebhookPayload({}, 'bad')).status).toBe(401);
    expect((await guarded.handleWebhookPayload({}, 'good')).ok).toBe(true);
  });

  it('gateway: refuses HTTP webhooks that cannot be authenticated, accepts the ones that can', async () => {
    const make = (...adapters: any[]) => new ChannelGateway({ adapters, config: { enabled: [], credentials: new Map() } as any } as any);
    const noSecret = make(new WebhookAdapter());
    expect((await noSecret.handleWebhook('webhook', { text: 'hi' })).status).toBe(401);

    const withSecret = make(new WebhookAdapter({ secret: 'k' }));
    expect((await withSecret.handleWebhook('webhook', { text: 'hi' }, { 'x-webhook-secret': 'nope' })).status).toBe(401);
    expect((await withSecret.handleWebhook('webhook', { text: 'hi' }, { 'x-webhook-secret': 'k' })).ok).toBe(true);

    // Slack keeps a signing secret but does not verify requests with it
    const slack = make(new SlackAdapter({ signingSecret: 'x' } as any));
    expect((await slack.handleWebhook('slack', { text: 'hi' })).status).toBe(401);
  });
});

describe('POST /api/daemon/github/webhook', () => {
  let server: http.Server;
  let baseUrl: string;
  const secret = 'route-secret';
  const body = JSON.stringify({ action: 'opened', issue: { number: 7, title: 'x', html_url: 'https://github.com/o/r/issues/7' } });
  const send = (headers: Record<string, string>, payload = body) =>
    fetch(`${baseUrl}/api/daemon/github/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'issues', ...headers }, body: payload });

  beforeEach(async () => {
    delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
    resetSharedDaemon();
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    resetSharedDaemon();
  });

  const listen = async (githubSecret?: string) => {
    getSharedDaemon({ pollers: { github: { repo: 'o/r', webhookSecret: githubSecret } } } as any);
    server = createServer(new InitiativeService({ workspaceRoot: process.cwd() }), { catalog: () => ({ agents: [], stages: [], gates: [] }) });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
        resolve();
      })
    );
  };

  it('refuses when no secret is configured', async () => {
    await listen(undefined);
    expect((await send({})).status).toBe(401);
  });

  it('refuses an unsigned or wrongly signed request, accepts a correctly signed one', async () => {
    await listen(secret);
    expect((await send({})).status).toBe(401);
    expect((await send({ 'x-hub-signature-256': `sha256=${createHmac('sha256', 'other').update(body).digest('hex')}` })).status).toBe(401);
    const ok = await send({ 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` });
    expect(ok.status).toBe(200);
  });
});
