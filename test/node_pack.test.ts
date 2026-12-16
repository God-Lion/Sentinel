import { describe, it, expect } from 'vitest';
import { godlion, serafort as enterprise } from './support/apps.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseNodePack,
  loadNodePacks,
  discoverNodePackIds,
  registerNodeType,
  nodeTypes,
  parseWorkflow,
  type NodePackEnvironment,
  type WorkflowHost,
} from '../src/core/index.js';

const agents = new Map<string, any>([['agent-a', { name: 'AgentA' }]]);

const workflow = parseWorkflow(
  'demo',
  `
version: 1
request: { id: id }
stages:
  greet:
    agent: agent-a
    prompt: greet
    vars: { who: "{{ request.who }}" }
    output: { greeting: "{{ reply }}", who: "{{ request.who }}" }
flow:
  - stage: greet
  - finish: done
results:
  done: { value: "{{ stages.greet }}" }
`,
  { agents, readPrompt: () => 'Say hello to {{who}}' }
);

const host = {
  usage: { begin: () => () => 0 },
  telemetry: { record: () => {}, archive: () => {} },
  actions: {},
  operations: {},
  artifacts: { store: () => {} },
} as unknown as WorkflowHost;

const environment: NodePackEnvironment = {
  workflow: (id) => {
    if (id !== 'demo') throw new Error(`No workflow "${id}"`);
    return workflow;
  },
  agents,
  hosts: { default: host },
};

const ctx = () => {
  const ctx: any = {
    runId: 'r1',
    state: { get: () => undefined, set: () => {} },
    runNode: async (target: any, input: any) => {
      if (target.handler) return { output: await target.handler(ctx, input) };
      return { output: `hi (${String(input)})` };
    },
  };
  return ctx;
};

const pack = (nodes: string, header = 'version: 1\nname: demo\nworkflows: { main: demo }\n') =>
  parseNodePack(`${header}nodes:\n${nodes}`, environment, 'demo');

describe('the app pack', () => {
  it('is loaded from src/profiles/godlion/nodes/app.yaml and declares every node the application exposes', () => {
    expect(discoverNodePackIds(godlion.assets.NODE_PACKS_DIR)).toContain('app');
    const serafort = godlion.pack;
    expect(serafort.nodeNames()).toEqual(
      expect.arrayContaining([
        'ExecutiveOrchestrator',
        'DevlopementMatrixWorkflow',
        'WorkspaceInquiryNode',
        'QualityGateNode',
        'CtoExecutionNode',
      ])
    );
    // godlion works without a human checkpoint, so its pack declares no approval node; serafort's does
    expect(serafort.nodeNames()).not.toContain('humanCoCeoApprovalGate');
    expect(enterprise.pack.nodeNames()).toContain('humanCoCeoApprovalGate');
  });

  it('builds nodes whose names and options match their declaration', () => {
    const serafort = godlion.pack;
    expect(serafort.node('ExecutiveOrchestrator')).toMatchObject({ name: 'ExecutiveOrchestrator' });
    const gate = enterprise.pack.node('humanCoCeoApprovalGate');
    expect(gate.rerunOnResume ?? gate.config?.rerunOnResume).toBe(true);
    expect(serafort.node('DevOpsNode').name).toBe('DevOpsNode');
    expect(serafort.node('DevlopementMatrixWorkflow').name).toBe('DevlopementMatrixWorkflow');
  });

  it('looks up its workflows by alias and rejects an alias it does not have', () => {
    const serafort = godlion.pack;
    expect(serafort.workflowId('devlopement')).toBe('devlopement');
    expect(serafort.definition('devlopement').id).toBe('devlopement');
    expect(() => serafort.workflowId('nope')).toThrow(/no workflow alias "nope"/);
    expect(() => serafort.node('Nope')).toThrow(/no node "Nope"/);
  });

  it('adapts a stage node input with templates: a bare initiative and { initiative } reach the stage the same way', async () => {
    const serafort = godlion.pack;
    const initiative = { initiativeId: 'i1', title: 'Add login', description: 'd', requestedBy: 'u', targetDirectory: 'src' };
    const bare = await serafort.node('LeadArchitectNode').handler(ctx(), initiative);
    const wrapped = await serafort.node('LeadArchitectNode').handler(ctx(), { initiative });
    expect(bare.subsystemsImpacted).toEqual(['src']);
    expect(wrapped).toEqual(bare);
  });
});

