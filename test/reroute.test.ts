import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { parseWorkflow, runWorkflow, compileExpression, type WorkflowHost } from '../src/core/index.js';
import { defineOutputSchema } from '../src/core/app/handoffs.js';

/**
 * `reroute` lets a run become more careful as it learns things (an agent's triage, a verdict, repeated failures). It
 * applies the workflow's `routing.escalations`, which can only add stages and require approval.
 */

const agents = new Map<string, any>([
  ['agent-a', { name: 'AgentA' }],
  ['agent-b', { name: 'AgentB' }],
]);

const parse = (yaml: string) => parseWorkflow('demo', yaml, { agents, readPrompt: () => 'Go {{topic}}' });

const verdict = defineOutputSchema(z.object({ risk: z.enum(['low', 'medium', 'high']) }));

function host(events: any[] = []): WorkflowHost {
  return {
    workspace: { bind: () => {}, root: () => '/w' },
    journal: { begin: () => ({ size: 0, untracked: [], changedPaths: async () => [], rollback: async () => {} }), end: () => {} },
    session: { create: () => {}, revoke: () => {} },
    telemetry: { record: (e) => void events.push(e), archive: () => {} },
    sla: { verify: () => {} },
    verification: { enabled: () => false, detect: async () => [] },
    usage: { begin: () => () => 0 },
    artifacts: { store: () => {} },
    schemas: { verdict },
    actions: {},
    operations: {},
  };
}

/** AgentA answers with the given risk; AgentB is a plain reviewer. Records who ran. */
function ctxWith(risk: 'low' | 'medium' | 'high') {
  const ran: string[] = [];
  const ctx: any = {
    runId: 'run-1',
    state: { get: () => undefined, set: () => {} },
    runNode: async (target: any, input: any) => {
      if (target.handler) return { output: await target.handler(ctx, input) };
      ran.push(target.name);
      return { output: target.name === 'AgentA' ? JSON.stringify({ risk }) : `${target.name} reviewed` };
    },
  };
  return { ctx, ran };
}

const TRIAGE_FLOW = `
version: 1
request: { id: id }
stages:
  triage:
    agent: agent-a
    prompt: triage
    label: Triage
    requires: requiresTriage
    schema: verdict
    vars: { topic: "{{ request.topic }}" }
    output: { risk: "{{ reply.risk }}" }
    bypass: { risk: low }
  review:
    agent: agent-b
    prompt: review
    label: Reviewer
    requires: requiresReview
    vars: { topic: "{{ request.topic }}" }
    output: "{{ reply | text }}"
    bypass: skipped
routing:
  rules: []
  default: { archetype: LIGHT, reason: routine }
  approval_flag: needsApproval
  archetypes:
    LIGHT: { approval: "false", stages: { triage: true } }
  escalations:
    - when: "stages.triage.risk == 'high'"
      approval: true
      reason: "triage judged the risk {{ stages.triage.risk }}"
    - when: "stages.triage.risk != 'low'"
      stages: [review]
      reason: a reviewer is needed
flow:
  - stage: triage
  - reroute:
      event: { type: PLAN_ESCALATED, payload: { added: "{{ added }}", count: "{{ plan.escalations | count }}" } }
  - stage: review
  - finish: done
results:
  done:
    value:
      plan: "{{ plan }}"
      review: "{{ stages.review }}"
      added: "{{ added }}"
`;

describe('reroute', () => {
  const flow = parse(TRIAGE_FLOW);
  const request = { id: 'r-1', topic: 'the change' };

  it('leaves the plan alone when nothing the run learned calls for more', async () => {
    const { ctx, ran } = ctxWith('low');
    const events: any[] = [];
    const out = (await runWorkflow(ctx, flow, request, host(events))) as any;
    expect(out.plan.approval).toBe(false);
    expect(out.plan.stages.review).toBe(false);
    expect(out.review).toBe('skipped');
    expect(out.added).toEqual([]);
    expect(ran).toEqual(['AgentA']);
    expect(events.find((e) => e.eventType === 'PLAN_ESCALATED')).toBeUndefined();
  });

  it('switches on the stages an escalation names, and the stage then runs', async () => {
    const { ctx, ran } = ctxWith('medium');
    const events: any[] = [];
    const out = (await runWorkflow(ctx, flow, request, host(events))) as any;
    expect(out.added).toEqual(['review']);
    expect(out.plan.stages.review).toBe(true);
    expect(out.plan.requiresReview).toBe(true);
    expect(out.plan.activeAgents).toEqual(['Triage', 'Reviewer']);
    expect(out.plan.bypassedAgents).toEqual([]);
    expect(out.plan.approval).toBe(false);
    expect(out.plan.reasoning).toContain('escalated: a reviewer is needed');
    expect(out.review).toBe('AgentB reviewed');
    expect(ran).toEqual(['AgentA', 'AgentB']);
    expect(events.find((e) => e.eventType === 'PLAN_ESCALATED')).toMatchObject({ payload: { added: ['review'], count: 1 } });
  });

  it('requires the approval gate when an escalation says so, and says why', async () => {
    const { ctx } = ctxWith('high');
    const out = (await runWorkflow(ctx, flow, request, host())) as any;
    expect(out.plan.approval).toBe(true);
    expect(out.plan.approvalRaised).toBe(true);
    expect(out.plan.needsApproval).toBe(true);
    expect(out.plan.escalations.map((e: any) => e.reason)).toEqual(['triage judged the risk high', 'a reviewer is needed']);
  });

  it('applies each escalation once', async () => {
    const twice = parse(TRIAGE_FLOW.replace('  - stage: review\n', '  - reroute: {}\n  - stage: review\n'));
    const { ctx } = ctxWith('medium');
    const out = (await runWorkflow(ctx, twice, request, host())) as any;
    expect(out.plan.escalations).toHaveLength(1);
    // The second reroute had nothing new to add
    expect(out.added).toEqual([]);
  });

  it('never switches a stage off: what the route planned stays planned', async () => {
    const { ctx } = ctxWith('high');
    const out = (await runWorkflow(ctx, flow, request, host())) as any;
    expect(out.plan.stages.triage).toBe(true);
  });
});

