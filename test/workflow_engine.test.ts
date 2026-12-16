import { describe, it, expect } from 'vitest';
import {
  parseWorkflow,
  resolveRoute,
  runWorkflow,
  rollbackReportOf,
  type WorkflowHost,
} from '../src/core/index.js';

/**
 * The engine is exercised with small workflows that have nothing to do with Serafort, to show that
 * `src/pipelines` only interprets a definition and everything domain-specific comes from the host.
 */

const agents = new Map<string, any>([
  ['agent-a', { name: 'AgentA' }],
  ['agent-b', { name: 'AgentB' }],
]);

const parse = (yaml: string, prompts: Record<string, string> = {}) =>
  parseWorkflow('demo', yaml, {
    agents,
    readPrompt: (name) => {
      if (!(name in prompts)) throw new Error('missing');
      return prompts[name];
    },
  });

interface Recorded {
  events: any[];
  archived: any[];
  created: any[];
  revoked: any[];
  slaChecks: Array<{ persona: string; metrics: Record<string, number> }>;
  rolledBack: number;
  changed: string[];
  operations: Array<{ op: string; args: any }>;
}

function makeHost(overrides: Partial<WorkflowHost> = {}): { host: WorkflowHost; rec: Recorded } {
  const rec: Recorded = { events: [], archived: [], created: [], revoked: [], slaChecks: [], rolledBack: 0, changed: [], operations: [] };
  const host: WorkflowHost = {
    workspace: { bind: () => {}, root: () => '/workspace' },
    journal: {
      begin: () => ({
        get size() {
          return rec.changed.length;
        },
        untracked: [],
        changedPaths: async () => [...rec.changed],
        rollback: async () => {
          rec.rolledBack++;
          rec.changed.length = 0;
        },
      }),
      end: () => {},
    },
    session: {
      create: (s) => void rec.created.push(s),
      revoke: (s) => void rec.revoked.push(s),
    },
    telemetry: {
      record: (e) => void rec.events.push(e),
      archive: (r) => void rec.archived.push(r),
    },
    sla: { verify: (persona, metrics) => void rec.slaChecks.push({ persona, metrics }) },
    verification: { enabled: () => false, detect: async () => [] },
    usage: { begin: () => () => 42 },
    artifacts: { store: () => {} },
    actions: {},
    operations: {},
    ...overrides,
  };
  return { host, rec };
}

/** A NodeContext that runs node handlers as code and answers agents from a table. */
function makeCtx(replies: Record<string, string | Error> = {}, initialState: Record<string, unknown> = {}) {
  const state = new Map<string, unknown>(Object.entries(initialState));
  const calls: Array<{ name: string; input: any }> = [];
  const ctx: any = {
    runId: 'run-1',
    calls,
    state: {
      get: (k: string) => state.get(k),
      set: (k: string, v: unknown) => {
        state.set(k, v);
      },
    },
    runNode: async (target: any, input: any) => {
      calls.push({ name: target.name, input });
      if (target.handler) return { output: await target.handler(ctx, input) };
      const reply = replies[target.name];
      if (reply instanceof Error) throw reply;
      return { output: reply ?? `reply from ${target.name}` };
    },
  };
  return { ctx, state, calls };
}

