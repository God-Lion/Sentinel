import { describe, it, expect } from 'vitest';
import { Alerts, alertsFromEnv, webhookFrom, type AlertInput } from '../src/core/board/alerts.js';
import { backoffMs, isProviderTrouble } from '../src/core/board/failures.js';

const input = (extra: Partial<AlertInput> = {}): AlertInput => ({ key: 'k', kind: 'approval_waiting', severity: 'warning', title: 'Something is waiting', ...extra });

describe('isProviderTrouble', () => {
  it.each([
    'software-engineer failed: API 503 Service Unavailable',
    'pm failed: 429 Too Many Requests',
    'architect failed: RESOURCE_EXHAUSTED: quota exceeded for the day',
    'ceo failed: fetch failed',
    'ceo failed: connect ECONNREFUSED 127.0.0.1:1234',
    'x failed: model is overloaded',
    'x failed: API 402 insufficient balance',
  ])('says the provider is at fault for %s', (message) => {
    expect(isProviderTrouble(new Error(message))).toBe(true);
  });

  it.each([
    'quality gate failed: tests did not pass',
    'software-engineer failed: Max number of llm calls (rate limit of 40) was reached',
    'Path escapes the workspace',
    '',
  ])('says the work is at fault for %j', (message) => {
    expect(isProviderTrouble(new Error(message))).toBe(false);
  });

  it('never calls a stop provider trouble', () => {
    const stop = Object.assign(new Error('429 while stopping'), { name: 'RunCancelledError' });
    expect(isProviderTrouble(stop)).toBe(false);
  });

  it('reads a plain string and an object with a message', () => {
    expect(isProviderTrouble('fetch failed')).toBe(true);
    expect(isProviderTrouble({ message: 'API 503' })).toBe(true);
    expect(isProviderTrouble(undefined)).toBe(false);
  });
});

describe('backoffMs', () => {
  it('doubles from a minute to half an hour', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => backoffMs(n) / 60_000)).toEqual([1, 2, 4, 8, 16, 30, 30]);
  });

  it('treats nothing or less as the first failure', () => {
    expect(backoffMs(0)).toBe(60_000);
    expect(backoffMs(-3)).toBe(60_000);
  });
});

describe('webhookFrom', () => {
  it('accepts http and https URLs only', () => {
    expect(webhookFrom('https://hooks.example.com/abc')).toBe('https://hooks.example.com/abc');
    expect(webhookFrom(' http://localhost:9000/x ')).toBe('http://localhost:9000/x');
    expect(webhookFrom('file:///etc/passwd')).toBeUndefined();
    expect(webhookFrom('not a url')).toBeUndefined();
    expect(webhookFrom('')).toBeUndefined();
    expect(webhookFrom(undefined)).toBeUndefined();
  });
});

