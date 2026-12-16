/**
 * Node packs: declare the ADK nodes an application exposes in a YAML file (`<pack>.yaml` in the node pack directory) instead of
 * building them in TypeScript. Each entry has a `type`; the type decides how the node is built, so a new kind of
 * node is one `registerNodeType` call and every pack can use it.
 *
 * Built-in types:
 *   orchestrator  runs a whole workflow                        { workflow }
 *   workflow      an ADK Workflow around an orchestrator node  { orchestrator }
 *   approval      the human approval gate a workflow declares  { workflow }   (name = the gate's `node`)
 *   stage         runs one stage of a workflow on its own      { workflow, stage, scope?, args? }
 *   agent         one agent turn from a prompt template        { agent, prompt, output? }
 *   alias         another node of the same pack                { of }
 *
 * `scope` and `args` of a `stage` node, and `prompt` and `output` of an `agent` node, are templates over
 * `input` (what the node was called with), so the adapters that used to be TypeScript are data.
 *
 * A pack also names the workflows it uses (`workflows: { alias: workflow-id }`) and its default `host`, and
 * offers `run`, `route` and `feature` to work with them by alias. It resolves workflows, agents and hosts through the
 * `NodePackEnvironment` it is loaded with, so each application's pack sees only that application's.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse } from 'yaml';
import { node, type NodeContext, type LlmAgent } from '@google/adk';
import { checkTree, compileTemplate, renderTree, type Scope } from './expr.js';
import {
  createAdkWorkflow,
  createApprovalGateNode,
  createOrchestratorNode,
  findApproval,
  renderVars,
  runStageOnce,
  runWorkflow,
  type WorkflowHost,
} from './engine.js';
import { evaluateRoutingFeature, resolveRoute, type RoutePlan } from './router.js';
import type { WorkflowDefinition } from './workflows.js';

type Raw = Record<string, any>;

/** Everything a pack may reference by name. */
export interface NodePackEnvironment {
  workflow(id: string): WorkflowDefinition;
  agents: ReadonlyMap<string, LlmAgent>;
  hosts: Readonly<Record<string, WorkflowHost>>;
}

/** How one type of node is declared and built. */
export interface NodeTypeDefinition {
  /** Keys an entry of this type may use besides `name` and `type`. */
  keys: readonly string[];
  /** Checks an entry (names resolve, templates compile); throw through `fail`. Runs when the pack loads. */
  validate?(spec: Raw, pack: NodePack, fail: (message: string) => never): void;
  /** Builds the node. Entries earlier in the file are already built and reachable with `pack.node(name)`. */
  create(spec: Raw, pack: NodePack): unknown;
}

const NODE_TYPES = new Map<string, NodeTypeDefinition>();

/** Adds a kind of node that packs can declare with `type: <name>`. */
export function registerNodeType(type: string, definition: NodeTypeDefinition): void {
  if (NODE_TYPES.has(type)) throw new Error(`Node type "${type}" is already registered`);
  NODE_TYPES.set(type, definition);
}

export function nodeTypes(): string[] {
  return [...NODE_TYPES.keys()];
}

/** One loaded pack: its nodes by name, plus helpers to use its workflows by alias. */
export class NodePack {
  private readonly built = new Map<string, unknown>();

  constructor(
    readonly name: string,
    readonly description: string | undefined,
    readonly hostName: string,
    private readonly workflowIds: Readonly<Record<string, string>>,
    readonly environment: NodePackEnvironment
  ) {}

  /** @internal used while the pack loads */
  register(name: string, built: unknown): void {
    this.built.set(name, built);
  }

  node<T = any>(name: string): T {
    if (!this.built.has(name)) throw new Error(`Node pack "${this.name}" has no node "${name}". Nodes: ${[...this.built.keys()].join(', ')}`);
    return this.built.get(name) as T;
  }

  nodeNames(): string[] {
    return [...this.built.keys()];
  }

  workflowId(alias: string): string {
    const id = this.workflowIds[alias];
    if (!id) throw new Error(`Node pack "${this.name}" has no workflow alias "${alias}". Aliases: ${Object.keys(this.workflowIds).join(', ')}`);
    return id;
  }

  /** Looks the definition up on every use, so a run always sees the registry's current copy. */
  definition = (alias: string): WorkflowDefinition => this.environment.workflow(this.workflowId(alias));

  host(name: string = this.hostName): WorkflowHost {
    const host = this.environment.hosts[name];
    if (!host) throw new Error(`Node pack "${this.name}" uses host "${name}", which is not registered (have: ${Object.keys(this.environment.hosts).join(', ')})`);
    return host;
  }

