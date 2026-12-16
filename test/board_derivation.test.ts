import { describe, it, expect, beforeEach } from 'vitest';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { buildPlannerInput } from '../src/core/board/planner.js';
import { PLANNER_AGENT_NAME, PLANNER_AGENT_SOURCE } from '../src/core/board/planner_agent.js';
import { FollowUpPlanSchema, handoffSchemas, type FollowUpPlan } from '../src/core/app/handoffs.js';
import { RunCancelledError } from '../src/core/pipelines/engine.js';
import { FakeLauncher } from './support/fake_launcher.js';

const AWS_KEY = `AKIA${'A1B2C3D4E5F6G7H8'}`;

const proposal = (extra: Record<string, unknown> = {}) => ({
  title: 'Add a test for the health route',
  description: 'src/health.ts has no test. Add one in test/health.test.ts.',
  assignee: 'software-engineer',
  priority: 'normal' as const,
  targetDirectory: '',
  highImpact: false,
  sourceArtifactIds: [] as string[],
  dedupKey: 'health test',
  rationale: 'The review found the route untested.',
  ...extra,
});
const plan = (...tasks: Array<ReturnType<typeof proposal>>): FollowUpPlan => ({ reasoning: 'The run left work open.', tasks });

const completed = (extra: Record<string, unknown> = {}) => ({ status: 'EXECUTED_SUCCESSFULLY', summary: 'Added the health route', usage: { totalTokens: 0 }, ...extra });

