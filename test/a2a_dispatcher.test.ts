import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  A2AAuditLog,
  A2ADispatcher,
  CapabilityRegistry,
  RegistryEntrySchema,
  buildInitiative,
  createContext,
  createTask,
  profilesDelegateTool,
  profilesListTool,
  profilesRouteTool,
  createA2ARuntime,
  useA2ARuntime,
  renderTaskBrief,
  type DelegationDirectory,
  type DelegationReport,
  type DelegationService,
  type RegistryEntry,
} from '../src/core/a2a/index.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { runInScope } from '../src/core/runtime/run_scope.js';

type EntryInput = Omit<Partial<RegistryEntry>, 'access'> & { access?: Partial<RegistryEntry['access']> };
const entry = (id: string, extra: EntryInput = {}): RegistryEntry =>
  RegistryEntrySchema.parse({
    id,
    summary: `${id} does ${id} things`,
    capabilities: [`${id}-work`],
    agents: [{ name: `${id}-agent`, capabilities: [`${id}-work`] }],
    sla: { typical_seconds: 1, max_seconds: 600 },
    ...extra,
  });

interface FakeService extends DelegationService {
  submitted: Array<Record<string, unknown>>;
  cancelled: string[];
}

function fakeService(report: DelegationReport | ((initiative: Record<string, unknown>) => Promise<DelegationReport>), humanApproval: 'required' | 'none' = 'required'): FakeService {
  const service: FakeService = {
    humanApproval,
    submitted: [],
    cancelled: [],
    async submit(raw) {
      const initiative = raw as Record<string, unknown>;
      service.submitted.push(initiative);
      return typeof report === 'function' ? report(initiative) : report;
    },
    cancel(id) {
      service.cancelled.push(id);
    },
  };
  return service;
}

const directoryOf = (services: Record<string, DelegationService>): DelegationDirectory => ({
  get(name) {
    if (!(name in services)) throw new ServiceError(404, `Unknown application '${name}'`);
    return { service: services[name] };
  },
});

const owner = { id: 'owner-1', roles: ['owner'], attributes: {} };
const taskTo = (recipient: string, extra: Parameters<typeof createTask>[0] extends infer T ? Partial<T> : never = {}) =>
  createTask({ sender: 'assistant', recipient, instruction: 'Do the thing', context: createContext({ principal: owner }), ...extra });

const setup = (services: Record<string, DelegationService>, entries: RegistryEntry[], options: Partial<ConstructorParameters<typeof A2ADispatcher>[0]> = {}) => {
  const audit = new A2AAuditLog();
  const dispatcher = new A2ADispatcher({ directory: directoryOf(services), registry: () => new CapabilityRegistry(entries), audit, ...options });
  return { dispatcher, audit };
};

describe('SERAPH dispatcher: building what a profile receives', () => {
  it('puts the Context in the description so the profile need not ask again', () => {
    const context = createContext({
      principal: owner,
      variables: { client: 'Acme', period: '2026-03' },
      history: [{ role: 'owner', content: 'Do the March books for Acme', at: 1 }],
      constraints: { classification: 'confidential', forbidden_actions: ['send_email'], require_approval: true },
    });
    const task = createTask({ sender: 'assistant', recipient: 'accounting', instruction: 'Reconcile March', context, input: { account: 'checking' }, expected_output: 'a variance list' });
    const brief = renderTaskBrief(task);
    expect(brief).toContain(`trace ${task.trace_id}`);
    expect(brief).toContain('Task: Reconcile March');
    expect(brief).toContain('Expected result: a variance list');
    expect(brief).toContain('- client: Acme');
    expect(brief).toContain('- period: 2026-03');
    expect(brief).toContain('"account":"checking"');
    expect(brief).toContain('- owner: Do the March books for Acme');
    expect(brief).toContain('Data classification: confidential.');
    expect(brief).toContain('You must not: send_email.');
    expect(brief).toContain('needs the owner');
  });

  it('makes a safe initiative id, assigns an agent for a direct call, and marks sensitive work high impact', () => {
    const e = entry('accounting', { access: { classification: 'confidential', sensitive: true } });
    const workflow = buildInitiative(taskTo('accounting'), e);
    expect(workflow.initiativeId).toMatch(/^a2a-tr_[0-9a-f]+-[0-9a-f]+$/);
    expect(workflow).toMatchObject({ requestedBy: 'assistant:owner-1', isHighImpact: true });
    expect(workflow).not.toHaveProperty('assignee');
    expect(workflow).not.toHaveProperty('autonomousDelegation');

    const direct = buildInitiative(taskTo('accounting', { target: { mode: 'agent', agent: 'tax-analyst' } }), entry('research'));
    expect(direct).toMatchObject({ assignee: { kind: 'agent', agentId: 'tax-analyst' } });
    expect(direct).not.toHaveProperty('isHighImpact');
  });
});