  /** Runs the aliased workflow for a request and returns its result. */
  run(alias: string, ctx: NodeContext, request: unknown): Promise<unknown> {
    return runWorkflow(ctx, () => this.definition(alias), request, this.host());
  }

  /** The aliased workflow's routing plan for a request. */
  route(alias: string, request: unknown): RoutePlan {
    return resolveRoute(this.definition(alias), request);
  }

  /** One routing feature of the aliased workflow, evaluated for a request. */
  feature(alias: string, feature: string, request: unknown): unknown {
    return evaluateRoutingFeature(this.definition(alias), feature, request);
  }
}

// ============================================================================
// Built-in node types
// ============================================================================

/** The workflow alias an entry names, checked against the pack. */
function workflowOf(spec: Raw, pack: NodePack, fail: (m: string) => never): WorkflowDefinition {
  if (typeof spec.workflow !== 'string') fail('needs "workflow" (a workflow alias of the pack)');
  try {
    return pack.definition(spec.workflow);
  } catch (err: any) {
    return fail(err.message);
  }
}

const checkTemplates = (value: unknown, where: string, fail: (m: string) => never) => {
  try {
    checkTree(value);
  } catch (err: any) {
    fail(`${where}: ${err.message}`);
  }
};

registerNodeType('orchestrator', {
  keys: ['workflow'],
  validate(spec, pack, fail) {
    const definition = workflowOf(spec, pack, fail);
    if (!definition.spec.flow) fail(`workflow "${definition.id}" has no "flow" to run`);
  },
  create: (spec, pack) =>
    createOrchestratorNode({ name: spec.name, definition: () => pack.definition(spec.workflow), host: pack.host() }),
});

registerNodeType('workflow', {
  keys: ['orchestrator'],
  validate(spec, pack, fail) {
    if (typeof spec.orchestrator !== 'string') fail('needs "orchestrator" (the name of an orchestrator node declared above it)');
    try {
      pack.node(spec.orchestrator);
    } catch (err: any) {
      fail(err.message);
    }
  },
  create: (spec, pack) => createAdkWorkflow(spec.name, pack.node(spec.orchestrator)),
});

registerNodeType('approval', {
  keys: ['workflow'],
  validate(spec, pack, fail) {
    const definition = workflowOf(spec, pack, fail);
    try {
      findApproval(definition, spec.name);
    } catch {
      fail(`workflow "${definition.id}" has no approval step whose node is "${spec.name}"`);
    }
  },
  create: (spec, pack) =>
    createApprovalGateNode(() => pack.definition(spec.workflow), pack.host(), (definition) => findApproval(definition, spec.name)),
});

registerNodeType('stage', {
  keys: ['workflow', 'stage', 'scope', 'args'],
  validate(spec, pack, fail) {
    const definition = workflowOf(spec, pack, fail);
    if (typeof spec.stage !== 'string') fail('needs "stage"');
    try {
      definition.stage(spec.stage);
    } catch (err: any) {
      fail(err.message);
    }
    checkTemplates(spec.scope, 'scope', fail);
    checkTemplates(spec.args, 'args', fail);
  },
  create(spec, pack) {
    const scopeSpec = spec.scope ?? { request: '{{ input }}' };
    const argsSpec = spec.args ?? {};
    return node(
      async (ctx: NodeContext, input: unknown) => {
        const seen: Scope = { input };
        return runStageOnce(
          ctx,
          () => pack.definition(spec.workflow),
          pack.host(),
          spec.stage,
          renderVars(scopeSpec, seen) as Scope,
          renderTree(argsSpec, seen) as Record<string, unknown>
        );
      },
      { name: spec.name }
    );
  },
});

registerNodeType('agent', {
  keys: ['agent', 'prompt', 'output'],
  validate(spec, pack, fail) {
    if (typeof spec.agent !== 'string' || !pack.environment.agents.has(spec.agent)) {
      fail(`uses agent "${String(spec.agent)}", which has no definition (have: ${[...pack.environment.agents.keys()].join(', ')})`);
    }
    if (typeof spec.prompt !== 'string' || !spec.prompt) fail('needs "prompt" (a template over `input`)');
    checkTemplates(spec.prompt, 'prompt', fail);
    checkTemplates(spec.output, 'output', fail);
  },
  create: (spec, pack) =>
    node(
      async (ctx: NodeContext, input: unknown) => {
        const prompt = compileTemplate(spec.prompt).render({ input });
        const res = await ctx.runNode(pack.environment.agents.get(spec.agent)!, prompt);
        return spec.output === undefined ? res.output : renderTree(spec.output, { input, reply: res.output });
      },
      { name: spec.name }
    ),
});

