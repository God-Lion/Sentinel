import { describe, it, expect, afterEach } from 'vitest';
import {
  A2AAuditLog,
  A2ADispatcher,
  BackgroundRunner,
  CapabilityRegistry,
  RegistryEntrySchema,
  TaskLedger,
  createA2ARuntime,
  createContext,
  createTask,
  profilesDelegateTool,
  profilesTaskCancelTool,
  profilesTaskStatusTool,
  useA2ARuntime,
  type DelegationReport,
  type DelegationService,
  type Notice,
  type RegistryEntry,
} from '../src/core/a2a/index.js';
import { tuningFromEnv } from '../src/core/a2a/runtime.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The owner can stop a task they handed to another profile: while it runs (the profile's run is stopped and rolled back), while it
 * waits at an approval gate (the parked run is discarded), and not after it has finished. Stopping is not the profile's fault.
 */

const entry = (id: string, extra: Record<string, unknown> = {}): RegistryEntry =>
  RegistryEntrySchema.parse({ id, summary: id, capabilities: [`${id}-work`], sla: { typical_seconds: 10, max_seconds: 600 }, ...extra });
const owner = { id: 'owner-1', roles: ['owner'], attributes: {} };
const taskTo = (recipient: string) => createTask({ sender: 'assistant', recipient, instruction: 'Write the long report', context: createContext({ principal: owner }) });
const TEST_ENV = { PIPELINE_A2A_AUDIT_DB: 'off', PIPELINE_A2A_TASKS_DB: 'off', PIPELINE_A2A_MEMORY_DB: 'off' };

/** A profile whose run lasts until it is cancelled (as a real run does: the cancelled run rejects) or `finish` is called. */
function longRunning(report: DelegationReport = { status: 'EXECUTED_SUCCESSFULLY', summary: 'done' }) {
  const state = { submitted: [] as Array<Record<string, any>>, cancelled: [] as string[], finish: (_r?: DelegationReport) => undefined as void };
  let rejectRun: (e: Error) => void = () => undefined;
  const svc: DelegationService = {
    humanApproval: 'required',
    submit(raw) {
      state.submitted.push(raw as Record<string, any>);
      return new Promise<DelegationReport>((resolve, reject) => {
        rejectRun = reject;
        state.finish = (r) => resolve(r ?? report);
      });
    },
    cancel(id) {
      state.cancelled.push(id);
      rejectRun(new Error('The initiative was cancelled'));
    },
  };
  return { svc, state };
}

const dispatcherFor = (services: Record<string, DelegationService>, entries: RegistryEntry[], extra: Record<string, unknown> = {}) => {
  const audit = new A2AAuditLog();
  const dispatcher = new A2ADispatcher({
    directory: { get: (name) => (name in services ? { service: services[name] } : (() => { throw new ServiceError(404, 'unknown'); })()) },
    registry: () => new CapabilityRegistry(entries),
    audit,
    sleep: async () => {},
    ...extra,
  });
  return { dispatcher, audit };
};
const tick = () => new Promise((r) => setTimeout(r, 15));

