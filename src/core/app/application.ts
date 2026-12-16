/**
 * The application factory. An application (a profile, e.g. `profiles/<name>`) is data (agents, workflows, a node pack)
 * plus a few names; `createApplication` turns that into the running thing: it loads the agents and workflows from the
 * definitions, builds the host, loads the node pack and returns the operations the server, UI and tests use. Nothing
 * an application needs beyond its own schemas and node exports is written twice.
 *
 * An application owns everything it loads (agent library, agents, workflows, host, pack). The engine keeps no
 * per-application state, so any number of applications can be built, and served, in one process.
 */
import type { NodeContext, LlmAgent } from '@google/adk';
import type { z } from 'zod';
import type { AgentLibrary } from '../pipelines/agents.js';
import { loadNodePack, type NodePack, type NodePackEnvironment } from '../pipelines/nodes.js';
import { loadWorkflows, type WorkflowDefinition } from '../pipelines/workflows.js';
import { collectSteps, runWorkflow, type WorkflowHost } from '../pipelines/engine.js';
import { loadPersonas, personaFileName, type PersonaRegistry } from '../personas/registry.js';
import { resolveRoute } from '../pipelines/router.js';
import { assignableAgents, createAssignedWorkflow } from './assigned_workflow.js';
import { PLANNER_AGENT_NAME, PLANNER_AGENT_SOURCE } from '../board/planner_agent.js';
import { GOAL_PLANNER_AGENT_NAME, GOAL_PLANNER_AGENT_SOURCE } from '../board/goal_planner_agent.js';
import type { InitiativeApp, InitiativeLike, RunPlanSummary, RunReport } from '../server/app.js';
import { createDomainSchemas, type DomainSchemaOptions } from './schemas.js';
import { buildCatalog, type Catalog, type CatalogExtras, type CatalogPreset } from '../server/catalog.js';
import { InitiativeService, type ServiceOptions } from '../server/initiative_service.js';
import type { AppAssets } from './assets.js';
import { createAgentLibrary } from './agent_setup.js';
import { createWorkflowHost, type HostOverrides } from './host.js';

/**
 * The routing plan a workflow's `routing` rules produce. `stages` says which stages run; the flags a workflow declares
 * (`requires:` on a stage, `approval_flag:` in `routing`) are added by name, so a profile with other stages has other
 * flags. The ones below are what the bundled profiles declare; each is absent when the workflow does not.
 * `TArchetype` is the set of archetypes the workflow can classify a request as.
 */
export interface ExecutionPlan<TArchetype extends string = string> extends RunPlanSummary {
  archetype: TArchetype;
  /** Stage id -> does the plan run it. */
  stages: Record<string, boolean>;
  approval: boolean;
  requiresApproval?: boolean;
  requiresPrd?: boolean;
  requiresArchitect?: boolean;
  requiresEngineer?: boolean;
  requiresUiUx?: boolean;
  requiresDevOps?: boolean;
  /** A single read-only agent that answers a question about the codebase. */
  requiresAnalyst?: boolean;
  requiresQualityGate?: boolean;
  [flag: string]: unknown;
}

/** What a profile says about itself, carried on the application for the server and the UI. */
export interface ApplicationProfileInfo {
  description?: string;
  /** Id of the profile this one extends. */
  extends?: string;
  /** Built-in profiles ship with the code and are not edited in place. */
  builtin: boolean;
  ui?: { icon?: string; color?: string };
  /** `none`: the team is declared to work without a human checkpoint. Absent or `required`: its workflow must keep one. */
  humanApproval?: 'required' | 'none';
  /** Role of the required approver, e.g. 'admin' | 'reviewer' | 'owner'. */
  approverRole?: 'admin' | 'reviewer' | 'owner' | string;
  /** Dynamic governance configuration */
  governance?: {
    mode: 'dual' | 'autonomous';
    approverRole: string;
    approvalLabel: string;
  };
}

export interface ApplicationSpec<I extends InitiativeLike> {
  /** What a request names to address this application (`?app=` / `x-pipeline-app`), and its key in `src/apps.ts`. */
  id: string;
  /** Shown in the server's startup line. */
  name: string;
  /**
   * Prefix of the application's settings: `<envPrefix>_ALLOWED_ROOTS`, and `<envPrefix>_SERVER_PORT` when it is the
   * server's default application.
   */
  envPrefix: string;
  /** Result of `defineAssets(import.meta.url)`; the definitions the application loads. */
  assets: AppAssets;
  /** Validates a client-supplied initiative. */
  initiativeSchema: z.ZodType<I>;
  /** Alias, in the node pack's `workflows:`, of the workflow that runs an initiative end to end. */
  workflow: string;
  /** The node pack (`nodes/<pack>.yaml`) and the host it names. Both default to `app`. */
  pack?: string;
  /** Tools the application's agents may list beyond the shared set. */
  extraTools?: readonly unknown[];
  /** Replaces the shared engineering actions and operations on the host. */
  host?: HostOverrides;
  /** One-click starting points the catalog offers; read on every catalog request. */
  presets?: () => CatalogPreset[];
  /** The default design system and audit record fields (`createDomainSchemas`). Defaults to a plain design system and no audit fields. */
  domain?: DomainSchemaOptions<any>;
  /** What the application says about itself when a profile built it. */
  profile?: ApplicationProfileInfo;
}