describe('follow-up work derived from a finished run', () => {
  let store: BoardStore;
  let launcher: FakeLauncher;
  let board: BoardService;
  let saved: Array<{ artifactId: string; title: string; tags: string[]; content: string; savedAt: number }>;
  const logs: string[] = [];

  beforeEach(() => {
    store = new BoardStore(':memory:');
    launcher = new FakeLauncher();
    saved = [];
    board = new BoardService({
      store,
      launcher,
      artifactsOf: async () => [],
      artifactDocs: async () => saved,
      log: (_l, m) => logs.push(m),
    });
    logs.length = 0;
  });

  const task = (extra: Record<string, unknown> = {}) => board.create('godlion', { description: 'Add a health endpoint', assignee: { kind: 'team' }, ...extra });
  /** Runs a task to the end with this report (or this error) and waits for the planner. */
  const runToEnd = async (id: string, ending: Record<string, unknown> = { report: completed() }) => {
    board.run(id);
    launcher.finish(id, ending as never);
    await board.settled();
  };
  const children = (id: string) => store.list().filter((t) => t.parentTaskId === id);

  describe('when the planner is asked', () => {
    it('reads an account of the run: the outcome, the gate\'s findings, failed checks, artifacts, and what is already on the board', async () => {
      const parent = task({ title: 'Health endpoint' });
      const waiting = board.create('godlion', { description: 'Something already waiting', assignee: { kind: 'agent', agentId: 'code-reviewer' } });
      saved = [{ artifactId: 'art-prd-1', title: 'PRD: Health', tags: ['prd'], content: 'Acceptance: the route reports uptime', savedAt: Date.now() + 5 }];

      await runToEnd(parent.id, {
        report: completed({
          summary: 'Added src/health.ts',
          mutatedFiles: ['src/health.ts'],
          qualityGateResult: { passed: true, findings: ['Reviewer: no test covers the route'], reviewNotes: ['Consider naming the route constant'] },
          devOpsDeliverable: { verificationResults: [{ command: 'npm test', status: 'FAILED', output: 'health.test.ts: 1 failed' }] },
          executiveBrief: { escalations: ['Triage saw more than low risk'] },
        }),
      });

      expect(launcher.asked).toHaveLength(1);
      const { app, prompt } = launcher.asked[0];
      expect(app).toBe('godlion');
      expect(prompt).toContain('Health endpoint');
      expect(prompt).toContain('Add a health endpoint');
      expect(prompt).toContain('Done by: the studio team. Outcome: finished');
      expect(prompt).toContain('Added src/health.ts');
      expect(prompt).toContain('Reviewer: no test covers the route');
      expect(prompt).toContain('Consider naming the route constant');
      expect(prompt).toContain('`npm test`: health.test.ts: 1 failed');
      expect(prompt).toContain('Triage saw more than low risk');
      expect(prompt).toContain('- src/health.ts');
      expect(prompt).toContain('[art-prd-1] PRD: Health');
      expect(prompt).toContain('Acceptance: the route reports uptime');
      expect(prompt).toContain(`${waiting.id} [todo] Something already waiting (code-reviewer)`);
      expect(prompt).toContain('at most 3 targeted follow-up task(s)');
    });

    it('is also asked about a run the quality gate failed, and is told so', async () => {
      const parent = task();
      await runToEnd(parent.id, { report: { status: 'FAILED_EXECUTION', summary: 'Gate failed', qualityGateResult: { passed: false, findings: ['No files changed'] } } });
      expect(launcher.asked[0].prompt).toContain('failed (the quality gate or a check rejected it, and its changes were reverted)');
      expect(launcher.asked[0].prompt).toContain('No files changed');
    });

    it('shows only the artifacts the run itself saved, not earlier ones', async () => {
      saved = [
        { artifactId: 'art-old', title: 'From last week', tags: [], content: 'stale', savedAt: 1 },
        { artifactId: 'art-new', title: 'From this run', tags: [], content: 'fresh', savedAt: Date.now() + 5 },
      ];
      await runToEnd(task().id);
      expect(launcher.asked[0].prompt).toContain('art-new');
      expect(launcher.asked[0].prompt).not.toContain('art-old');
    });

    it('is not asked when derivation is switched off', async () => {
      board.saveSettings({ autoDerive: false });
      await runToEnd(task().id);
      expect(launcher.asked).toEqual([]);
    });

    it('is not asked about a run that parked at the gate, was vetoed, was stopped or broke', async () => {
      const parked = task({ highImpact: true });
      await runToEnd(parked.id, { report: { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'x', executiveBrief: { actionRequired: 'sign' } } });
      board.decide(parked.id, { decision: 'REJECTED' });
      launcher.finish(parked.id, { report: { status: 'REJECTED', summary: 'no' } as never });
      await board.settled();

      const stopped = task();
      board.run(stopped.id);
      board.cancel(stopped.id);
      launcher.finish(stopped.id, { error: new RunCancelledError() });
      await board.settled();

      await runToEnd(task().id, { error: new Error('model unreachable') });
      expect(launcher.asked).toEqual([]);
    });

    it('is not asked when the task could not have a child anyway, so the planner costs nothing', async () => {
      // At the depth limit
      const deep = task();
      store.update(deep.id, {}, 1);
      const record = store.insert({ ...store.get(deep.id)!, id: 'TASK-DEEP', depth: 2, rootTaskId: deep.id, parentTaskId: deep.id, fingerprint: null, claimedBy: undefined, startedAt: undefined } as never, 1);
      expect(record.depth).toBe(2);
      await runToEnd('TASK-DEEP');
      expect(launcher.asked).toEqual([]);
      expect(logs.some((m) => /no follow-up work was planned.*level/.test(m))).toBe(true);

      // With the whole tree's budget spent
      const spent = task();
      const run = store.addRun({ taskId: spent.id, rootTaskId: spent.id, initiativeId: spent.id, mode: 'team', trigger: 'human', startedAt: 1 });
      store.finishRun(run, { status: 'completed', tokens: 1, costUsd: 10, finishedAt: 2 });
      await runToEnd(spent.id);
      expect(launcher.asked).toEqual([]);
    });
  });

  describe('what it adds', () => {
    it('queues the proposals in To Do for the agents and team named, marked as derived and tied to where they came from', async () => {
      launcher.planner = async () => ({
        plan: plan(
          proposal(),
          proposal({ title: 'Review the new route', assignee: 'code-reviewer', dedupKey: 'review route', sourceArtifactIds: ['art-prd-1'], priority: 'high' }),
          proposal({ title: 'For a person to place', assignee: '', dedupKey: 'nobody' })
        ),
        totalTokens: 0,
      });
      const parent = task({ priority: 2, workspaceRoot: '/work/repo', budgetUsd: 700 });
      await runToEnd(parent.id);

      const kids = children(parent.id);
      expect(kids).toHaveLength(3);
      const byTitle = Object.fromEntries(kids.map((k) => [k.title, k]));
      expect(byTitle['Add a test for the health route']).toMatchObject({ status: 'todo', assignee: { kind: 'agent', agentId: 'software-engineer' } });
      expect(byTitle['Review the new route']).toMatchObject({ status: 'todo', assignee: { kind: 'agent', agentId: 'code-reviewer' }, priority: 2, sourceArtifactIds: ['art-prd-1'], referenceArtifactIds: ['art-prd-1'] });
      expect(byTitle['For a person to place']).toMatchObject({ status: 'backlog', assignee: null });
      for (const kid of kids) {
        expect(kid).toMatchObject({
          origin: 'artifact-derivation',
          createdBy: 'planner',
          parentTaskId: parent.id,
          rootTaskId: parent.id,
          depth: 1,
          autonomous: false,
          workspaceRoot: '/work/repo',
          budgetUsd: 700,
        });
        expect(kid.createdByRunId).toBe(store.runsOf(parent.id).find((r) => r.mode === 'team')!.id);
        // The reason is kept with the task, for whoever picks it up
        expect(kid.description).toContain('Why: The review found the route untested.');
      }
      expect(logs.some((m) => /added 3 follow-up task\(s\): The run left work open/.test(m))).toBe(true);
    });

    it('inherits the Co-CEO gate from a gated parent, and a proposal may add it', async () => {
      launcher.planner = async () => ({ plan: plan(proposal({ highImpact: true, dedupKey: 'a' }), proposal({ title: 'Other', dedupKey: 'b' })), totalTokens: 0 });
      const plain = task();
      await runToEnd(plain.id);
      const kids = Object.fromEntries(children(plain.id).map((k) => [k.title, k]));
      expect(kids['Add a test for the health route'].highImpact).toBe(true);
      expect(kids.Other.highImpact).toBe(false);

      launcher.planner = async () => ({ plan: plan(proposal({ highImpact: false, dedupKey: 'c' })), totalTokens: 0 });
      const gated = task({ highImpact: true });
      launcher.asked.length = 0;
      board.run(gated.id);
      launcher.finish(gated.id, { report: { status: 'SUSPENDED_AWAITING_APPROVAL', summary: 'x', executiveBrief: { actionRequired: 'sign' } } as never });
      await board.settled();
      board.decide(gated.id, { decision: 'APPROVED' });
      launcher.finish(gated.id, { report: completed() as never });
      await board.settled();
      expect(children(gated.id)[0].highImpact).toBe(true);
    });

    it('drops what cannot be used (an agent that does not exist) and keeps the rest', async () => {
      launcher.planner = async () => ({ plan: plan(proposal({ assignee: 'ceo', dedupKey: 'bad' }), proposal({ title: 'Fine', dedupKey: 'good' })), totalTokens: 0 });
      const parent = task();
      await runToEnd(parent.id);
      expect(children(parent.id).map((k) => k.title)).toEqual(['Fine']);
      expect(logs.some((m) => /could not be used.*"ceo" is not an agent/.test(m))).toBe(true);
    });

    it('stops at the number a run may add, counting what the run\'s own agents already asked for', async () => {
      launcher.planner = async () => ({
        plan: plan(...[1, 2, 3, 4, 5].map((n) => proposal({ title: `Task ${n}`, dedupKey: `k${n}` }))),
        totalTokens: 0,
      });
      const parent = task();
      await runToEnd(parent.id);
      expect(children(parent.id)).toHaveLength(3);
      expect(logs.some((m) => /was not added.*at most 3 task/.test(m))).toBe(true);
    });

    it('is told how many it may propose, which is what the run\'s agents left of the allowance', async () => {
      launcher.planner = async () => undefined;
      const parent = task();
      store.insert(
        { ...store.get(parent.id)!, id: 'TASK-FROMAGENT', origin: 'agent', createdBy: 'agent:X', parentTaskId: parent.id, depth: 1, fingerprint: 'fp-x', createdByRunId: 1, status: 'todo', assignee: { kind: 'team' }, startedAt: null } as never,
        1
      );
      // The first run of this task has id 1: pretend an agent of that run already queued one task
      await runToEnd(parent.id);
      expect(launcher.asked[0].prompt).toContain('at most 2 targeted follow-up task(s)');
    });

    it('does not queue work that is already on the board, nor the same work again when the task is run again', async () => {
      launcher.planner = async () => ({ plan: plan(proposal()), totalTokens: 0 });
      const parent = task();
      await runToEnd(parent.id);
      expect(children(parent.id)).toHaveLength(1);

      // Run again (a person requeued it): the planner proposes the same work, which is already in the tree
      board.update(parent.id, { status: 'backlog' });
      await runToEnd(parent.id);
      expect(children(parent.id)).toHaveLength(1);
      expect(logs.some((m) => /was not added.*already on the board/.test(m))).toBe(true);
    });

    it('proposes nothing when nothing is needed, which is the common case', async () => {
      launcher.planner = async () => ({ plan: { reasoning: 'The task did what was asked.', tasks: [] }, totalTokens: 0 });
      const parent = task();
      await runToEnd(parent.id);
      expect(children(parent.id)).toEqual([]);
      expect(board.get(parent.id).status).toBe('done');
    });
  });

  describe('what it costs and how it fails', () => {
    it('is charged to the task and its tree, like any run, and the budget of the tree then limits more of it', async () => {
      board.saveSettings({ usdPerMillionTokens: 10, treeBudgetUsd: 7 });
      launcher.planner = async () => ({ plan: plan(proposal()), totalTokens: 500_000 });
      const parent = task();
      await runToEnd(parent.id, { report: completed({ usage: { totalTokens: 100_000 } }) });

      // 100k tokens for the run and 500k for the planner, at $10 per million
      expect(board.get(parent.id)).toMatchObject({ totalTokens: 600_000 });
      expect(board.get(parent.id).costUsd).toBeCloseTo(6);
      expect(store.runsOf(parent.id).map((r) => r.mode).sort()).toEqual(['planner', 'team']);
      expect(store.spentByTree(parent.id)).toBeCloseTo(6);
      // $6 of the tree's $7 is spent. The child's own run takes it over, so the planner is not asked about that run
      const child = children(parent.id)[0];
      expect(child).toBeDefined();
      launcher.asked.length = 0;
      await runToEnd(child.id, { report: completed({ usage: { totalTokens: 200_000 } }) });
      expect(store.spentByTree(parent.id)).toBeCloseTo(8);
      expect(launcher.asked).toEqual([]);
      expect(logs.some((m) => /no follow-up work was planned.*\$7 budget/.test(m))).toBe(true);
    });

    it('does not add what the planner proposes once its own cost has used the tree\'s budget', async () => {
      board.saveSettings({ usdPerMillionTokens: 10, treeBudgetUsd: 4 });
      launcher.planner = async () => ({ plan: plan(proposal()), totalTokens: 500_000 });
      const parent = task();
      await runToEnd(parent.id);
      // The planner cost $5 against a $4 budget: it was paid for, and its proposals are refused
      expect(board.get(parent.id).costUsd).toBeCloseTo(5);
      expect(children(parent.id)).toEqual([]);
      expect(logs.some((m) => /was not added.*\$4 budget/.test(m))).toBe(true);
    });

    it('never fails the task: a planner that breaks means no follow-up', async () => {
      launcher.planner = async () => {
        throw new Error('The task planner did not produce a valid structured reply');
      };
      const parent = task();
      await runToEnd(parent.id);
      expect(board.get(parent.id).status).toBe('done');
      expect(children(parent.id)).toEqual([]);
      expect(logs.some((m) => /could not plan follow-up work.*valid structured reply/.test(m))).toBe(true);
    });

    it('says it is busy while it reads, so Autopilot does not start more work in the meantime', async () => {
      let release!: () => void;
      launcher.planner = () =>
        new Promise((resolve) => {
          release = () => resolve({ plan: plan(proposal()), totalTokens: 0 });
        });
      const parent = task();
      board.run(parent.id);
      launcher.finish(parent.id, { report: completed() as never });
      await new Promise((r) => setTimeout(r, 20));
      expect(board.planning).toBe(true);
      // The task itself is already done: only the planning is outstanding
      expect(board.get(parent.id).status).toBe('done');
      release();
      await board.settled();
      expect(board.planning).toBe(false);
      expect(children(parent.id)).toHaveLength(1);
    });

    it('is asked in the parent\'s workspace', async () => {
      const parent = task({ workspaceRoot: '/work/other' });
      await runToEnd(parent.id);
      expect(launcher.asked[0].workspaceRoot).toBe('/work/other');
    });
  });
});