describe('routing and stages', () => {
  const triage = `
version: 1
request: { id: ticketId }
audit: { tenant: t-1, workflow: TriageWorkflow, actor: bot, run_id: "triage-{{ run.id }}" }
stages:
  classify:
    agent: agent-a
    prompt: classify
    label: Classifier
    requires: needsClassify
    vars: { text: "{{ request.text }}" }
    output: { label: "{{ reply | upper }}" }
    bypass: { label: SKIPPED }
  escalate:
    agent: agent-b
    prompt: escalate
    label: Escalator
    vars: { label: "{{ stages.classify.label }}" }
routing:
  patterns: { urgent: '\\b(urgent|asap)\\b' }
  features:
    isUrgent: "request.text =~ patterns.urgent"
  rules:
    - { archetype: QUIET, when: "request.text == ''", reason: nothing to classify }
    - { archetype: URGENT, when: isUrgent, reason: urgent wording }
  default: { archetype: ROUTINE, reason: normal ticket }
  approval_flag: needsApproval
  archetypes:
    QUIET: { stages: {} }
    URGENT: { approval: "true", stages: { classify: true, escalate: true } }
    ROUTINE: { stages: { classify: true } }
flow:
  - stage: classify
  - if: plan.stages.escalate
    then:
      - stage: escalate
  - finish: done
results:
  done:
    audit: true
    value:
      ticket: "{{ request.ticketId }}"
      archetype: "{{ plan.archetype }}"
      label: "{{ stages.classify.label }}"
      escalation: "{{ stages.escalate ?? 'none' }}"
`;
  const prompts = { classify: 'Classify: {{text}}', escalate: 'Escalate {{label}}' };

  it('routes by the definition rules and exposes the plan, its flags and the rosters', () => {
    const wf = parse(triage, prompts);
    const urgent = resolveRoute(wf, { ticketId: 'T1', text: 'Server down ASAP' });
    expect(urgent).toMatchObject({
      archetype: 'URGENT',
      reasoning: 'urgent wording',
      approval: true,
      needsApproval: true,
      needsClassify: true,
      stages: { classify: true, escalate: true },
      activeAgents: ['Classifier', 'Escalator'],
      bypassedAgents: [],
    });

    const routine = resolveRoute(wf, { ticketId: 'T2', text: 'how do I reset' });
    expect(routine).toMatchObject({ archetype: 'ROUTINE', needsApproval: false, stages: { classify: true, escalate: false }, bypassedAgents: ['Escalator'] });

    expect(resolveRoute(wf, { ticketId: 'T3', text: '' }).archetype).toBe('QUIET');
  });

  it('runs the stages the plan needs, builds deliverables from replies and archives an audit record', async () => {
    const wf = parse(triage, prompts);
    const { host, rec } = makeHost();
    const { ctx, calls } = makeCtx({ AgentA: 'billing', AgentB: 'paged oncall' });

    const result = await runWorkflow(ctx, wf, { ticketId: 'T1', text: 'urgent outage' }, host);

    expect(result).toEqual({ ticket: 'T1', archetype: 'URGENT', label: 'BILLING', escalation: 'paged oncall' });
    // Each stage is an ADK node (named after the stage) that asks its agent the rendered prompt
    expect(calls.map((c) => c.name)).toEqual(['ClassifyNode', 'AgentA', 'EscalateNode', 'AgentB']);
    expect(calls[1].input).toBe('Classify: urgent outage');
    expect(calls[3].input).toBe('Escalate BILLING');
    expect(rec.archived).toHaveLength(1);
    expect(rec.archived[0]).toMatchObject({ runId: 'run-1', tenantId: 't-1', workflowName: 'TriageWorkflow', actorId: 'bot', tokenCount: 42 });
    expect(rec.archived[0].taskTree).toEqual(result);
  });

  it("puts the host's workspace briefing in front of the agent's prompt, and tolerates a host that cannot build one", async () => {
    const wf = parse(triage, prompts);
    const base = makeHost().host;
    const targets: unknown[] = [];
    const briefed = makeHost({
      workspace: {
        ...base.workspace,
        brief: (target) => {
          targets.push(target);
          return 'WORKSPACE BRIEFING';
        },
      },
    }).host;
    const first = makeCtx();
    await runWorkflow(first.ctx, wf, { ticketId: 'T1', text: 'urgent outage', targetDirectory: 'src' }, briefed);
    expect(first.calls[1].input).toBe('WORKSPACE BRIEFING\n\n---\n\nClassify: urgent outage');
    expect(targets[0]).toBe('src');

    const broken = makeHost({
      workspace: {
        ...base.workspace,
        brief: () => {
          throw new Error('disk gone');
        },
      },
    }).host;
    const second = makeCtx();
    await runWorkflow(second.ctx, wf, { ticketId: 'T1', text: 'urgent outage' }, broken);
    expect(second.calls[1].input).toBe('Classify: urgent outage');
  });

  it("lets the host correct the request's target directory once the workspace is bound, before the briefing and the prompts use it", async () => {
    const wf = parse(triage.replace('stages:', 'workspace: { root: request.workspaceRoot }\nstages:'), prompts);
    const base = makeHost().host;
    const seen: unknown[] = [];
    const host = makeHost({
      workspace: {
        ...base.workspace,
        resolveTarget: (target) => (target === 'src' ? '.' : target),
        brief: (target) => {
          seen.push(target);
          return 'BRIEF';
        },
      },
    }).host;
    const run = makeCtx();
    await runWorkflow(run.ctx, wf, { ticketId: 'T1', text: 'urgent outage', targetDirectory: 'src', workspaceRoot: '/ws' }, host);
    expect(seen[0]).toBe('.');
  });

  it('never calls a stage the plan leaves out and uses its bypass value instead', async () => {
    const wf = parse(triage, prompts);
    const { host } = makeHost();
    const { ctx, calls } = makeCtx();

    const result = (await runWorkflow(ctx, wf, { ticketId: 'T3', text: '' }, host)) as any;

    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ archetype: 'QUIET', label: 'SKIPPED', escalation: 'none' });
  });

  it('names the workflow and the failing piece when an expression uses an unknown variable', async () => {
    const wf = parse(`
version: 1
stages:
  s: { agent: agent-a, prompt: p }
flow:
  - let: { x: "{{ nope }}" }
`, { p: 'hi' });
    const { host } = makeHost();
    await expect(runWorkflow(makeCtx().ctx, wf, {}, host)).rejects.toThrow(/Workflow "demo".*let.*unknown variable "nope"/);
  });
});