describe('reroute inside a loop (re-planning after repeated failures)', () => {
  const loop = parse(`
version: 1
request: { id: id }
remediation: { max_iterations: 3 }
stages:
  attempt:
    agent: agent-a
    prompt: attempt
    label: Attempt
    schema: verdict
    vars: { topic: "{{ request.topic }}" }
    output: { risk: "{{ reply.risk }}" }
  review:
    agent: agent-b
    prompt: review
    label: Reviewer
    vars: { topic: "{{ request.topic }}" }
    output: "{{ reply | text }}"
    bypass: skipped
routing:
  rules: []
  default: { archetype: LIGHT, reason: routine }
  archetypes:
    LIGHT: { stages: { attempt: true } }
  escalations:
    - when: "loop.iteration >= 2"
      stages: [review]
      reason: two attempts did not settle it
flow:
  - repeat:
      max: remediation.max
      as: iteration
      until: "stages.attempt.risk == 'low'"
      steps:
        - stage: attempt
        - reroute: {}
        - stage: review
          when: "contains(added, 'review')"
  - finish: done
results:
  done:
    value:
      review: "{{ stages.review }}"
      attempts: "{{ loop.iteration }}"
`);

  it('brings the stage in once the escalation holds, and only then', async () => {
    const { ctx, ran } = ctxWith('high');
    const out = (await runWorkflow(ctx, loop, { id: 'r', topic: 't' }, host())) as any;
    expect(out.attempts).toBe(3);
    // Attempt 1: no reviewer. Attempt 2 switches it on and runs it once; attempt 3 does not run it again
    expect(ran.filter((n) => n === 'AgentB')).toHaveLength(1);
    expect(ran.filter((n) => n === 'AgentA')).toHaveLength(3);
    expect(out.review).toBe('AgentB reviewed');
  });

  it('can test loop.iteration in an escalation that is evaluated before any loop has run', async () => {
    const early = parse(TRIAGE_FLOW.replace("stages.triage.risk == 'high'", 'loop.iteration >= 2'));
    const { ctx } = ctxWith('low');
    const out = (await runWorkflow(ctx, early, { id: 'r', topic: 't' }, host())) as any;
    expect(out.plan.approval).toBe(false);
  });
});

describe('stage results kept under a name', () => {
  it('`into` keeps the output of a stage that is not recorded', async () => {
    const flow = parse(`
version: 1
request: { id: id }
stages:
  work:
    agent: agent-b
    prompt: work
    label: Work
    vars: { topic: "{{ request.topic }}" }
    output: { said: "{{ reply | text }}" }
flow:
  - let: { first: null }
  - stage: work
    record: false
    into: first
  - finish: done
results:
  done: { value: { first: "{{ first.said }}", recorded: "{{ stages.work }}" } }
`);
    const { ctx } = ctxWith('low');
    const out = (await runWorkflow(ctx, flow, { id: 'r', topic: 't' }, host())) as any;
    expect(out.first).toBe('AgentB reviewed');
    expect(out.recorded).toBeUndefined();
  });

  it('`contains` answers membership for lists and single values', () => {
    const scope = { list: ['a', 'b'], one: 'a' };
    expect(compileExpression("contains(list, 'b')")(scope)).toBe(true);
    expect(compileExpression("contains(list, 'z')")(scope)).toBe(false);
    expect(compileExpression("contains(one, 'a')")(scope)).toBe(true);
    expect(compileExpression("contains(missing, 'a')")({ missing: undefined })).toBe(false);
  });
});

describe('loading workflows with escalations', () => {
  const withRouting = (escalations: string, flow = '  - reroute: {}\n  - finish: done') => `
version: 1
request: { id: id }
stages:
  s: { agent: agent-a, prompt: p, label: S }
  t: { agent: agent-a, prompt: p, label: T }
routing:
  rules: []
  default: { archetype: A, reason: r }
  archetypes: { A: { stages: { s: true } } }
  escalations:
${escalations}
flow:
${flow}
results:
  done: { value: ok }
`;

  it('rejects an escalation that does nothing', () => {
    expect(() => parse(withRouting('    - { when: "true", reason: nothing }'))).toThrow(/at least one stage or set approval/);
  });

  it('rejects an escalation that names a stage the workflow does not have', () => {
    expect(() => parse(withRouting('    - { when: "true", stages: [ghost], reason: r }'))).toThrow(/defined stage ids/);
  });

  it('rejects an escalation without a reason or with a condition that does not compile', () => {
    expect(() => parse(withRouting('    - { when: "true", stages: [t] }'))).toThrow(/needs a "reason"/);
    expect(() => parse(withRouting('    - { when: "a ==", stages: [t], reason: r }'))).toThrow();
  });

  it('refuses to run a flow that reroutes without any routing, before anything happens', async () => {
    const noRouting = parse(`
version: 1
request: { id: id }
stages:
  s: { agent: agent-a, prompt: p, label: S }
flow:
  - stage: s
  - reroute: {}
  - finish: done
results:
  done: { value: ok }
`);
    const { ctx, ran } = ctxWith('low');
    await expect(runWorkflow(ctx, noRouting, { id: 'r' }, host())).rejects.toThrow(/reroute.*routing/);
    expect(ran).toEqual([]);
  });
});
