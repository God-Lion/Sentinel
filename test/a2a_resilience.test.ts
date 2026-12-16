import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  A2AAuditLog,
  A2ADispatcher,
  CapabilityRegistry,
  CircuitBreaker,
  RegistryEntrySchema,
  backoffDelay,
  createContext,
  createTask,
  formatCorrection,
  isTransientError,
  loadRegistry,
  parseA2AMessage,
  profilesListTool,
  receiveMessage,
  replyFailure,
  replySuccess,
  createA2ARuntime,
  useA2ARuntime,
  type A2AMessage,
  type DelegationReport,
  type DelegationService,
  type RegistryEntry,
} from '../src/core/a2a/index.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { runInScope } from '../src/core/runtime/run_scope.js';

type EntryInput = Omit<Partial<RegistryEntry>, 'access'> & { access?: Partial<RegistryEntry['access']> };
const entry = (id: string, extra: EntryInput = {}): RegistryEntry =>
  RegistryEntrySchema.parse({ id, summary: id, capabilities: [`${id}-work`], sla: { typical_seconds: 1, max_seconds: 600 }, ...extra });
const owner = { id: 'owner-1', roles: ['owner'], attributes: {} };
const taskTo = (recipient: string, extra: Record<string, unknown> = {}) =>
  createTask({ sender: 'assistant', recipient, instruction: 'Do the thing', context: createContext({ principal: owner }), ...extra });

describe('SERAPH backoff', () => {
  const policy = { maxAttempts: 4, baseMs: 100, maxMs: 1000 };

  it('grows exponentially up to a ceiling, with a random wait below it (full jitter)', () => {
    expect(backoffDelay(1, policy, () => 0.999)).toBe(99);
    expect(backoffDelay(2, policy, () => 0.999)).toBe(199);
    expect(backoffDelay(3, policy, () => 0.999)).toBe(399);
    expect(backoffDelay(10, policy, () => 0.999)).toBe(999);
    expect(backoffDelay(3, policy, () => 0)).toBe(0);
  });

  it('is spread out: callers that fail together do not retry together', () => {
    const waits = new Set(Array.from({ length: 50 }, () => backoffDelay(3, policy)));
    expect(waits.size).toBeGreaterThan(10);
    expect(Math.max(...waits)).toBeLessThan(400);
  });

  it('retries "not now" failures and not the rest', () => {
    for (const err of [new ServiceError(503, 'busy'), Object.assign(new Error('x'), { status: 429 }), new Error('connect ECONNREFUSED 127.0.0.1:1234'), new Error('provider overloaded'), new Error('RESOURCE_EXHAUSTED: quota')]) {
      expect(isTransientError(err)).toBe(true);
    }
    for (const err of [new ServiceError(400, 'bad initiative'), new ServiceError(404, 'unknown'), new Error('TypeError: x is undefined'), new ServiceError(409, 'already running')]) {
      expect(isTransientError(err)).toBe(false);
    }
  });
});

describe('SERAPH circuit breaker', () => {
  const make = () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 3, openMs: 1000, now: () => now });
    return { breaker, advance: (ms: number) => (now += ms) };
  };

  it('opens after consecutive failures and refuses work, saying when to come back', () => {
    const { breaker, advance } = make();
    for (let i = 0; i < 2; i++) (breaker.allow(), breaker.failure());
    expect(breaker.state).toBe('closed');
    breaker.allow();
    breaker.failure();
    expect(breaker.state).toBe('open');
    advance(400);
    expect(breaker.allow()).toEqual({ allowed: false, retryInMs: 600 });
  });

  it('a success in between resets the count', () => {
    const { breaker } = make();
    breaker.failure();
    breaker.failure();
    breaker.success();
    breaker.failure();
    breaker.failure();
    expect(breaker.state).toBe('closed');
  });

  it('lets one probe through after the wait, closes on its success, reopens on its failure', () => {
    const { breaker, advance } = make();
    for (let i = 0; i < 3; i++) breaker.failure();
    advance(1000);
    expect(breaker.state).toBe('half_open');
    expect(breaker.allow()).toEqual({ allowed: true });
    // While the probe is out, nobody else goes through
    expect(breaker.allow()).toMatchObject({ allowed: false });
    breaker.failure();
    expect(breaker.state).toBe('open');

    advance(1000);
    expect(breaker.allow()).toEqual({ allowed: true });
    breaker.success();
    expect(breaker.state).toBe('closed');
    expect(breaker.allow()).toEqual({ allowed: true });
  });

  it('frees the probe when it ended without saying anything about health', () => {
    const { breaker, advance } = make();
    for (let i = 0; i < 3; i++) breaker.failure();
    advance(1000);
    breaker.allow();
    breaker.release();
    expect(breaker.allow()).toEqual({ allowed: true });
  });
});