describe('SERAPH dispatcher: replies', () => {
  it('turns a finished run into a success reply and audits the hop', async () => {
    const service = fakeService({ status: 'EXECUTED_SUCCESSFULLY', summary: 'Two variances found', mutatedFiles: [] });
    const { dispatcher, audit } = setup({ alpha: service }, [entry('alpha')]);
    const task = taskTo('alpha');
    const reply = await dispatcher.send(task);

    expect(reply).toMatchObject({ kind: 'result', status: 'success', sender: 'alpha', recipient: 'assistant', task_id: task.task_id });
    expect((reply as any).payload.output).toMatchObject({ summary: 'Two variances found', status: 'EXECUTED_SUCCESSFULLY' });
    expect(service.submitted).toHaveLength(1);
    expect(audit.trace(task.trace_id).map((r) => [r.kind, r.actor, r.target])).toEqual([
      ['handoff', 'assistant', 'alpha'],
      ['handoff_result', 'alpha', 'assistant'],
    ]);
    expect(audit.trace(task.trace_id)[1].detail).toMatchObject({ status: 'success' });
  });

  it('reports a run parked at an approval gate as pending input, naming where to settle it', async () => {
    const service = fakeService({ status: 'SUSPENDED_AWAITING_CO_CEO_DECISION', summary: 'Needs finance controller sign-off' });
    const { dispatcher, audit } = setup({ alpha: service }, [entry('alpha')]);
    const task = taskTo('alpha');
    const reply = await dispatcher.send(task);

    expect(reply).toMatchObject({ kind: 'clarification', status: 'pending_input' });
    const payload = (reply as any).payload;
    expect(payload.missing).toEqual(['approval']);
    expect(payload.awaiting).toMatchObject({ type: 'approval', profile: 'alpha' });
    expect(payload.questions[0]).toMatch(/waiting for an approval/);
    expect(audit.trace(task.trace_id)[1].detail).toMatchObject({ status: 'pending_input', awaiting: 'approval' });
  });

  it('passes on the questions of a run that lacks facts', async () => {
    const service = fakeService({ status: 'NEEDS_INPUT', questions: ['Which bank account?', '  ', 42] });
    const reply = await setup({ alpha: service }, [entry('alpha')]).dispatcher.send(taskTo('alpha'));
    expect(reply).toMatchObject({ kind: 'clarification', status: 'pending_input', payload: { questions: ['Which bank account?'] } });
  });

  it('maps a rejected run to denied and a failed one to internal', async () => {
    const rejected = await setup({ alpha: fakeService({ status: 'REJECTED', summary: 'Declined by the controller' }) }, [entry('alpha')]).dispatcher.send(taskTo('alpha'));
    expect(rejected).toMatchObject({ kind: 'error', payload: { code: 'denied', retryable: false } });
    const failed = await setup({ alpha: fakeService({ status: 'FAILED_EXECUTION' }) }, [entry('alpha')]).dispatcher.send(taskTo('alpha'));
    expect(failed).toMatchObject({ kind: 'error', payload: { code: 'internal' } });
  });

  it('turns a thrown error into a failure instead of throwing', async () => {
    const throwing = fakeService(async () => {
      throw new Error('the workflow crashed');
    });
    const reply = await setup({ alpha: throwing }, [entry('alpha')]).dispatcher.send(taskTo('alpha'));
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'internal', retryable: true } });
    // A crash that is not a "not now" failure is not retried
    expect(throwing.submitted).toHaveLength(1);

    const refused = fakeService(async () => {
      throw new ServiceError(409, 'already running');
    });
    expect(await setup({ alpha: refused }, [entry('alpha')]).dispatcher.send(taskTo('alpha'))).toMatchObject({ payload: { code: 'invalid_message', retryable: false } });
  });
});