describe('cancelling a task in the dispatcher', () => {
  it('stops the profile’s run and answers `cancelled`, which is not retryable', async () => {
    const { svc, state } = longRunning();
    const { dispatcher } = dispatcherFor({ alpha: svc }, [entry('alpha')]);
    const task = taskTo('alpha');
    const sent = dispatcher.send(task);
    await tick();

    expect(dispatcher.cancel(task.task_id)).toBe(true);
    const reply = await sent;
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'cancelled', retryable: false } });
    expect(state.cancelled).toHaveLength(1);
    expect(state.cancelled[0]).toContain('a2a-');
    expect(state.submitted).toHaveLength(1);
  });

  it('does not count against the profile: its circuit stays closed after several cancellations', async () => {
    const { svc } = longRunning();
    const { dispatcher } = dispatcherFor({ alpha: svc }, [entry('alpha')]);
    for (let i = 0; i < 5; i++) {
      const task = taskTo('alpha');
      const sent = dispatcher.send(task);
      await tick();
      dispatcher.cancel(task.task_id);
      expect((await sent).kind).toBe('error');
    }
    expect(dispatcher.circuitState('alpha')).toBe('closed');
  });

  it('says there was nothing to stop for an unknown task, and refuses to start a task cancelled before it began', async () => {
    const { svc, state } = longRunning();
    const { dispatcher } = dispatcherFor({ alpha: svc }, [entry('alpha')]);
    const task = taskTo('alpha');
    expect(dispatcher.cancel(task.task_id)).toBe(false);

    const reply = await dispatcher.send(task);
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'cancelled' } });
    expect(state.submitted).toHaveLength(0);
  });

  it('does not retry after a cancellation that arrives while it waits to try again', async () => {
    let calls = 0;
    const svc: DelegationService = {
      humanApproval: 'required',
      async submit() {
        calls++;
        throw Object.assign(new Error('service unavailable'), { status: 503 });
      },
      cancel() {},
    };
    const task = taskTo('alpha');
    let dispatcher!: A2ADispatcher;
    ({ dispatcher } = dispatcherFor({ alpha: svc }, [entry('alpha')], { sleep: async () => void dispatcher.cancel(task.task_id) }));
    const reply = await dispatcher.send(task);

    expect(calls).toBe(1);
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'cancelled' } });
  });

  it('writes the cancellation to the audit log', async () => {
    const { svc } = longRunning();
    const { dispatcher, audit } = dispatcherFor({ alpha: svc }, [entry('alpha')]);
    const task = taskTo('alpha');
    const sent = dispatcher.send(task);
    await tick();
    dispatcher.cancel(task.task_id);
    await sent;
    expect(audit.recent({ kind: 'handoff_result' }).some((e) => e.task_id === task.task_id && /cancelled/.test(e.reason ?? ''))).toBe(true);
  });
});

describe('cancelling through the background runner and the tool', () => {
  afterEach(() => useA2ARuntime(undefined));

  const install = (services: Record<string, DelegationService>, entries: RegistryEntry[]) => {
    const notices: Notice[] = [];
    const runtime = createA2ARuntime({
      directory: { get: (name) => ({ service: services[name] }) },
      registrySource: () => new CapabilityRegistry(entries),
      notify: (n) => notices.push(n),
      foregroundMs: 20,
      env: TEST_ENV,
    });
    useA2ARuntime(runtime);
    return { runtime, notices };
  };
  const call = (tool: any, args: unknown) => runInScope({ initiativeId: 'run-1' }, () => tool.execute(args, {} as never)) as Promise<Record<string, any>>;

  it('stops a background task at the owner’s request, ends it `cancelled`, and does not notify them of it', async () => {
    const { svc, state } = longRunning();
    const { runtime, notices } = install({ alpha: svc }, [entry('alpha')]);
    const started = await call(profilesDelegateTool, { profile: 'alpha', instruction: 'Write the long report' });
    expect(started.status).toBe('RUNNING');

    const out = await call(profilesTaskCancelTool, { task_id: started.task_id });
    expect(out).toMatchObject({ status: 'SUCCESS', state: 'cancelled' });
    await runtime.runner.settled();

    expect(state.cancelled).toHaveLength(1);
    expect(await call(profilesTaskStatusTool, { task_id: started.task_id })).toMatchObject({ state: 'cancelled' });
    expect(notices).toEqual([]);
    expect(runtime.ledger.get(started.task_id)).toMatchObject({ state: 'cancelled', notified: true });
  });

  it('discards a run that is parked at the profile’s approval gate', async () => {
    const parked: DelegationService = {
      humanApproval: 'required',
      submitted: [] as never,
      async submit() {
        return { status: 'SUSPENDED_AWAITING_CO_CEO_DECISION', summary: 'needs sign-off' };
      },
      cancel(id: string) {
        (parked as any).cancelledIds.push(id);
      },
    } as DelegationService & { cancelledIds: string[] };
    (parked as any).cancelledIds = [] as string[];
    install({ alpha: parked }, [entry('alpha')]);

    const started = await call(profilesDelegateTool, { profile: 'alpha', instruction: 'Pay the invoice' });
    expect(started.status).toBe('NEEDS_INPUT');
    const out = await call(profilesTaskCancelTool, { task_id: started.task_id });

    expect(out).toMatchObject({ status: 'SUCCESS', state: 'cancelled' });
    expect((parked as any).cancelledIds).toHaveLength(1);
    expect((parked as any).cancelledIds[0]).toContain('a2a-');
  });

  it('cannot undo a task that already finished, and says so', async () => {
    const { svc, state } = longRunning();
    const { runtime } = install({ alpha: svc }, [entry('alpha')]);
    const started = await call(profilesDelegateTool, { profile: 'alpha', instruction: 'Write the long report' });
    state.finish();
    await runtime.runner.settled();

    const out = await call(profilesTaskCancelTool, { task_id: started.task_id });
    expect(out).toMatchObject({ status: 'ERROR', state: 'succeeded' });
    expect(out.error).toMatch(/already finished/);
    expect(runtime.ledger.get(started.task_id)?.state).toBe('succeeded');
  });

  it('says so for a task it has never heard of, and for one already cancelled', async () => {
    const { svc } = longRunning();
    install({ alpha: svc }, [entry('alpha')]);
    expect(await call(profilesTaskCancelTool, { task_id: 'tr_none:zzz' })).toMatchObject({ status: 'ERROR', state: 'unknown' });

    const started = await call(profilesDelegateTool, { profile: 'alpha', instruction: 'Write the long report' });
    await call(profilesTaskCancelTool, { task_id: started.task_id });
    expect(await call(profilesTaskCancelTool, { task_id: started.task_id })).toMatchObject({ status: 'ERROR', state: 'cancelled' });
  });

  it('works for a task recorded before a restart that no longer runs anywhere', () => {
    const ledger = new TaskLedger();
    const task = taskTo('alpha');
    ledger.create(task);
    ledger.markRunning(task.task_id);
    const runner = new BackgroundRunner({ dispatcher: { send: async () => { throw new Error('unused'); } }, ledger, registry: () => new CapabilityRegistry([entry('alpha')]) });
    expect(runner.cancel(task.task_id)).toMatchObject({ cancelled: true });
    expect(ledger.get(task.task_id)?.state).toBe('cancelled');
  });
});

