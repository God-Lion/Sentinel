import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LlmAgent } from '@google/adk';
import { parseWorkflow, runWorkflow, type WorkflowHost } from '../src/core/index.js';
import { setWorkspaceRoot, setRepoPath, writeWorkspaceFile } from '../src/core/index.js';
import {
  askStructured,
  extractJson,
  formatInstruction,
  readStructured,
  StructuredReplyError,
  type OutputSchema,
} from '../src/core/pipelines/structured.js';
import { defineOutputSchema, PrdDraftSchema, DesignDraftSchema } from '../src/core/app/handoffs.js';
import { buildEngineerPrompt } from '../src/core/app/engineering.js';
import { createInitiativeService } from './support/apps.js';
import { z } from 'zod';

const steps = defineOutputSchema(z.object({ steps: z.array(z.string()).min(1) }));

describe('reading a structured reply', () => {
  it('accepts the bare object, a fenced block and an object inside prose', () => {
    expect(extractJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJson('Here is the plan:\n{"a":1}\nHope that helps.')).toEqual({ ok: true, value: { a: 1 } });
  });

  it('says what is wrong with a reply that is not JSON or is empty', () => {
    expect(extractJson('no braces here')).toMatchObject({ ok: false, problem: expect.stringMatching(/not valid JSON/) });
    expect(extractJson('   ')).toMatchObject({ ok: false, problem: expect.stringMatching(/empty/) });
  });

  it('lists which fields failed, by path', () => {
    const read = readStructured('{"steps":[]}', steps);
    expect(read).toMatchObject({ ok: false, problems: [expect.stringMatching(/^steps: /)] });
  });

  it('shows the agent the JSON Schema without the $schema marker', () => {
    const text = formatInstruction(steps);
    expect(text).toContain('"steps"');
    expect(text).not.toContain('$schema');
  });
});

describe('asking until the reply is valid', () => {
  const turn = (replies: string[]) => {
    const prompts: string[] = [];
    const repairs: string[][] = [];
    return {
      prompts,
      repairs,
      turn: {
        ask: async (prompt: string) => {
          prompts.push(prompt);
          return replies[Math.min(prompts.length - 1, replies.length - 1)];
        },
        onRepair: (problems: string[]) => void repairs.push(problems),
      },
    };
  };

  it('takes a valid first reply without a second turn', async () => {
    const t = turn(['{"steps":["a"]}']);
    expect(await askStructured('Plan it.', steps, t.turn, 'Stage "plan"')).toEqual({ steps: ['a'] });
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain('Plan it.');
    expect(t.prompts[0]).toContain('Reply format');
  });

  it('sends a rejected reply back once, quoting it (every turn starts a new session)', async () => {
    const t = turn(['{"steps":[]}', '{"steps":["fixed"]}']);
    expect(await askStructured('Plan it.', steps, t.turn, 'Stage "plan"')).toEqual({ steps: ['fixed'] });
    expect(t.prompts).toHaveLength(2);
    expect(t.prompts[1]).toContain('rejected');
    expect(t.prompts[1]).toContain('{"steps":[]}');
    expect(t.prompts[1]).toContain('Plan it.');
    expect(t.repairs).toHaveLength(1);
  });

  it('fails with a StructuredReplyError after the repair is also invalid', async () => {
    const t = turn(['nope', 'still nope']);
    const err = await askStructured('Plan it.', steps, t.turn, 'Stage "plan"').catch((e) => e);
    expect(err).toBeInstanceOf(StructuredReplyError);
    expect(err.message).toContain('Stage "plan"');
    expect(t.prompts).toHaveLength(2);
  });
});

describe('the handoff schemas', () => {
  it('require what the engineer will be held to and make the rest optional', () => {
    const empty = PrdDraftSchema.safeParse({ executiveSummary: 'x', userStories: ['s'], acceptanceCriteria: [] });
    expect(empty.success).toBe(false);
    const ok = PrdDraftSchema.safeParse({ executiveSummary: 'x', userStories: ['s'], acceptanceCriteria: ['c'] });
    expect(ok.success && ok.data.targetPersonas).toEqual([]);
  });

  it('let the designer add tokens of its own', () => {
    const parsed = DesignDraftSchema.safeParse({
      themeTokens: { spec: 'layout', primary: '#123456', elevation: 'soft' },
      componentGuidelines: ['aria-label on icon buttons'],
    });
    expect(parsed.success && parsed.data.themeTokens).toMatchObject({ primary: '#123456', elevation: 'soft' });
  });
});

// ----------------------------------------------------------------------------
// The engine: a stage with a `schema`
// ----------------------------------------------------------------------------

const agents = new Map<string, any>([['agent-a', { name: 'AgentA' }]]);

const workflow = parseWorkflow(
  'demo',
  `
version: 1
request: { id: id }
stages:
  plan:
    agent: agent-a
    prompt: plan
    schema: plan_shape
    vars: { goal: "{{ request.goal }}" }
    output: { goal: "{{ request.goal }}", steps: "{{ reply.steps }}" }
    invalid: { goal: "{{ request.goal }}", steps: [stock], why: "{{ error }}" }
flow:
  - stage: plan
  - finish: done
results:
  done:
    value: "{{ stages.plan }}"
`,
  { agents, readPrompt: () => 'Plan {{goal}}' }
);