describe('SERAPH dispatcher: checks before anything runs', () => {
  it('refuses an unknown recipient and an agent that is not callable directly', async () => {
    const service = fakeService({ status: 'EXECUTED_SUCCESSFULLY' });
    const { dispatcher, audit } = setup({ alpha: service }, [entry('alpha')]);

    const unknown = taskTo('ghost');
    expect(await dispatcher.send(unknown)).toMatchObject({ kind: 'error', payload: { code: 'unknown_recipient' } });
    expect(await dispatcher.send(taskTo('alpha', { target: { mode: 'agent', agent: 'rogue' } }))).toMatchObject({ payload: { code: 'unknown_recipient' } });
    expect(await dispatcher.send(taskTo('alpha', { target: { mode: 'workflow', workflow: 'other' } }))).toMatchObject({ payload: { code: 'invalid_message' } });
    expect(service.submitted).toHaveLength(0);
    expect(audit.trace(unknown.trace_id).map((r) => r.kind)).toEqual(['guard_block']);
  });

  it('never sends the assistant a task for itself or anything outside the registry', async () => {
    const reply = await setup({}, [entry('alpha')]).dispatcher.send(taskTo('assistant'));
    expect(reply).toMatchObject({ payload: { code: 'unknown_recipient' } });
  });

  it('refuses a task whose deadline has passed', async () => {
    const now = 1_000_000;
    const context = createContext({ principal: owner, constraints: { deadline_at: now - 1 } });
    const service = fakeService({ status: 'EXECUTED_SUCCESSFULLY' });
    const reply = await setup({ alpha: service }, [entry('alpha')], { now: () => now }).dispatcher.send(taskTo('alpha', { context }));
    expect(reply).toMatchObject({ payload: { code: 'unavailable', retryable: false } });
    expect(service.submitted).toHaveLength(0);
  });

  it('refuses sensitive work for a profile with no human checkpoint, unless a role of the principal is trusted with it', async () => {
    const sensitive = entry('alpha', { access: { sensitive: true } });
    const ungated = fakeService({ status: 'EXECUTED_SUCCESSFULLY' }, 'none');
    const refused = await setup({ alpha: ungated }, [sensitive]).dispatcher.send(taskTo('alpha'));
    expect(refused).toMatchObject({ kind: 'error', payload: { code: 'denied' } });
    expect(ungated.submitted).toHaveLength(0);

    // The operator may trust a role with it; the principal who holds that role gets through
    const trusted = entry('alpha', { access: { sensitive: true, allow_ungated_roles: ['owner'] } });
    expect((await setup({ alpha: ungated }, [trusted]).dispatcher.send(taskTo('alpha'))).kind).toBe('result');

    // A gated sensitive profile is fine: its own checkpoint stands between the request and the change
    const gated = fakeService({ status: 'EXECUTED_SUCCESSFULLY' }, 'required');
    expect((await setup({ alpha: gated }, [sensitive]).dispatcher.send(taskTo('alpha'))).kind).toBe('result');
  });

  it('reports a profile that is gone or cannot be loaded', async () => {
    const gone = await setup({}, [entry('alpha')]).dispatcher.send(taskTo('alpha'));
    expect(gone).toMatchObject({ payload: { code: 'unknown_recipient' } });

    const broken: DelegationDirectory = {
      get() {
        throw new ServiceError(422, 'profile "alpha" cannot be loaded');
      },
    };
    const reply = await new A2ADispatcher({ directory: broken, registry: () => new CapabilityRegistry([entry('alpha')]) }).send(taskTo('alpha'));
    expect(reply).toMatchObject({ payload: { code: 'unavailable', retryable: false } });
  });
});

describe('SERAPH dispatcher: time', () => {
  afterEach(() => vi.useRealTimers());

  it('stops a run that outlives its time and says retrying may help', async () => {
    vi.useFakeTimers();
    const slow = fakeService(() => new Promise<DelegationReport>(() => {}));
    const { dispatcher, audit } = setup({ alpha: slow }, [entry('alpha', { sla: { typical_seconds: 1, max_seconds: 5 } })]);
    const task = taskTo('alpha');
    const pending = dispatcher.send(task);
    await vi.advanceTimersByTimeAsync(5001);
    const reply = await pending;

    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'unavailable', retryable: true } });
    expect(slow.cancelled).toEqual([slow.submitted[0].initiativeId]);
    expect(audit.trace(task.trace_id).at(-1)?.detail).toMatchObject({ status: 'failure', code: 'unavailable', retryable: true });
  });

  it('waits no longer than the dispatcher allows, whatever the registry says', async () => {
    vi.useFakeTimers();
    const slow = fakeService(() => new Promise<DelegationReport>(() => {}));
    const { dispatcher } = setup({ alpha: slow }, [entry('alpha', { sla: { typical_seconds: 1, max_seconds: 3600 } })], { maxWaitMs: 2000 });
    const pending = dispatcher.send(taskTo('alpha'));
    await vi.advanceTimersByTimeAsync(2001);
    expect(await pending).toMatchObject({ payload: { code: 'unavailable' } });
  });
});