interface Scripted extends DelegationService {
  submitted: Array<Record<string, any>>;
}
/** A profile that answers from a script, one entry per submit: a report, or an error to throw. */
const scripted = (script: Array<DelegationReport | Error>, humanApproval: 'required' | 'none' = 'required'): Scripted => {
  const service: Scripted = {
    humanApproval,
    submitted: [],
    async submit(raw) {
      service.submitted.push(raw as Record<string, any>);
      const next = script[Math.min(service.submitted.length - 1, script.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
    cancel() {},
  };
  return service;
};
const OK: DelegationReport = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done' };

const setup = (services: Record<string, DelegationService>, entries: RegistryEntry[], options: Partial<ConstructorParameters<typeof A2ADispatcher>[0]> = {}) => {
  const audit = new A2AAuditLog();
  const waits: number[] = [];
  let now = 1_000_000;
  const dispatcher = new A2ADispatcher({
    directory: {
      get(name) {
        if (!(name in services)) throw new ServiceError(404, 'unknown');
        return { service: services[name] };
      },
    },
    registry: () => new CapabilityRegistry(entries),
    audit,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
    random: () => 0.5,
    retry: { maxAttempts: 3, baseMs: 100, maxMs: 1000 },
    breaker: { failureThreshold: 3, openMs: 60_000 },
    now: () => now,
    ...options,
  });
  return { dispatcher, audit, waits, advance: (ms: number) => (now += ms) };
};

describe('SERAPH dispatcher retries', () => {
  it('retries a transient failure with a jittered wait, as a new run each time, and succeeds', async () => {
    const svc = scripted([new ServiceError(503, 'provider overloaded'), new ServiceError(503, 'provider overloaded'), OK]);
    const { dispatcher, audit, waits } = setup({ alpha: svc }, [entry('alpha')]);
    const task = taskTo('alpha');
    const reply = await dispatcher.send(task);

    expect(reply.kind).toBe('result');
    expect(svc.submitted).toHaveLength(3);
    expect(svc.submitted.map((s) => s.initiativeId)).toEqual([expect.stringMatching(/^a2a-/), expect.stringMatching(/-r1$/), expect.stringMatching(/-r2$/)]);
    expect(new Set(svc.submitted.map((s) => s.initiativeId)).size).toBe(3);
    expect(waits).toEqual([50, 100]); // random() = 0.5 of ceilings 100 and 200

    const retries = audit.trace(task.trace_id).filter((r) => r.kind === 'negotiation_failure');
    expect(retries.map((r) => r.detail)).toMatchObject([{ attempt: 1, delay_ms: 50 }, { attempt: 2, delay_ms: 100 }]);
  });

  it('gives up after the last attempt with a retryable failure', async () => {
    const svc = scripted([new ServiceError(503, 'busy')]);
    const { dispatcher } = setup({ alpha: svc }, [entry('alpha')], { breaker: { failureThreshold: 10 } });
    const reply = await dispatcher.send(taskTo('alpha'));
    expect(svc.submitted).toHaveLength(3);
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'unavailable', retryable: true } });
  });

  it('does not retry what a retry cannot fix, or a run that ended in a verdict', async () => {
    const bad = scripted([new ServiceError(400, 'invalid initiative')]);
    expect(await setup({ alpha: bad }, [entry('alpha')]).dispatcher.send(taskTo('alpha'))).toMatchObject({ payload: { code: 'invalid_message' } });
    expect(bad.submitted).toHaveLength(1);

    const failed = scripted([{ status: 'FAILED_EXECUTION' }]);
    await setup({ alpha: failed }, [entry('alpha')]).dispatcher.send(taskTo('alpha'));
    expect(failed.submitted).toHaveLength(1);
  });

  it('never re-runs sensitive work on its own', async () => {
    const svc = scripted([new ServiceError(503, 'busy')]);
    const sensitive = entry('alpha', { access: { sensitive: true } });
    const reply = await setup({ alpha: svc }, [sensitive]).dispatcher.send(taskTo('alpha'));
    expect(svc.submitted).toHaveLength(1);
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'unavailable', retryable: true } });
  });
});