describe('node types', () => {
  it('lists the built-in types', () => {
    expect(nodeTypes()).toEqual(expect.arrayContaining(['orchestrator', 'workflow', 'approval', 'stage', 'agent', 'alias']));
  });

  it('builds orchestrator, workflow, stage, agent and alias nodes from a pack', async () => {
    const p = pack(`
  - { name: DemoOrchestrator, type: orchestrator, workflow: main }
  - { name: DemoWorkflow, type: workflow, orchestrator: DemoOrchestrator }
  - name: GreetNode
    type: stage
    workflow: main
    stage: greet
    scope: { request: "{{ input }}" }
  - name: ShoutNode
    type: agent
    agent: agent-a
    prompt: "Shout {{ input.word }}"
    output: { shouted: "{{ reply | upper }}" }
  - { name: GreetAgain, type: alias, of: GreetNode }
`);
    expect(p.node('DemoWorkflow').name).toBe('DemoWorkflow');

    expect(await p.node('GreetNode').handler(ctx(), { who: 'Ann' })).toEqual({ greeting: 'hi (Say hello to Ann)', who: 'Ann' });
    expect(await p.node('ShoutNode').handler(ctx(), { word: 'go' })).toEqual({ shouted: 'HI (SHOUT GO)' });
    expect(await p.node('GreetAgain').handler(ctx(), { who: 'Bo' })).toEqual({ greeting: 'hi (Say hello to Bo)', who: 'Bo' });
    expect(await p.run('main', ctx(), { id: 'x', who: 'Cy' })).toEqual({ greeting: 'hi (Say hello to Cy)', who: 'Cy' });
  });

  it('lets a pack use a node type registered by the application', async () => {
    registerNodeType('constant', {
      keys: ['value'],
      validate: (spec, _pack, fail) => {
        if (spec.value === undefined) fail('needs "value"');
      },
      create: (spec) => ({ name: spec.name, handler: async () => spec.value }),
    });
    expect(nodeTypes()).toContain('constant');

    const p = pack('  - { name: Answer, type: constant, value: 42 }\n');
    expect(await p.node('Answer').handler()).toBe(42);
    expect(() => pack('  - { name: Bad, type: constant }\n')).toThrow(/node "Bad": needs "value"/);
    expect(() => registerNodeType('constant', { keys: [], create: () => ({}) })).toThrow(/already registered/);
  });
});

describe('pack validation', () => {
  it.each([
    ['an unknown type', '  - { name: A, type: nope }\n', /node "A" has unknown type "nope"/],
    ['an unknown key for the type', '  - { name: A, type: alias, of: B, extra: 1 }\n', /unknown key "extra"/],
    ['a duplicate name', '  - { name: A, type: alias, of: A }\n  - { name: A, type: alias, of: A }\n', /declared twice/],
    ['an alias without a target', '  - { name: A, type: alias }\n', /needs "of"/],
    ['a workflow alias the pack does not define', '  - { name: A, type: orchestrator, workflow: ghost }\n', /no workflow alias "ghost"/],
    ['a stage the workflow does not have', '  - { name: A, type: stage, workflow: main, stage: ghost }\n', /no stage "ghost"/],
    ['a stage template that does not compile', '  - { name: A, type: stage, workflow: main, stage: greet, args: { x: "{{ a && }}" } }\n', /args/],
    ['an orchestrator declared after the workflow that wraps it', '  - { name: W, type: workflow, orchestrator: O }\n  - { name: O, type: orchestrator, workflow: main }\n', /no node "O"/],
    ['an approval gate the workflow does not declare', '  - { name: Gate, type: approval, workflow: main }\n', /no approval step whose node is "Gate"/],
    ['an agent without a definition', '  - { name: A, type: agent, agent: ghost, prompt: hi }\n', /agent "ghost"/],
    ['an agent node without a prompt', '  - { name: A, type: agent, agent: agent-a }\n', /needs "prompt"/],
  ])('rejects %s', (_name, nodes, message) => {
    expect(() => pack(nodes)).toThrow(message);
    expect(() => pack(nodes)).toThrow(/Node pack "demo"/);
  });

  it.each([
    ['an unknown top-level key', 'version: 1\nname: demo\nextra: 1\n', /unknown top-level key "extra"/],
    ['a missing name', 'version: 1\n', /needs a "name"/],
    ['an unregistered host', 'version: 1\nname: demo\nhost: ghost\n', /host "ghost" is not registered/],
    ['a workflow alias for an unknown workflow', 'version: 1\nname: demo\nworkflows: { a: nope }\n', /No workflow "nope"/],
  ])('rejects %s', (_name, header, message) => {
    expect(() => pack('  - { name: A, type: alias, of: A }\n', header)).toThrow(message);
  });

  it('rejects a pack with no nodes', () => {
    expect(() => parseNodePack('version: 1\nname: demo\nnodes: []\n', environment, 'demo')).toThrow(/non-empty list/);
  });
});

describe('pack discovery', () => {
  it('picks up a new pack file with no code change, ignoring _ files, and requires the name to match the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'packs-'));
    const yaml = (name: string) => `version: 1\nname: ${name}\nworkflows: { main: demo }\nnodes:\n  - { name: Run, type: orchestrator, workflow: main }\n`;
    writeFileSync(join(dir, 'one.yaml'), yaml('one'));
    writeFileSync(join(dir, '_draft.yaml'), yaml('_draft'));
    writeFileSync(join(dir, 'notes.md'), 'not a pack');
    expect(discoverNodePackIds(dir)).toEqual(['one']);

    writeFileSync(join(dir, 'brand-new.yaml'), yaml('brand-new'));
    const loaded = loadNodePacks(environment, dir);
    expect([...loaded.keys()]).toEqual(['brand-new', 'one']);
    expect(loaded.get('brand-new')!.node('Run').name).toBe('Run');

    writeFileSync(join(dir, 'mismatch.yaml'), yaml('other'));
    expect(() => loadNodePacks(environment, dir)).toThrow(/declares name "other"/);
  });
});