export interface Application<I extends InitiativeLike, R extends RunReport, P extends RunPlanSummary> {
  readonly id: string;
  readonly name: string;
  readonly envPrefix: string;
  readonly assets: AppAssets;
  readonly host: WorkflowHost;
  /** The loaded node pack: `pack.node(name)` for the typed node exports. */
  readonly pack: NodePack;
  readonly library: AgentLibrary;
  /** Every `personas/*.yaml` (none when the profile has no such folder). */
  readonly personas: PersonaRegistry;
  /** Every `agents/*.md`, keyed by definition name (`dev-ops`). */
  readonly agents: ReadonlyMap<string, LlmAgent>;
  /** Every `workflows/<id>/pipeline.yaml`, keyed by folder name. */
  readonly workflows: ReadonlyMap<string, WorkflowDefinition>;
  readonly initiativeApp: InitiativeApp<I, R>;
  /** The schemas the application tunes (UX/UI deliverable, execution result), from its `domain` settings. */
  readonly schemas: ReturnType<typeof createDomainSchemas<any>>;
  readonly profile: ApplicationProfileInfo;
  getAgent(name: string): LlmAgent;
  listAgents(): LlmAgent[];
  getWorkflow(id: string): WorkflowDefinition;
  listWorkflows(): WorkflowDefinition[];
  presets(): CatalogPreset[];
  /** What this application is made of, read from its definitions. Presets are included only when `extras` give them. */
  catalog(extras?: CatalogExtras): Catalog;
  /** Classifies an initiative with the workflow's `routing` rules. */
  resolveExecutionPlan(initiative: I): P;
  /**
   * True for a plain question about the codebase ("list all mcp tools we have"). Deliberately conservative:
   * one change verb anywhere sends the prompt down the normal engineering path, so a misjudgement costs
   * tokens, never an unrequested edit.
   */
  isReadOnlyQuestion(title: string, description: string): boolean;
  /**
   * Runs an initiative end to end. The change journal spans the whole run, including the evaluation
   * deliberation, so nothing an agent does before the human approver signs off can outlive a
   * suspension, a veto or a crash.
   */
  executeInitiative(ctx: NodeContext, initiative: I): Promise<R>;
  /** Runs another workflow of the pack by its alias. */
  runWorkflow<T>(alias: string, ctx: NodeContext, input: unknown): Promise<T>;
  /** An `InitiativeService` running this application. */
  createInitiativeService(options?: Omit<ServiceOptions, 'app'>): InitiativeService;
  /** Definition names of the agents a task can be assigned to, which then work on it on their own. */
  assignableAgents(): string[];
}

/** A workflow's `sla` step names a persona; a typo (or a profile that left the persona out) fails here, not when a run reaches the step. */
function assertSlaPersonas(workflows: Iterable<WorkflowDefinition>, personas: PersonaRegistry): void {
  for (const workflow of workflows) {
    for (const step of collectSteps(workflow.spec.flow ?? [])) {
      if (step.kind === 'sla' && !personas.has(step.persona)) {
        throw new Error(
          `Workflow "${workflow.id}" has an sla step for persona "${step.persona}", which this profile does not define (it has: ${personas.list().map((p) => p.id).join(', ') || 'none'}). Add personas/${personaFileName(step.persona.toUpperCase())} or remove the step.`
        );
      }
    }
  }
}

/**
 * Builds an application. Order matters and is done here once: the agents need the application's tools, personas and
 * model choice, the workflows are checked against those agents, and the pack against both and the host, so a typo
 * anywhere fails here, at startup. `R` and `P` are the application's own result and plan types.
 */