describe('the account the planner is given', () => {
  const base = {
    task: { id: 'TASK-1', title: 'Health', description: 'Add it', assignee: null, app: 'godlion', depth: 0 },
    outcome: 'completed' as const,
    report: { summary: 'Done' },
    artifacts: [],
    tree: [],
    ready: [],
    maxTasks: 2,
  };

  it('has only the sections it has facts for, and always says what is asked of it', () => {
    const text = buildPlannerInput(base);
    expect(text).toContain('Done by: nobody yet. Outcome: finished.');
    expect(text).toContain('Propose at most 2 targeted follow-up task(s), or none');
    expect(text).not.toContain('## Quality gate');
    expect(text).not.toContain('## Checks that failed');
    expect(text).not.toContain('## Artifacts');
    expect(text).toContain('Tasks of the same line of work:\n- (none)');
  });

  it('never shows a credential that ended up in a report or an artifact', () => {
    const text = buildPlannerInput({
      ...base,
      report: { summary: `Set key ${AWS_KEY}`, qualityGateResult: { passed: false, findings: [`Found ${AWS_KEY} in src/a.ts`] } },
      artifacts: [{ artifactId: 'art-1', title: 'Notes', tags: [], content: `password=hunter2hunter2 ${AWS_KEY}` }],
    });
    expect(text).not.toContain(AWS_KEY);
  });

  it('cuts what is long, so one run cannot fill the planner\'s context', () => {
    const text = buildPlannerInput({
      ...base,
      report: { summary: 's'.repeat(10_000), mutatedFiles: Array.from({ length: 60 }, (_, i) => `src/f${i}.ts`) },
      artifacts: Array.from({ length: 12 }, (_, i) => ({ artifactId: `art-${i}`, title: 't', tags: [], content: 'c'.repeat(9000) })),
    });
    expect(text.length).toBeLessThan(40_000);
    expect(text).toContain('... and 20 more');
    expect(text).toContain('(4 more artifact(s) not shown)');
  });
});