function host(schemas: Record<string, OutputSchema> | undefined, events: any[] = []): WorkflowHost {
  return {
    workspace: { bind: () => {}, root: () => '/workspace' },
    journal: { begin: () => ({ size: 0, untracked: [], changedPaths: async () => [], rollback: async () => {} }), end: () => {} },
    session: { create: () => {}, revoke: () => {} },
    telemetry: { record: (e) => void events.push(e), archive: () => {} },
    sla: { verify: () => {} },
    verification: { enabled: () => false, detect: async () => [] },
    usage: { begin: () => () => 0 },
    artifacts: { store: () => {} },
    schemas,
    actions: {},
    operations: {},
  };
}

/** A NodeContext whose agent answers from a queue (the last answer repeats), or fails. */
function ctxWith(answers: Array<string | Error>) {
  const prompts: string[] = [];
  const ctx: any = {
    runId: 'run-1',
    state: { get: () => undefined, set: () => {} },
    runNode: async (target: any, input: any) => {
      if (target.handler) return { output: await target.handler(ctx, input) };
      prompts.push(String(input));
      const next = answers[Math.min(prompts.length - 1, answers.length - 1)];
      if (next instanceof Error) throw next;
      return { output: next };
    },
  };
  return { ctx, prompts };
}

describe('a stage with a schema', () => {
  const request = { id: 'r-1', goal: 'ship it' };

  it('builds its deliverable from the parsed reply', async () => {
    const { ctx, prompts } = ctxWith(['{"steps":["design","build"]}']);
    const result = await runWorkflow(ctx, workflow, request, host({ plan_shape: steps }));
    expect(result).toEqual({ goal: 'ship it', steps: ['design', 'build'] });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Plan ship it');
    expect(prompts[0]).toContain('Reply format');
  });

  it('repairs once, and records that it had to', async () => {
    const events: any[] = [];
    const { ctx, prompts } = ctxWith(['not json', '```json\n{"steps":["ok"]}\n```']);
    const result = await runWorkflow(ctx, workflow, request, host({ plan_shape: steps }, events));
    expect(result).toMatchObject({ steps: ['ok'] });
    expect(prompts).toHaveLength(2);
    expect(events.find((e) => e.eventType === 'STAGE_REPLY_REPAIR')).toMatchObject({ payload: { stage: 'plan' } });
  });

  it('uses the stage\'s `invalid` deliverable when the reply never becomes valid', async () => {
    const { ctx, prompts } = ctxWith(['nope']);
    const result = (await runWorkflow(ctx, workflow, request, host({ plan_shape: steps }))) as any;
    expect(prompts).toHaveLength(2);
    expect(result.steps).toEqual(['stock']);
    expect(result.why).toMatch(/did not produce a valid structured reply/);
  });

  it('still stops the run when the model itself fails: `invalid` is not a fallback for an outage', async () => {
    const { ctx } = ctxWith([new Error('model down')]);
    await expect(runWorkflow(ctx, workflow, request, host({ plan_shape: steps }))).rejects.toThrow('model down');
  });

  it('refuses to start when the host does not provide the schema, before anything runs', async () => {
    const { ctx, prompts } = ctxWith(['{"steps":["a"]}']);
    await expect(runWorkflow(ctx, workflow, request, host(undefined))).rejects.toThrow(/schema "plan_shape"/);
    expect(prompts).toHaveLength(0);
  });

  it('rejects a schema key that is not a name when the workflow is loaded', () => {
    expect(() =>
      parseWorkflow('bad', 'version: 1\nrequest: { id: id }\nstages:\n  s:\n    agent: agent-a\n    prompt: p\n    schema: 3\nflow:\n  - stage: s\n', {
        agents,
        readPrompt: () => 'x',
      })
    ).toThrow(/schema/);
  });
});

// ----------------------------------------------------------------------------
// The engineer's briefing
// ----------------------------------------------------------------------------

describe('what the engineer is briefed with', () => {
  const initiative: any = { initiativeId: 'i-1', title: 'T', description: 'D', targetDirectory: 'src' };

  it('is not cut short: a long spec reaches the engineer whole', () => {
    const long = `${'architecture '.repeat(400)}THE-LAST-SENTENCE`;
    const prompt = buildEngineerPrompt({
      initiative,
      prd: { initiativeId: 'i-1', title: 'T', executiveSummary: `${'goal '.repeat(600)}END-OF-PRD`, targetPersonas: [], userStories: [], acceptanceCriteria: ['c1'], nonFunctionalRequirements: [] },
      spec: { initiativeId: 'i-1', subsystemsImpacted: [], moduleContracts: [], interfaceSpecifications: long, engineeringDirectives: ['d1'] },
    });
    expect(prompt).toContain('THE-LAST-SENTENCE');
    expect(prompt).toContain('END-OF-PRD');
    expect(prompt).not.toContain('(truncated)');
  });

  it('includes the design when there is one, and nothing about design when there is not', () => {
    const withDesign = buildEngineerPrompt({
      initiative,
      design: { designSystemPreset: 'Glass', themeTokens: { spec: 'Use a two-column layout', primary: '#0052CC', contrastRatio: 7 }, componentGuidelines: ['Label every icon button'] },
    });
    expect(withDesign).toContain('Design specification (Glass)');
    expect(withDesign).toContain('Use a two-column layout');
    expect(withDesign).toContain('- primary: #0052CC');
    expect(withDesign).toContain('- Label every icon button');
    expect(buildEngineerPrompt({ initiative })).not.toContain('Design specification');
  });
});