describe('SERAPH dispatcher circuit', () => {
  it('opens after repeated failures, then refuses work without calling the profile', async () => {
    const svc = scripted([new ServiceError(503, 'busy')]);
    const { dispatcher, audit } = setup({ alpha: svc }, [entry('alpha')], { retry: { maxAttempts: 1 } });
    for (let i = 0; i < 3; i++) await dispatcher.send(taskTo('alpha'));
    expect(dispatcher.circuitState('alpha')).toBe('open');
    expect(svc.submitted).toHaveLength(3);

    const task = taskTo('alpha');
    const reply = await dispatcher.send(task);
    expect(svc.submitted).toHaveLength(3);
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'unavailable', retryable: true } });
    expect((reply as { payload: { message: string } }).payload.message).toMatch(/given time to recover; try again in 60s/);
    expect(audit.trace(task.trace_id).at(-1)?.detail).toMatchObject({ status: 'failure', code: 'unavailable' });
  });

  it('probes once the wait has passed, and closes when the profile is back', async () => {
    const svc = scripted([new ServiceError(503, 'busy'), new ServiceError(503, 'busy'), new ServiceError(503, 'busy'), OK]);
    const { dispatcher, advance } = setup({ alpha: svc }, [entry('alpha')], { retry: { maxAttempts: 1 } });
    for (let i = 0; i < 3; i++) await dispatcher.send(taskTo('alpha'));
    advance(60_000);
    expect(dispatcher.circuitState('alpha')).toBe('half_open');
    expect((await dispatcher.send(taskTo('alpha'))).kind).toBe('result');
    expect(dispatcher.circuitState('alpha')).toBe('closed');
  });

  it('rejects high-entropy tasks while half_open, exclusively probing with low-entropy tasks and routing to degraded provider', async () => {
    const svc = scripted([
      new ServiceError(503, 'busy'),
      new ServiceError(503, 'busy'),
      new ServiceError(503, 'busy'),
      OK,
    ]);
    const { dispatcher, advance } = setup(
      { alpha: svc },
      [entry('alpha')],
      { retry: { maxAttempts: 1 }, degradedProvider: 'local' },
    );
    for (let i = 0; i < 3; i++) await dispatcher.send(taskTo('alpha'));
    expect(dispatcher.circuitState('alpha')).toBe('open');
    advance(60_000);
    expect(dispatcher.circuitState('alpha')).toBe('half_open');

    // Attempting a high-entropy, complex task while half_open should be intercepted/rejected
    const highEntropyTask = taskTo('alpha', {
      instruction: 'maybe perhaps overhaul everything and investigate why all files are broken and completely buggy and slow',
    });
    const highEntropyReply = await dispatcher.send(highEntropyTask);
    expect(highEntropyReply).toMatchObject({
      kind: 'error',
      payload: { code: 'unavailable', retryable: true },
    });
    expect((highEntropyReply as any).payload.message).toMatch(/waiting for low-entropy probe/);
    // Circuit is still half_open because high-entropy task was not permitted to probe
    expect(dispatcher.circuitState('alpha')).toBe('half_open');

    // Now send a low-entropy task ("status check")
    const lowEntropyTask = taskTo('alpha', {
      instruction: 'status check',
    });
    const probeReply = await dispatcher.send(lowEntropyTask);
    expect(probeReply.kind).toBe('result');
    // Successfully probed: circuit is now closed
    expect(dispatcher.circuitState('alpha')).toBe('closed');
  });

  it('is not tripped by tasks that are simply wrong', async () => {
    const svc = scripted([new ServiceError(400, 'invalid initiative')]);
    const { dispatcher } = setup({ alpha: svc }, [entry('alpha')]);
    for (let i = 0; i < 5; i++) await dispatcher.send(taskTo('alpha'));
    expect(dispatcher.circuitState('alpha')).toBe('closed');
  });
});