describe('flow control', () => {
  it('repeats until a condition holds, carrying values between iterations', async () => {
    const wf = parse(`
version: 1
remediation: { max_iterations: 5 }
stages:
  work:
    agent: agent-a
    action: implement
    args: { iteration: "{{ iteration }}", previous: "{{ loop.last }}" }
flow:
  - repeat:
      max: remediation.max
      as: iteration
      until: "stages.work.n >= 3"
      carry: { last: "stages.work.n" }
      steps:
        - stage: work
  - finish: done
results:
  done:
    value: { attempts: "{{ loop.iteration }}", n: "{{ stages.work.n }}" }
`);
    const seen: unknown[] = [];
    const { host } = makeHost({
      actions: {
        implement: (run) => {
          seen.push(run.args.previous);
          return { n: run.args.iteration };
        },
      },
    });

    expect(await runWorkflow(makeCtx().ctx, wf, {}, host)).toEqual({ attempts: 3, n: 3 });
    // The first pass has nothing carried; later passes see the previous pass's value
    expect(seen).toEqual([undefined, 1, 2]);
  });

  it('keeps the last recorded output when a pass runs with record: false', async () => {
    const wf = parse(`
version: 1
stages:
  s: { agent: agent-a, prompt: p, output: "{{ reply }}" }
flow:
  - stage: s
  - stage: s
    record: false
  - finish: done
results:
  done: { value: { out: "{{ stages.s }}" } }
`, { p: 'go' });
    let turn = 0;
    const { host } = makeHost();
    const { ctx } = makeCtx();
    const inner = ctx.runNode;
    ctx.runNode = async (t: any, i: any) => (t.handler ? inner(t, i) : { output: `turn-${++turn}` });

    expect(await runWorkflow(ctx, wf, {}, host)).toEqual({ out: 'turn-1' });
  });

  it('runs parallel stages together', async () => {
    const wf = parse(`
version: 1
stages:
  a: { agent: agent-a, prompt: p }
  b: { agent: agent-b, prompt: p }
flow:
  - parallel: [a, b]
  - finish: done
results:
  done: { value: { a: "{{ stages.a }}", b: "{{ stages.b }}" } }
`, { p: 'go' });
    const { host } = makeHost();
    const { ctx } = makeCtx({ AgentA: 'A!', AgentB: 'B!' });
    let inFlight = 0;
    let peak = 0;
    const inner = ctx.runNode;
    ctx.runNode = async (t: any, i: any) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      const res = await inner(t, i);
      inFlight--;
      return res;
    };

    expect(await runWorkflow(ctx, wf, {}, host)).toEqual({ a: 'A!', b: 'B!' });
    expect(peak).toBeGreaterThan(1);
  });

  it('uses a stage fallback when its agent fails, and lets the failure through when there is none', async () => {
    const yaml = (fallback: string) => `
version: 1
stages:
  s: { agent: agent-a, prompt: p, ${fallback} }
flow:
  - stage: s
  - finish: done
results:
  done: { value: { out: "{{ stages.s }}" } }
`;
    const { host } = makeHost();
    const boom = new Error('call budget exceeded');

    const withFallback = parse(yaml('fallback: { note: "recovered from {{ error }}" }'), { p: 'go' });
    expect(await runWorkflow(makeCtx({ AgentA: boom }).ctx, withFallback, {}, host)).toEqual({ out: { note: 'recovered from call budget exceeded' } });

    const without = parse(yaml('output: "{{ reply }}"'), { p: 'go' });
    await expect(runWorkflow(makeCtx({ AgentA: boom }).ctx, without, {}, host)).rejects.toThrow('call budget exceeded');
  });

  it('checks SLA metrics computed from the run', async () => {
    const wf = parse(`
version: 1
stages:
  s: { agent: agent-a, prompt: p }
flow:
  - stage: s
  - sla:
      persona: CISO
      metrics: { latency_min: "(run.stageMs.s ?? 0) / 60000", risk: "request.risk ?? 0" }
`, { p: 'go' });
    const { host, rec } = makeHost();
    await runWorkflow(makeCtx().ctx, wf, { risk: 7 }, host);
    expect(rec.slaChecks).toHaveLength(1);
    expect(rec.slaChecks[0].persona).toBe('CISO');
    expect(rec.slaChecks[0].metrics.risk).toBe(7);
    expect(rec.slaChecks[0].metrics.latency_min).toBeGreaterThanOrEqual(0);
  });
});