describe('Alerts', () => {
  const make = (options: ConstructorParameters<typeof Alerts>[0] = {}) => {
    let clock = 1_000_000;
    const logs: string[] = [];
    const alerts = new Alerts({ now: () => clock, log: (_l, m) => logs.push(m), ...options });
    return { alerts, logs, advance: (ms: number) => (clock += ms), now: () => clock };
  };

  it('says a condition once however often it is checked, then again after its repeat interval', () => {
    const { alerts, advance } = make();
    expect(alerts.raise(input({ repeatAfterMs: 60_000 }))).toBe(true);
    expect(alerts.raise(input({ repeatAfterMs: 60_000 }))).toBe(false);
    advance(59_000);
    expect(alerts.raise(input({ repeatAfterMs: 60_000 }))).toBe(false);
    advance(1_000);
    expect(alerts.raise(input({ repeatAfterMs: 60_000 }))).toBe(true);
    expect(alerts.recent()).toHaveLength(2);
  });

  it('says an alert without a repeat interval once, until it is resolved', () => {
    const { alerts, advance } = make();
    expect(alerts.raise(input())).toBe(true);
    advance(10 * 24 * 3_600_000);
    expect(alerts.raise(input())).toBe(false);
    alerts.resolve('k');
    expect(alerts.recent()[0].resolvedAt).not.toBeNull();
    expect(alerts.raise(input())).toBe(true);
  });

  it('keeps different keys apart', () => {
    const { alerts } = make();
    expect(alerts.raise(input({ key: 'a' }))).toBe(true);
    expect(alerts.raise(input({ key: 'b' }))).toBe(true);
  });

  it('keeps only the newest alerts', () => {
    const { alerts } = make({ keep: 3 });
    for (let i = 0; i < 5; i++) alerts.raise(input({ key: `k${i}`, title: `alert ${i}` }));
    expect(alerts.recent().map((a) => a.title)).toEqual(['alert 2', 'alert 3', 'alert 4']);
  });

  it('writes to the log, and cleans what it says', () => {
    const { alerts, logs } = make();
    alerts.raise(input({ title: 'Run   waiting', detail: 'Authorization: Bearer abc.def.ghi-secret-value' }));
    expect(logs[0]).toContain('Run waiting');
    expect(logs[0]).not.toContain('abc.def.ghi-secret-value');
  });

  it('ignores a resolve for something that was never raised', () => {
    const { alerts } = make();
    expect(() => alerts.resolve('nothing')).not.toThrow();
  });

  describe('with a webhook', () => {
    const okFetch = () => {
      const calls: Array<{ url: string; body: Record<string, any>; method: string }> = [];
      const fn = (async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)), method: String(init.method) });
        return { ok: true, status: 200 } as Response;
      }) as unknown as typeof fetch;
      return { fn, calls };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('posts the alert as JSON that Slack and Discord accept as it is', async () => {
      const { fn, calls } = okFetch();
      const { alerts } = make({ webhookUrl: 'https://hooks.example.com/x', fetch: fn });
      expect(alerts.webhook).toBe(true);
      alerts.raise(input({ title: 'Needs you', detail: 'Waiting 2 h.' }));
      await settle();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ url: 'https://hooks.example.com/x', method: 'POST' });
      expect(calls[0].body).toMatchObject({ kind: 'approval_waiting', severity: 'warning', title: 'Needs you', key: 'k' });
      expect(calls[0].body.text).toBe('[agent_pipline] Needs you - Waiting 2 h.');
      expect(calls[0].body.content).toBe(calls[0].body.text);
      expect(alerts.recent()[0].delivered).toBe(true);
    });

    it('does not post a repeated alert', async () => {
      const { fn, calls } = okFetch();
      const { alerts } = make({ webhookUrl: 'https://hooks.example.com/x', fetch: fn });
      alerts.raise(input());
      alerts.raise(input());
      await settle();
      expect(calls).toHaveLength(1);
    });

    it('logs a webhook that fails, never throws, and tries again a minute later, not at every check', async () => {
      let attempts = 0;
      const failing = (async () => {
        attempts++;
        throw new Error('fetch failed');
      }) as unknown as typeof fetch;
      const { alerts, logs, advance } = make({ webhookUrl: 'https://hooks.example.com/x', fetch: failing, retryMs: 60_000 });
      expect(alerts.raise(input())).toBe(true);
      await settle();
      expect(logs.some((l) => l.includes('could not send'))).toBe(true);
      expect(alerts.recent()[0].delivered).toBe(false);
      expect(alerts.raise(input())).toBe(false);
      advance(60_000);
      expect(alerts.raise(input())).toBe(true);
      await settle();
      expect(attempts).toBe(2);
    });

    it('counts an error status as a failure', async () => {
      const refusing = (async () => ({ ok: false, status: 500 }) as Response) as unknown as typeof fetch;
      const { alerts, logs } = make({ webhookUrl: 'https://hooks.example.com/x', fetch: refusing });
      alerts.raise(input());
      await settle();
      expect(logs.some((l) => l.includes('answered 500'))).toBe(true);
      expect(alerts.recent()[0].delivered).toBe(false);
    });

    describe('circuit breaker', () => {
      const counting = (status: number) => {
        const state = { attempts: 0 };
        const fn = (async () => {
          state.attempts++;
          return { ok: false, status } as Response;
        }) as unknown as typeof fetch;
        return { fn, state };
      };

      it('stops hitting a webhook that answers 404 after the first try, and says why once', async () => {
        const { fn, state } = counting(404);
        const { alerts, logs, advance } = make({ webhookUrl: 'https://hooks.example.com/gone', fetch: fn, retryMs: 60_000 });
        for (let i = 0; i < 5; i++) {
          alerts.raise(input({ key: `k${i}`, title: `alert ${i}` }));
          await settle();
          advance(60_000);
        }
        expect(state.attempts).toBe(1);
        expect(logs.filter((l) => l.includes('is gone (404/410)'))).toHaveLength(1);
        expect(alerts.webhookBreaker()).toMatchObject({ open: true, failures: 1 });
        // the alerts themselves are still kept and logged
        expect(alerts.recent()).toHaveLength(5);
      });

      it('opens after repeated failures, then probes once after the cooldown', async () => {
        const { fn, state } = counting(500);
        const { alerts, advance } = make({ webhookUrl: 'https://hooks.example.com/x', fetch: fn, breakerThreshold: 3, breakerCooldownMs: 300_000, retryMs: 1_000 });
        for (let i = 0; i < 6; i++) {
          alerts.raise(input({ key: `k${i}` }));
          await settle();
          advance(1_000);
        }
        expect(state.attempts).toBe(3);
        expect(alerts.webhookBreaker().open).toBe(true);

        advance(300_000);
        expect(alerts.webhookBreaker().open).toBe(false);
        alerts.raise(input({ key: 'probe' }));
        await settle();
        expect(state.attempts).toBe(4);
        // the probe failed: the circuit is open again, for twice as long
        const reopened = alerts.webhookBreaker();
        expect(reopened.open).toBe(true);
        advance(300_000);
        expect(alerts.webhookBreaker().open).toBe(true);
      });

      it('closes again, and resets, when a probe gets through', async () => {
        let status = 500;
        const fn = (async () => ({ ok: status < 400, status }) as Response) as unknown as typeof fetch;
        const { alerts, logs, advance } = make({ webhookUrl: 'https://hooks.example.com/x', fetch: fn, breakerThreshold: 2, breakerCooldownMs: 60_000, retryMs: 1_000 });
        for (let i = 0; i < 2; i++) {
          alerts.raise(input({ key: `k${i}` }));
          await settle();
          advance(1_000);
        }
        expect(alerts.webhookBreaker().open).toBe(true);
        status = 200;
        advance(60_000);
        alerts.raise(input({ key: 'back' }));
        await settle();
        expect(alerts.webhookBreaker()).toEqual({ open: false, failures: 0, retryAt: null });
        expect(logs.some((l) => l.includes('works again'))).toBe(true);
        expect(alerts.recent().at(-1)?.delivered).toBe(true);
      });
    });
  });

  describe('alertsFromEnv', () => {
    it('uses the webhook the environment names', () => {
      expect(alertsFromEnv({ PIPELINE_ALERT_WEBHOOK: 'https://hooks.example.com/x' }, () => undefined).webhook).toBe(true);
    });

    it('has none without one, and says so when the setting is not a URL', () => {
      const logs: string[] = [];
      expect(alertsFromEnv({}, (_l, m) => logs.push(m)).webhook).toBe(false);
      expect(logs).toEqual([]);
      expect(alertsFromEnv({ PIPELINE_ALERT_WEBHOOK: 'C:\\hook.txt' }, (_l, m) => logs.push(m)).webhook).toBe(false);
      expect(logs[0]).toContain('not an http(s) URL');
    });
  });
});