describe('SERAPH dispatcher fallback', () => {
  it('hands the task to the fallback profile when the primary is unavailable, and the reply comes from it', async () => {
    const primary = scripted([new ServiceError(503, 'busy')]);
    const backup = scripted([OK]);
    const { dispatcher, audit } = setup({ alpha: primary, beta: backup }, [entry('alpha', { fallback_to: 'beta' }), entry('beta')], { retry: { maxAttempts: 2 } });
    const task = taskTo('alpha', { target: { mode: 'workflow' } });
    const reply = await dispatcher.send(task);

    expect(reply).toMatchObject({ kind: 'result', sender: 'beta', recipient: 'assistant', task_id: task.task_id });
    expect(primary.submitted).toHaveLength(2);
    expect(backup.submitted).toHaveLength(1);
    const log = audit.trace(task.trace_id);
    expect(log.find((r) => r.reason?.includes('handing the task to beta'))).toMatchObject({ kind: 'negotiation_failure', detail: { fallback: 'beta' } });
  });

  it('goes to the fallback at once when the primary\'s circuit is open', async () => {
    const primary = scripted([new ServiceError(503, 'busy')]);
    const backup = scripted([OK]);
    const { dispatcher } = setup({ alpha: primary, beta: backup }, [entry('alpha', { fallback_to: 'beta' }), entry('beta')], { retry: { maxAttempts: 1 }, breaker: { failureThreshold: 1 } });
    await dispatcher.send(taskTo('alpha'));
    primary.submitted.length = 0;
    const reply = await dispatcher.send(taskTo('alpha'));
    expect(primary.submitted).toHaveLength(0);
    expect(reply).toMatchObject({ kind: 'result', sender: 'beta' });
  });

  it('puts a task for one agent through the fallback\'s workflow, and applies the fallback\'s own access rules', async () => {
    const primary = scripted([new ServiceError(503, 'busy')]);
    const backup = scripted([OK], 'none');
    const guarded = entry('beta', { access: { sensitive: true } }); // no gate, nobody trusted with that
    const alphaWithAgent = entry('alpha', { fallback_to: 'beta', agents: [{ name: 'alpha-agent', capabilities: ['x'] }] });
    const { dispatcher } = setup({ alpha: primary, beta: backup }, [alphaWithAgent, guarded], { retry: { maxAttempts: 1 } });
    const reply = await dispatcher.send(taskTo('alpha', { target: { mode: 'agent', agent: 'alpha-agent' } }));
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'denied' } });
    expect(backup.submitted).toHaveLength(0);

    const open = entry('beta');
    const { dispatcher: d2 } = setup({ alpha: scripted([new ServiceError(503, 'busy')]), beta: backup }, [entry('alpha', { fallback_to: 'beta', agents: [{ name: 'alpha-agent', capabilities: ['x'] }] }), open], { retry: { maxAttempts: 1 } });
    await d2.send(taskTo('alpha', { target: { mode: 'agent', agent: 'alpha-agent' } }));
    expect(backup.submitted[0]).not.toHaveProperty('assignee');
  });

  it('does not fall back after a rejection or a failed run: those are verdicts, not unavailability', async () => {
    const backup = scripted([OK]);
    for (const outcome of [{ status: 'REJECTED' } as DelegationReport, { status: 'FAILED_EXECUTION' } as DelegationReport]) {
      const primary = scripted([outcome]);
      const { dispatcher } = setup({ alpha: primary, beta: backup }, [entry('alpha', { fallback_to: 'beta' }), entry('beta')]);
      expect((await dispatcher.send(taskTo('alpha'))).kind).toBe('error');
    }
    expect(backup.submitted).toHaveLength(0);
  });

  it('reports the primary\'s failure when there is no fallback, or the fallback fails too', async () => {
    const primary = scripted([new ServiceError(503, 'busy')]);
    const down = scripted([new ServiceError(503, 'also busy')]);
    const { dispatcher } = setup({ alpha: primary, beta: down }, [entry('alpha', { fallback_to: 'beta' }), entry('beta')], { retry: { maxAttempts: 1 } });
    expect(await dispatcher.send(taskTo('alpha'))).toMatchObject({ kind: 'error', sender: 'beta', payload: { code: 'unavailable' } });
  });
});