describe('approval gate', () => {
  const gated = `
version: 1
request: { id: jobId }
state:
  decision: "demo:decision:{{ run.id }}"
stages:
  s: { agent: agent-a, prompt: p }
flow:
  - approval:
      name: Reviewer
      state: { decision: decision }
      approve: [yes, true]
      reject: [no]
      unknown: MODE
      statuses: { suspended: WAITING, approved: GO, rejected: STOPPED }
      on_suspended:
        - finish: waiting
      on_rejected:
        - finish: stopped
  - stage: s
  - finish: ran
results:
  waiting: { value: { status: waiting } }
  stopped: { value: { status: stopped } }
  ran: { value: { status: ran } }
`;
  const run = (decision: unknown, mode = 'pause') => {
    const wf = parse(gated.replace('MODE', mode), { p: 'go' });
    const { host } = makeHost();
    const { ctx, calls } = makeCtx({}, decision === undefined ? {} : { 'demo:decision:j1': decision });
    return runWorkflow(ctx, wf, { jobId: 'j1' }, host).then((result) => ({ result, calls }));
  };

  it('stops before any stage runs until a decision exists', async () => {
    const { result, calls } = await run(undefined);
    expect(result).toEqual({ status: 'waiting' });
    expect(calls).toHaveLength(0);
  });

  it('continues on approval, using any value the definition lists', async () => {
    expect((await run('yes')).result).toEqual({ status: 'ran' });
    expect((await run(true)).result).toEqual({ status: 'ran' });
  });

  it('stops on rejection', async () => {
    const { result, calls } = await run('no');
    expect(result).toEqual({ status: 'stopped' });
    expect(calls).toHaveLength(0);
  });

  it('pauses on an unrecognised decision, or fails closed when the definition says so', async () => {
    expect((await run('maybe', 'pause')).result).toEqual({ status: 'waiting' });
    await expect(run('maybe', 'fail')).rejects.toThrow(/Invalid Reviewer decision: maybe. Fail closed./);
  });

  it('never continues past a gate whose branch does not finish', async () => {
    const wf = parse(gated.replace('MODE', 'pause').replace('        - finish: waiting\n', '        - set: {}\n'), { p: 'go' });
    const { host } = makeHost();
    const { ctx, calls } = makeCtx();
    expect(await runWorkflow(ctx, wf, { jobId: 'j1' }, host)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe('guard, journal and rollback', () => {
  const guarded = `
version: 1
request: { id: jobId }
journal: true
state:
  phase: "demo:phase:{{ run.id }}"
stages:
  s: { agent: agent-a, prompt: p }
flow:
  - guard:
      session:
        id: "sess-{{ run.id }}"
        user: "{{ request.user }}"
        task: "{{ run.id }}"
        scopes: [READ, WRITE]
        ttl_ms: 1000
      on_error:
        - set: { phase: FAILED }
      steps:
        - stage: s
        - finish: done
results:
  done: { value: { ok: true } }
`;

  it('opens a session for the guarded steps and revokes it when they succeed', async () => {
    const wf = parse(guarded, { p: 'go' });
    const { host, rec } = makeHost();
    expect(await runWorkflow(makeCtx().ctx, wf, { jobId: 'j1', user: 'ann' }, host)).toEqual({ ok: true });
    expect(rec.created).toHaveLength(1);
    expect(rec.created[0]).toMatchObject({ sessionId: 'sess-j1', userId: 'ann', taskId: 'j1', scopes: ['READ', 'WRITE'], revoked: false });
    expect(rec.created[0].expiresAt - rec.created[0].createdAt).toBe(1000);
    expect(rec.revoked).toEqual([{ taskId: 'j1', sessionId: 'sess-j1' }]);
  });

  it('on failure revokes the session, rolls the journal back, runs on_error and reports what was reverted', async () => {
    const wf = parse(guarded, { p: 'go' });
    const { host, rec } = makeHost();
    rec.changed.push('src/a.ts', 'src/b.ts');
    const { ctx, state } = makeCtx({ AgentA: new Error('agent exploded') });

    let thrown: unknown;
    await runWorkflow(ctx, wf, { jobId: 'j1', user: 'ann' }, host).catch((e) => (thrown = e));

    expect((thrown as Error).message).toBe('agent exploded');
    expect(rec.revoked).toHaveLength(1);
    expect(rec.rolledBack).toBeGreaterThanOrEqual(1);
    expect(state.get('demo:phase:j1')).toBe('FAILED');
    expect(rollbackReportOf(thrown)).toEqual({ files: ['src/a.ts', 'src/b.ts'] });
  });

  it('discards changes made before a gate, announcing how many', async () => {
    const wf = parse(`
version: 1
journal: true
stages:
  s: { agent: agent-a, prompt: p }
flow:
  - discard_changes:
      event: { type: DISCARDED, payload: { count: "{{ discarded | count }}" } }
  - finish: done
results:
  done: { value: { discarded: "{{ discarded }}" } }
`, { p: 'go' });
    const { host, rec } = makeHost();
    rec.changed.push('x.ts');
    expect(await runWorkflow(makeCtx().ctx, wf, {}, host)).toEqual({ discarded: ['x.ts'] });
    expect(rec.rolledBack).toBe(1);
    expect(rec.events).toEqual([expect.objectContaining({ eventType: 'DISCARDED', payload: { count: 1 } })]);
  });

  it('refuses journal steps in a workflow that did not ask for a journal', async () => {
    const wf = parse(`
version: 1
stages:
  s: { agent: agent-a, prompt: p }
flow:
  - track_changes: {}
`, { p: 'go' });
    await expect(runWorkflow(makeCtx().ctx, wf, {}, makeHost().host)).rejects.toThrow(/needs "journal: true"/);
  });
});

describe('operations and actions come from the host', () => {
  const ops = `
version: 1
stages:
  s: { agent: agent-a, prompt: p }
flow:
  # A name a skipped step would have defined must exist up front: reading an unknown name is an error, not empty
  - let: { extra: null }
  - call: shout
    for_each: request.words
    with: { word: "{{ item }}" }
    into: shouted
  - when: request.extra
    call: shout
    with: { word: "{{ request.extra }}" }
    into: extra
  - finish: done
results:
  done: { value: { shouted: "{{ shouted }}", extra: "{{ extra }}" } }
`;

  it('calls an operation once per item and collects the results', async () => {
    const wf = parse(ops, { p: 'go' });
    const { host } = makeHost({ operations: { shout: (args: { word: string }) => args.word.toUpperCase() } });
    expect(await runWorkflow(makeCtx().ctx, wf, { words: ['a', 'b'] }, host)).toEqual({ shouted: ['A', 'B'], extra: null });
    expect(await runWorkflow(makeCtx().ctx, wf, { words: [], extra: 'z' }, host)).toEqual({ shouted: [], extra: 'Z' });
  });

  it('fails before running anything when the host lacks an operation or action the definition uses', async () => {
    const wf = parse(ops, { p: 'go' });
    const { ctx, calls } = makeCtx();
    await expect(runWorkflow(ctx, wf, { words: ['a'] }, makeHost().host)).rejects.toThrow(/needs operation "shout"/);
    expect(calls).toHaveLength(0);

    const withAction = parse(`
version: 1
stages:
  s: { agent: agent-a, action: verify }
flow:
  - stage: s
`);
    await expect(runWorkflow(ctx, withAction, {}, makeHost().host)).rejects.toThrow(/needs action "verify"/);
  });
});

describe('definition validation', () => {
  it.each([
    ['an unknown stage in the flow', 'flow:\n  - stage: ghost\n', /stage "ghost", which is not defined/],
    ['an unknown result', 'flow:\n  - finish: ghost\n', /result "ghost"/],
    ['a step with two kinds', 'flow:\n  - stage: s\n    finish: r\n', /exactly one of/],
    ['an expression that does not compile', 'flow:\n  - if: "a &&"\n    then: []\n', /expression/],
    ['an unknown function', 'flow:\n  - let: { x: "{{ nope(1) }}" }\n', /unknown function "nope"/],
    ['a state name that is not declared', 'flow:\n  - set: { missing: 1 }\n', /state key "missing"/],
    ['a reserved let name', 'flow:\n  - let: { plan: 1 }\n', /not allowed/],
    ['an audit result without an audit section', 'flow:\n  - stage: s\nresults:\n  r: { audit: true, value: {} }\n', /no "audit" section/],
  ])('rejects %s at load time', (_name, tail, message) => {
    const yaml = `version: 1\nstages:\n  s: { agent: agent-a, prompt: p }\n${tail}`;
    expect(() => parse(yaml, { p: 'go' })).toThrow(message);
  });

  it('rejects a routing rule that names an unknown archetype', () => {
    expect(() =>
      parse(`
version: 1
stages:
  s: { agent: agent-a, prompt: p }
routing:
  rules: [{ archetype: GHOST, when: "true", reason: r }]
  default: { archetype: A, reason: r }
  archetypes: { A: { stages: { s: true } } }
`, { p: 'go' })
    ).toThrow(/archetype "GHOST"/);
  });
});