describe('the planner agent and its reply', () => {
  it('is a definition the loader accepts, with read tools only', async () => {
    const { parseAgentDefinition } = await import('../src/profiles/shared/agent_format.js');
    const def = parseAgentDefinition(PLANNER_AGENT_SOURCE, 'planner');
    expect(def.name).toBe(PLANNER_AGENT_NAME);
    expect(def.tools).toEqual(['read_workspace_file', 'list_workspace_directory']);
    expect(def.instruction).toContain('Most runs need no follow-up');
  });

  it('accepts an empty plan and a full one, fills defaults, and refuses more than five tasks or a task with no reason', () => {
    const check = handoffSchemas.follow_up_plan.check;
    expect(check({ reasoning: 'None needed.' })).toMatchObject({ ok: true, value: { tasks: [] } });
    const task = { title: 't', description: 'd', rationale: 'r' };
    expect(check({ reasoning: 'x', tasks: [task] })).toMatchObject({ ok: true, value: { tasks: [{ assignee: '', priority: 'normal', highImpact: false, sourceArtifactIds: [] }] } });
    expect(check({ reasoning: 'x', tasks: Array(6).fill(task) })).toMatchObject({ ok: false });
    expect(check({ reasoning: 'x', tasks: [{ title: 't', description: 'd' }] })).toMatchObject({ ok: false, issues: [expect.stringContaining('rationale')] });
    expect(FollowUpPlanSchema.safeParse({ reasoning: 'x', tasks: [{ ...task, priority: 'urgent' }] }).success).toBe(false);
  });
});