registerNodeType('alias', {
  keys: ['of'],
  validate(spec, _pack, fail) {
    if (typeof spec.of !== 'string' || !spec.of) fail('needs "of" (the name of another node of the pack)');
  },
  // Looked up when called, so the target may be declared anywhere in the pack
  create: (spec, pack) =>
    node(async (ctx: NodeContext, input: unknown) => (await ctx.runNode(pack.node(spec.of), input)).output, { name: spec.name }),
});

// ============================================================================
// Loading packs
// ============================================================================

const PACK_KEYS = new Set(['version', 'name', 'description', 'host', 'workflows', 'nodes']);
const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** Parses and builds one pack; every name it mentions must resolve, so a typo fails at startup. */
export function parseNodePack(source: string, environment: NodePackEnvironment, label = 'pack'): NodePack {
  const fail = (message: string): never => {
    throw new Error(`Node pack "${label}": ${message}`);
  };

  const doc: any = parse(source);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('must be a YAML mapping');
  for (const key of Object.keys(doc)) if (!PACK_KEYS.has(key)) fail(`unknown top-level key "${key}"`);
  if (typeof doc.name !== 'string' || !doc.name) fail('needs a "name"');
  if (doc.description !== undefined && typeof doc.description !== 'string') fail('"description" must be a string');

  const hostName = doc.host ?? 'default';
  if (typeof hostName !== 'string' || !environment.hosts[hostName]) {
    fail(`host "${String(hostName)}" is not registered (have: ${Object.keys(environment.hosts).join(', ')})`);
  }

  const workflows: Record<string, string> = {};
  if (doc.workflows !== undefined) {
    if (!doc.workflows || typeof doc.workflows !== 'object' || Array.isArray(doc.workflows)) fail('"workflows" must map an alias to a workflow id');
    for (const [alias, id] of Object.entries<any>(doc.workflows)) {
      if (!NAME.test(alias)) fail(`workflow alias "${alias}" is not allowed`);
      if (typeof id !== 'string') fail(`workflow alias "${alias}" must name a workflow id`);
      try {
        environment.workflow(id);
      } catch (err: any) {
        fail(err.message);
      }
      workflows[alias] = id;
    }
  }

  if (!Array.isArray(doc.nodes) || doc.nodes.length === 0) fail('"nodes" must be a non-empty list');

  const pack = new NodePack(doc.name, doc.description, hostName, workflows, environment);
  const seen = new Set<string>();
  (doc.nodes as unknown[]).forEach((entry, i) => {
    const where = `nodes[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`${where} must be a mapping`);
    const spec = entry as Raw;
    if (typeof spec.name !== 'string' || !spec.name) fail(`${where} needs a "name"`);
    const at = `node "${spec.name}"`;
    if (seen.has(spec.name)) fail(`${at} is declared twice`);
    const type = NODE_TYPES.get(spec.type);
    if (!type) fail(`${at} has unknown type "${String(spec.type)}" (have: ${nodeTypes().join(', ')})`);
    const definition = type!;
    for (const key of Object.keys(spec)) {
      if (key !== 'name' && key !== 'type' && !definition.keys.includes(key)) fail(`${at} (${spec.type}) has unknown key "${key}"`);
    }
    definition.validate?.(spec, pack, (message) => fail(`${at}: ${message}`));
    pack.register(spec.name, definition.create(spec, pack));
    seen.add(spec.name);
  });
  return pack;
}

/** Ids of every pack in `dir`: each `*.yaml` file whose name does not start with `_`, sorted. */
export function discoverNodePackIds(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('_'))
    .map((f) => basename(f, '.yaml'))
    .sort();
}

/** Loads every pack found in `dir`, keyed by name (which must match the file name). A broken pack throws. */
export function loadNodePacks(environment: NodePackEnvironment, dir: string): Map<string, NodePack> {
  const packs = new Map<string, NodePack>();
  for (const id of discoverNodePackIds(dir)) {
    const pack = parseNodePack(readFileSync(join(dir, `${id}.yaml`), 'utf8'), environment, id);
    if (pack.name !== id) throw new Error(`Node pack file "${id}.yaml" declares name "${pack.name}"; they must match`);
    packs.set(id, pack);
  }
  return packs;
}

/**
 * The pack `<name>.yaml` from `dir`. A broken pack throws here, so an application that loads its pack at startup fails
 * at startup rather than in the middle of a run.
 */
export function loadNodePack(name: string, environment: NodePackEnvironment, dir: string): NodePack {
  const file = join(dir, `${name}.yaml`);
  if (!existsSync(file)) throw new Error(`No node pack "${name}". Available: ${discoverNodePackIds(dir).join(', ')}`);
  const pack = parseNodePack(readFileSync(file, 'utf8'), environment, name);
  if (pack.name !== name) throw new Error(`Node pack file "${name}.yaml" declares name "${pack.name}"; they must match`);
  return pack;
}