describe('the coordinator may use it', () => {
  it('has the cancel, status and arbitrate tools the instructions tell it to use', () => {
    const frontmatter = readFileSync(resolve('src/profiles/assistant/agents/coordinator.md'), 'utf8').split('---')[1];
    const coordinatorTools = (frontmatter.match(/^tools:\s*(.*)$/m)?.[1] ?? '').split(',').map((t) => t.trim());
    expect(coordinatorTools).toEqual(expect.arrayContaining(['profiles_task_cancel', 'profiles_task_status', 'profiles_arbitrate', 'profiles_delegate']));
  });
});

describe('thresholds the operator can tune', () => {
  it('reads the routing and cache cut-offs from the environment, and ignores anything that is not between 0 and 1', () => {
    expect(
      tuningFromEnv({ PIPELINE_A2A_ROUTE_THRESHOLD: '0.65', PIPELINE_A2A_ROUTE_NEAR_TIE: '0.9', PIPELINE_A2A_CACHE_LEXICAL: '0.8', PIPELINE_A2A_CACHE_EMBEDDING: '0.95' })
    ).toEqual({ router: { threshold: 0.65, nearTieRatio: 0.9 }, cache: { lexical: 0.8, embedding: 0.95 } });
    expect(tuningFromEnv({ PIPELINE_A2A_ROUTE_THRESHOLD: '7', PIPELINE_A2A_CACHE_LEXICAL: 'high', PIPELINE_A2A_CACHE_EMBEDDING: '-1' })).toEqual({
      router: { threshold: undefined, nearTieRatio: undefined },
      cache: { lexical: undefined, embedding: undefined },
    });
  });

  it('applies them to the router and the cache the runtime builds', () => {
    const runtime = createA2ARuntime({
      directory: { get: () => ({ service: longRunning().svc }) },
      registrySource: () => new CapabilityRegistry([entry('alpha')]),
      env: { ...TEST_ENV, PIPELINE_A2A_ROUTE_THRESHOLD: '0.77', PIPELINE_A2A_CACHE_LEXICAL: '0.5' },
    });
    expect((runtime.router as any).threshold).toBe(0.77);
    expect((runtime.router as any).nearTieRatio).toBe(0.8);
    expect((runtime.cache as any).thresholds).toMatchObject({ lexical: 0.5, embedding: 0.92 });
    runtime.stop();
  });
});