export function createApplication<I extends InitiativeLike, R extends RunReport, P extends RunPlanSummary>(
  spec: ApplicationSpec<I>
): Application<I, R, P> {
  const packName = spec.pack ?? 'app';
  // Personas are optional: a profile without a `personas/` folder has none, and then names none
  const personas = loadPersonas(spec.assets.PERSONAS_DIR);
  const library = createAgentLibrary(spec.extraTools, personas);
  const agents = library.loadAll(spec.assets.AGENTS_DIR);
  const workflows = loadWorkflows(agents, spec.assets.WORKFLOWS_DIR);
  assertSlaPersonas(workflows.values(), personas);
  const host = createWorkflowHost(spec.host, personas);

  const getWorkflow = (id: string): WorkflowDefinition => {
    const workflow = workflows.get(id);
    if (!workflow) throw new Error(`No workflow "${id}". Available: ${[...workflows.keys()].join(', ')}`);
    return workflow;
  };
  const environment: NodePackEnvironment = { workflow: getWorkflow, agents, hosts: { [packName]: host } };
  const pack = loadNodePack(packName, environment, spec.assets.NODE_PACKS_DIR);

  // A task assigned to one agent runs on a workflow made from the profile's agents, not on the team's pipeline. It is kept
  // out of `workflows`: the profile's own checks and the catalog describe the pipeline the team runs.
  const assigned = createAssignedWorkflow(agents, {
    humanApproval: spec.profile?.governance?.mode === 'autonomous' ? 'none' : spec.profile?.humanApproval,
    approverRole: spec.profile?.governance?.approverRole ?? spec.profile?.approverRole,
    approvalName: spec.profile?.governance?.approvalLabel,
  });
  const assignable = assignableAgents(agents);
  // The agent that proposes follow-up tasks: the engine's own, unless the profile has one of that name
  const planner = agents.get(PLANNER_AGENT_NAME) ?? library.loadSource(PLANNER_AGENT_NAME, PLANNER_AGENT_SOURCE);
  const goalPlanner = agents.get(GOAL_PLANNER_AGENT_NAME) ?? library.loadSource(GOAL_PLANNER_AGENT_NAME, GOAL_PLANNER_AGENT_SOURCE);
  const assignedTo = (initiative: I): string | undefined => {
    const assignee = (initiative as { assignee?: { kind?: string; agentId?: string } }).assignee;
    return assignee?.kind === 'agent' ? assignee.agentId : undefined;
  };

  const initiativeApp: InitiativeApp<I, R> = {
    parse: (raw) => {
      const parsed = spec.initiativeSchema.safeParse(raw);
      if (!parsed.success) return parsed;
      const agentId = assignedTo(parsed.data);
      if (agentId !== undefined && !assignable.includes(agentId)) {
        return {
          success: false,
          error: { issues: [{ path: ['assignee', 'agentId'], message: `"${agentId}" is not an agent that can be assigned a task (have: ${assignable.join(', ') || 'none'})` }] },
        };
      }
      return parsed;
    },
    plan: (initiative) =>
      (assignedTo(initiative) !== undefined && assigned ? resolveRoute(assigned, initiative) : pack.route(spec.workflow, initiative)) as unknown as P,
    execute: async (ctx, initiative) =>
      (assignedTo(initiative) !== undefined && assigned
        ? await runWorkflow(ctx, () => assigned, initiative, host)
        : await pack.run(spec.workflow, ctx, initiative)) as R,
    assignableAgents: () => (assigned ? [...assignable] : []),
    agentRoster: () => (assigned ? assignable.map((name) => ({ name, description: agents.get(name)?.description ?? '' })) : []),
    planner,
    goalPlanner,
    humanApproval: spec.profile?.humanApproval,
  };

  return {
    id: spec.id,
    name: spec.name,
    envPrefix: spec.envPrefix,
    assets: spec.assets,
    host,
    pack,
    library,
    personas,
    agents,
    workflows,
    initiativeApp,
    schemas: createDomainSchemas<any>(spec.domain ?? { designSystemPreset: 'Default' }),
    profile: spec.profile ?? { builtin: false },
    getAgent: (name) => {
      const agent = agents.get(name);
      if (!agent) throw new Error(`No agent definition "${name}". Available: ${[...agents.keys()].join(', ')}`);
      return agent;
    },
    listAgents: () => [...agents.values()],
    getWorkflow,
    listWorkflows: () => [...workflows.values()],
    presets: () => spec.presets?.() ?? [],
    catalog: (extras = {}) =>
      buildCatalog({ agentsDir: spec.assets.AGENTS_DIR, workflows: workflows.values() }, { workflow: pack.definition(spec.workflow).id, personas: personas.list(), ...extras }),
    resolveExecutionPlan: (initiative) => initiativeApp.plan(initiative) as P,
    isReadOnlyQuestion: (title, description) =>
      pack.feature(spec.workflow, 'readOnlyQuestion', { title, description }) === true,
    executeInitiative: (ctx, initiative) => initiativeApp.execute(ctx, initiative),
    runWorkflow: async <T>(alias: string, ctx: NodeContext, input: unknown) => (await pack.run(alias, ctx, input)) as T,
    createInitiativeService: (options = {}) =>
      new InitiativeService({ profile: spec.id, ...options, app: initiativeApp as unknown as InitiativeApp }),
    assignableAgents: () => [...assignable],
  };
}
