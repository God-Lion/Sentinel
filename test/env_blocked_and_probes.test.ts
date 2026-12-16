import { describe, it, expect, afterEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService, type BoardLauncher } from '../src/core/board/service.js';
import { Autopilot } from '../src/core/board/autopilot.js';
import { Alerts } from '../src/core/board/alerts.js';
import {
  EnvironmentBlockedError,
  isEnvironmentBlocked,
  parseEnvProbes,
  runEnvProbes,
  sweepBlockedTasks,
} from '../src/core/board/env_probe.js';
import { outcomeOf } from '../src/core/board/outcome.js';
import { isProviderTrouble } from '../src/core/board/failures.js';
import type { TaskRecord } from '../src/core/board/store_types.js';

function stubLauncher(overrides: Partial<BoardLauncher> = {}): BoardLauncher {
  return {
    defaultApp: () => 'godlion',
    validate: () => {},
    assignableAgents: () => ['software-engineer', 'code-reviewer'],
    hasGate: () => true,
    activeRuns: () => 0,
    launch: async () => ({ report: { status: 'COMPLETED', summary: 'ok' }, events: [] }),
    isActive: () => false,
    cancel: () => ({ status: 'CANCELLED' }),
    ...overrides,
  };
}

describe('environment probes and blocked_by_env status', () => {
  const stores: BoardStore[] = [];
  const open = () => {
    const s = new BoardStore(':memory:');
    stores.push(s);
    return s;
  };
  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
  });

  it('validates envProbes payloads and rejects invalid entries', () => {
    expect(parseEnvProbes(undefined)).toBeNull();
    expect(parseEnvProbes([])).toBeNull();
    expect(
      parseEnvProbes([
        { kind: 'tcp', host: '127.0.0.1', port: 5432, label: 'Postgres' },
        { kind: 'http', url: 'http://localhost:8080/health', expectedStatus: 200 },
        { kind: 'command', command: 'docker', args: ['info'] },
      ])
    ).toHaveLength(3);

    expect(() => parseEnvProbes('nope')).toThrow(/array/);
    expect(() => parseEnvProbes([{ kind: 'tcp', host: 'localhost', port: 70000 }])).toThrow(/port/);
    expect(() => parseEnvProbes([{ kind: 'http', url: 'ftp://example.com' }])).toThrow(/http/);
    expect(() => parseEnvProbes([{ kind: 'command', command: '' }])).toThrow(/command/);
  });

  it('runs tcp, http, and command probes using injected checks', async () => {
    const okResult = await runEnvProbes(
      [
        { kind: 'tcp', host: '127.0.0.1', port: 5432, label: 'DB' },
        { kind: 'http', url: 'http://127.0.0.1:8080/health', expectedStatus: 200, label: 'API' },
        { kind: 'command', command: 'node', args: ['--version'], label: 'Node' },
      ],
      {
        checkTcp: async () => {},
        fetch: (async () => new Response('ok', { status: 200 })) as typeof fetch,
        checkCommand: async () => {},
      }
    );
    expect(okResult.ok).toBe(true);
    expect(okResult.failed).toEqual([]);

    const failResult = await runEnvProbes(
      [
        { kind: 'tcp', host: '127.0.0.1', port: 5432, label: 'DB' },
        { kind: 'http', url: 'http://127.0.0.1:8080/health', expectedStatus: 200, label: 'API' },
      ],
      {
        checkTcp: async () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
        },
        fetch: (async () => new Response('down', { status: 503 })) as typeof fetch,
      }
    );
    expect(failResult.ok).toBe(false);
    expect(failResult.failed).toHaveLength(2);
    expect(failResult.summary).toContain('DB: connect ECONNREFUSED');
    expect(failResult.summary).toContain('API: expected HTTP 200, got 503');
  });

  it('distinguishes local environment failures from LLM provider trouble and task failures', () => {
    expect(isEnvironmentBlocked(new EnvironmentBlockedError('Postgres down')).blocked).toBe(true);
    expect(isEnvironmentBlocked(new Error('the checks could not run (2 connection or missing-command error(s))')).blocked).toBe(true);
    expect(
      isEnvironmentBlocked(undefined, {
        status: 'FAILED_EXECUTION',
        summary: 'Quality gate failed',
        qualityGateResult: { findings: ['ECONNREFUSED 127.0.0.1:5432 during verification'] },
      }).blocked
    ).toBe(true);

    // Provider outages (429 / external network) stay provider trouble, not blocked_by_env
    const rateLimit = new Error('429 RESOURCE_EXHAUSTED');
    expect(isProviderTrouble(rateLimit)).toBe(true);
    expect(isEnvironmentBlocked(rateLimit).blocked).toBe(false);

    // Plain test failures are task failures, not blocked_by_env
    expect(isEnvironmentBlocked(new Error('AssertionError: expected 1 to equal 2')).blocked).toBe(false);
  });

  it('transitions failed environment runs to blocked_by_env via outcomeOf without counting as Autopilot failure', async () => {
    const store = open();
    const alerts = new Alerts({ keep: 20 });
    let now = 1_000_000;
    const launcher = stubLauncher({
      launch: async () => ({
        report: {
          status: 'FAILED_EXECUTION',
          summary: 'Quality gate failed: the checks could not run (database is not up)',
        },
        events: [],
      }),
    });
    const service = new BoardService({ store, launcher, alerts, now: () => now });
    const autopilot = new Autopilot({ board: service, store, launcher, alerts, now: () => now, maxConsecutiveFailures: 2 });

    const t = service.create('godlion', {
      title: 'Run integration tests',
      description: 'Run DB integration tests',
      status: 'todo',
      assignee: { kind: 'team' },
    });

    const outcome = outcomeOf(store.get(t.id)! as TaskRecord, await launcher.launch('godlion', {}), now, now, false);
    expect(outcome.status).toBe('blocked_by_env');
    expect(outcome.envBlocked).toBe(true);

    service.saveSettings({ autopilotEnabled: true });
    await autopilot.tick();
    await service.settled();

    expect(service.get(t.id).status).toBe('blocked_by_env');
    expect(autopilot.status().failures).toBe(0);
    expect(autopilot.status().providerFailures).toBe(0);
    expect(autopilot.status().enabled).toBe(true);
    expect(alerts.recent().some((a) => a.kind === 'env_blocked' && a.resolvedAt === null)).toBe(true);
  });

  it('re-queues blocked_by_env tasks when probes pass during sweepBlockedTasks', async () => {
    const store = open();
    const alerts = new Alerts({ keep: 20 });
    let now = 1_000_000;
    const service = new BoardService({ store, launcher: stubLauncher(), alerts, now: () => now });
    service.saveSettings({ envRetryMinutes: 5 });

    const created = service.create('godlion', {
      title: 'Needs local DB',
      description: 'Verify Postgres migrations',
      status: 'todo',
      assignee: { kind: 'team' },
      envProbes: [{ kind: 'tcp', host: '127.0.0.1', port: 5432, label: 'Postgres' }],
    });
    store.update(created.id, { status: 'blocked_by_env', note: 'DB down', finishedAt: now }, now);
    alerts.raise({ key: `env-blocked:${created.id}`, kind: 'env_blocked', severity: 'warning', title: 'Blocked', detail: 'DB down' });

    // Before envRetryMinutes has elapsed: stays blocked
    now += 2 * 60_000;
    const early = await sweepBlockedTasks(store, alerts, () => now, () => {}, async () => ({ ok: true, failed: [], summary: '' }));
    expect(early).toBe(0);
    expect(service.get(created.id).status).toBe('blocked_by_env');

    // After envRetryMinutes with failing probe: stays blocked with updated note
    now += 4 * 60_000;
    const stillDown = await sweepBlockedTasks(store, alerts, () => now, () => {}, async () => ({
      ok: false,
      failed: [{ label: 'Postgres', reason: 'ECONNREFUSED' }],
      summary: 'Postgres: ECONNREFUSED',
    }));
    expect(stillDown).toBe(0);
    expect(service.get(created.id).status).toBe('blocked_by_env');
    expect(service.get(created.id).note).toContain('Postgres: ECONNREFUSED');

    // After another envRetryMinutes with passing probe: re-queued to todo and alert resolved
    now += 6 * 60_000;
    const recovered = await sweepBlockedTasks(store, alerts, () => now, () => {}, async () => ({ ok: true, failed: [], summary: '' }));
    expect(recovered).toBe(1);
    expect(service.get(created.id).status).toBe('todo');
    expect(alerts.recent().find((a) => a.key === `env-blocked:${created.id}`)?.resolvedAt).not.toBeNull();
  });
});