// ----------------------------------------------------------------------------
// End to end, through the real godlion pipeline
// ----------------------------------------------------------------------------

describe('handoffs in the godlion pipeline', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'handoffs-'));
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const PRD = {
    executiveSummary: `${'Goals and scope. '.repeat(200)}PRD-TAIL`,
    userStories: ['As a user, I want passkeys'],
    acceptanceCriteria: ['Users can sign in with a passkey'],
  };
  const SPEC = { interfaceSpecifications: 'Modules: auth/passkey.ts', engineeringDirectives: ['Put the ceremony in auth/passkey.ts'] };
  const DESIGN = { themeTokens: { spec: 'DESIGN-SPEC two-column', primary: '#0052CC' }, componentGuidelines: ['Label every icon button'] };

  let writes = 0;
  function recorder(answers: Record<string, unknown> = {}) {
    const calls: Array<{ agent: string; prompt: string }> = [];
    const runAgent = async (agent: LlmAgent, prompt: string) => {
      calls.push({ agent: agent.name, prompt });
      if (agent.name === 'SoftwareEngineerAgent') {
        await writeWorkspaceFile(`src/generated-${++writes}.ts`, `export const generated = ${writes};\n`);
      }
      const canned: Record<string, unknown> = { ProductManagerAgent: PRD, SystemArchitectAgent: SPEC, UxUiDesignerAgent: DESIGN, ...answers };
      const answer = canned[agent.name];
      return answer === undefined ? `[${agent.name}] done` : typeof answer === 'string' ? answer : JSON.stringify(answer);
    };
    return { calls, runAgent, promptTo: (agent: string) => calls.find((c) => c.agent === agent)?.prompt ?? '' };
  }

  const ask = (title: string) => ({
    initiativeId: 'init-handoff',
    title,
    description: title,
    requestedBy: 'tester',
    isHighImpact: false,
    targetDirectory: 'src',
    workspaceRoot: dir,
  });

  it('hands the engineer the criteria the PM wrote, and the architect the stories', async () => {
    const model = recorder();
    const report = await createInitiativeService({ runAgent: model.runAgent }).submit(ask('Build a passkey registry'), () => {});

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.prd?.acceptanceCriteria).toEqual(['Users can sign in with a passkey']);
    expect(report.architectureSpec?.engineeringDirectives).toEqual(['Put the ceremony in auth/passkey.ts']);

    expect(model.promptTo('SystemArchitectAgent')).toContain('As a user, I want passkeys');
    expect(model.promptTo('SystemArchitectAgent')).toContain('Users can sign in with a passkey');
    const engineer = model.promptTo('SoftwareEngineerAgent');
    expect(engineer).toContain('Users can sign in with a passkey');
    expect(engineer).toContain('Put the ceremony in auth/passkey.ts');
    expect(engineer).toContain('PRD-TAIL');
    // This route does not run the designer, so the stock design is not presented as a decision
    expect(engineer).not.toContain('Design specification');
  });

  it('runs the designer before the engineer and gives the engineer the design', async () => {
    const model = recorder();
    const report = await createInitiativeService({ runAgent: model.runAgent }).submit(ask('Add dark mode theme to the dashboard'), () => {});

    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    const order = model.calls.map((c) => c.agent);
    expect(order.indexOf('UxUiDesignerAgent')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('UxUiDesignerAgent')).toBeLessThan(order.indexOf('SoftwareEngineerAgent'));
    const engineer = model.promptTo('SoftwareEngineerAgent');
    expect(engineer).toContain('DESIGN-SPEC two-column');
    expect(engineer).toContain('- primary: #0052CC');
    expect(engineer).toContain('Label every icon button');
    expect(report.uiUxDeliverable?.themeTokens).toMatchObject({ primary: '#0052CC' });
  });

  it('asks the agent again when its reply is not the requested JSON, then uses the stock PRD if it stays invalid', async () => {
    const model = recorder({ ProductManagerAgent: 'I wrote a lovely PRD but forgot the JSON' });
    const report = await createInitiativeService({ runAgent: model.runAgent }).submit(ask('Build a passkey registry'), () => {});

    expect(model.calls.filter((c) => c.agent === 'ProductManagerAgent')).toHaveLength(2);
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.prd?.executiveSummary).toMatch(/structured PRD was unavailable/);
    expect(report.prd?.acceptanceCriteria.length).toBeGreaterThan(0);
  });
});