describe('SERAPH assistant tools', () => {
  afterEach(() => useA2ARuntime(undefined));

  const install = (services: Record<string, DelegationService>, entries: RegistryEntry[]) => {
    const audit = new A2AAuditLog();
    const runtime = createA2ARuntime({ directory: directoryOf(services), audit, registrySource: () => new CapabilityRegistry(entries), env: { PIPELINE_A2A_AUDIT_DB: 'off', PIPELINE_A2A_TASKS_DB: 'off', PIPELINE_A2A_MEMORY_DB: 'off' } });
    useA2ARuntime(runtime);
    return { audit, runtime };
  };
  const call = (tool: typeof profilesDelegateTool, args: unknown, runId = 'run-1') =>
    runInScope({ initiativeId: runId }, () => (tool as any).execute(args, {} as never)) as Promise<Record<string, any>>;

  it('say so when nothing is installed', async () => {
    expect(await call(profilesListTool, {})).toMatchObject({ status: 'ERROR' });
    expect(await call(profilesDelegateTool, { profile: 'alpha', instruction: 'x' })).toMatchObject({ status: 'ERROR' });
  });

  it('lists the profiles, optionally by capability', async () => {
    install({}, [entry('alpha'), entry('beta')]);
    const all = await call(profilesListTool, {});
    expect(all.profiles.map((p: any) => p.id)).toEqual(['alpha', 'beta']);
    const some = await call(profilesListTool, { capability: 'beta-work' });
    expect(some.profiles.map((p: any) => p.id)).toEqual(['beta']);
  });

  it('delegates, keeps one trace and the known facts for the run, and carries them to the next delegation', async () => {
    const alpha = fakeService({ status: 'EXECUTED_SUCCESSFULLY', summary: 'done' });
    const beta = fakeService({ status: 'EXECUTED_SUCCESSFULLY', summary: 'also done' });
    const { audit } = install({ alpha, beta }, [entry('alpha'), entry('beta')]);

    const first = await call(profilesDelegateTool, { profile: 'alpha', instruction: 'Draft the report', known: { client: 'Acme' } });
    const second = await call(profilesDelegateTool, { profile: 'beta', instruction: 'Illustrate it' });
    expect(first).toMatchObject({ status: 'SUCCESS', summary: 'done', from: 'alpha' });
    expect(second.trace_id).toBe(first.trace_id);
    expect(second.task_id).not.toBe(first.task_id);

    // The second profile was told what the owner gave the first, and what the assistant had already asked
    expect(String(beta.submitted[0].description)).toContain('- client: Acme');
    expect(String(beta.submitted[0].description)).toContain('Asked alpha: Draft the report');
    expect(audit.trace(first.trace_id as string).filter((r) => r.kind === 'handoff')).toHaveLength(2);

    // Another request is another trace
    const other = await call(profilesDelegateTool, { profile: 'alpha', instruction: 'Something else' }, 'run-2');
    expect(other.trace_id).not.toBe(first.trace_id);
  });

  it('calls one agent directly', async () => {
    const alpha = fakeService({ status: 'EXECUTED_SUCCESSFULLY', summary: 'ok' });
    install({ alpha }, [entry('alpha')]);
    await call(profilesDelegateTool, { profile: 'alpha', instruction: 'Check this', agent: 'alpha-agent' });
    expect(alpha.submitted[0]).toMatchObject({ assignee: { kind: 'agent', agentId: 'alpha-agent' } });
  });

  it('tells the coordinator what to do with questions, approvals and failures', async () => {
    const asks = fakeService({ status: 'NEEDS_INPUT', questions: ['Which year?'] });
    const waits = fakeService({ status: 'SUSPENDED_AWAITING_APPROVAL' });
    const breaks = fakeService({ status: 'FAILED_EXECUTION', summary: 'boom' });
    install({ asks, waits, breaks }, [entry('asks'), entry('waits'), entry('breaks')]);

    const needs = await call(profilesDelegateTool, { profile: 'asks', instruction: 'x' });
    expect(needs).toMatchObject({ status: 'NEEDS_INPUT', questions: ['Which year?'] });
    expect(needs.guidance).toMatch(/known/);

    const approval = await call(profilesDelegateTool, { profile: 'waits', instruction: 'x' });
    expect(approval).toMatchObject({ status: 'NEEDS_INPUT', awaiting: { type: 'approval', profile: 'waits' } });
    expect(approval.guidance).toMatch(/do not retry/i);

    expect(await call(profilesDelegateTool, { profile: 'breaks', instruction: 'x' })).toMatchObject({ status: 'FAILED', code: 'internal' });
  });

  it('routes a request and records the decision under the run\'s trace', async () => {
    const { audit } = install({}, [entry('alpha', { summary: 'reconcile bank statements and ledgers', capabilities: ['reconciliation'] }), entry('beta', { summary: 'draw architecture diagrams', capabilities: ['diagrams'] })]);
    const decision = await call(profilesRouteTool as any, { request: 'reconcile the bank statement' });
    expect(decision).toMatchObject({ status: 'SUCCESS', outcome: 'route', chosen: { profile: 'alpha' } });
    expect(audit.trace(decision.trace_id as string).map((r) => r.kind)).toEqual(['routing_decision']);
  });
});