describe('SERAPH registry: fallback_to', () => {
  it('drops a fallback that is not a registered profile, or is the profile itself', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-fallback-'));
    try {
      for (const id of ['alpha', 'beta']) {
        mkdirSync(join(dir, 'profiles', id), { recursive: true });
        writeFileSync(join(dir, 'profiles', id, 'profile.yaml'), `version: 1\nid: ${id}\nname: ${id}\nworkflow: w\n`);
      }
      const file = join(dir, 'registry.yaml');
      writeFileSync(
        file,
        `version: 1
entries:
  - { id: alpha, summary: A., capabilities: [a-work], fallback_to: beta }
  - { id: beta, summary: B., capabilities: [b-work], fallback_to: beta }
`,
      );
      const { registry, problems } = loadRegistry({ file, roots: [{ dir: join(dir, 'profiles'), builtin: false }] });
      expect(registry.get('alpha')?.fallback_to).toBe('beta');
      expect(registry.get('beta')?.fallback_to).toBeUndefined();
      expect(problems).toEqual([{ id: 'beta', error: expect.stringMatching(/the profile itself/) }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets the coordinator see which profiles are recovering', async () => {
    const svc = scripted([new ServiceError(503, 'busy')]);
    const entries = [entry('alpha', { fallback_to: 'beta' }), entry('beta')];
    const runtime = createA2ARuntime({
      directory: { get: () => ({ service: svc }) },
      registrySource: () => new CapabilityRegistry(entries),
      dispatcher: { retry: { maxAttempts: 1 }, breaker: { failureThreshold: 1 } },
      env: { PIPELINE_A2A_AUDIT_DB: 'off', PIPELINE_A2A_TASKS_DB: 'off', PIPELINE_A2A_MEMORY_DB: 'off' },
    });
    useA2ARuntime(runtime);
    try {
      const call = () => runInScope({ initiativeId: 'run-1' }, () => (profilesListTool as any).execute({}, {} as never)) as Promise<{ profiles: Array<{ id: string; availability: string; fallback_to?: string }> }>;
      expect((await call()).profiles.map((p) => p.availability)).toEqual(['available', 'available']);
      await runtime.dispatcher.send(taskTo('alpha', { context: runtime.contextFor('x') }));
      const after = await call();
      expect(after.profiles.find((p) => p.id === 'alpha')).toMatchObject({ availability: 'recovering', fallback_to: 'beta' });
    } finally {
      useA2ARuntime(undefined);
    }
  });
});

describe('SERAPH message self-correction', () => {
  const task = taskTo('alpha');
  const good = (): A2AMessage => replySuccess(task, { ok: true });
  const opts = (extra: Partial<Parameters<typeof receiveMessage>[2]> = {}) => ({ peer: 'alpha', audit: undefined, ...extra });

  it('accepts a valid reply as it is, from an object or JSON text', async () => {
    expect(await receiveMessage(task, good(), opts())).toMatchObject({ kind: 'result' });
    expect(await receiveMessage(task, JSON.stringify(good()), opts())).toMatchObject({ kind: 'result' });
  });

  it('tells the sender what is wrong and takes the corrected message', async () => {
    const audit = new A2AAuditLog();
    const asked: string[] = [];
    const reply = await receiveMessage(task, { kind: 'result', sender: 'alpha' }, {
      peer: 'alpha',
      audit,
      correct: async (correction) => {
        asked.push(correction);
        return good();
      },
    });
    expect(reply.kind).toBe('result');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^Your A2A message is invalid; please correct it/);
    expect(asked[0]).toMatch(/- task_id:/);
    expect(audit.trace(task.trace_id).map((r) => [r.kind, r.detail?.attempt])).toEqual([['negotiation_failure', 1]]);
  });

  it('refuses a well-formed message that is not an answer to this task', async () => {
    const other = taskTo('alpha');
    const wrongTask = replySuccess(other, {});
    const reply = await receiveMessage(task, wrongTask, opts());
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'invalid_message', retryable: true } });
    expect((reply as { payload: { message: string } }).payload.message).toMatch(/task_id/);

    const asTask = parseA2AMessage(taskTo('alpha'));
    expect(asTask.ok).toBe(true);
    expect(await receiveMessage(task, (asTask as { message: A2AMessage }).message, opts())).toMatchObject({ kind: 'error' });
  });

  it('stops asking after the allowed corrections', async () => {
    let calls = 0;
    const reply = await receiveMessage(task, 'garbage', { peer: 'alpha', maxCorrections: 2, correct: async () => (calls++, 'still garbage') });
    expect(calls).toBe(2);
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'invalid_message' } });
  });

  it('uses the fallback when the sender cannot produce a valid message, and reports when that fails too', async () => {
    const fallbackReply = replySuccess(task, { from: 'fallback' });
    expect(await receiveMessage(task, 'garbage', { peer: 'alpha', fallback: async () => fallbackReply })).toBe(fallbackReply);

    const failed = await receiveMessage(task, 'garbage', {
      peer: 'alpha',
      fallback: async () => {
        throw new Error('nobody home');
      },
    });
    expect(failed).toMatchObject({ kind: 'error', payload: { code: 'invalid_message' } });
    expect((failed as { payload: { message: string } }).payload.message).toMatch(/fallback failed: nobody home/);
  });

  it('survives a sender that throws when asked to correct itself', async () => {
    const reply = await receiveMessage(task, 'garbage', {
      peer: 'alpha',
      correct: async () => {
        throw new Error('connection reset');
      },
    });
    expect(reply).toMatchObject({ kind: 'error' });
    expect((reply as { payload: { message: string } }).payload.message).toMatch(/connection reset/);
  });

  it('words the correction as a list of issues', () => {
    expect(formatCorrection(['a: bad', 'b: worse'])).toBe('Your A2A message is invalid; please correct it and send the whole message again, as JSON only.\n- a: bad\n- b: worse');
    expect(replyFailure(task, 'internal', 'x').kind).toBe('error');
  });
});
