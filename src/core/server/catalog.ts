/**
 * What the pipeline is made of, read from the definitions the engine actually runs (agent `*.md` files and
 * workflow `pipeline.yaml` files), so the UI lists the same agents and stages instead of keeping its own copy.
 * Type-only imports of this file are safe in the browser bundle; `buildCatalog` itself is server-side.
 */
import { discoverAgentNames, readAgentDefinition, toAgentName } from '../pipelines/agents.js';
import { collectSteps } from '../pipelines/engine.js';
import type { WorkflowDefinition } from '../pipelines/workflows.js';
import type { EnterprisePersona } from '../personas/types.js';
import { describeVerificationPolicy, getWorkspaceRoot } from '../runtime/tools.js';

/** Long instructions are cut here; the UI shows a directive preview, not the whole prompt. */
const INSTRUCTION_CHARS = 1500;

export interface CatalogAgent {
  /** Runtime name: what events, logs and telemetry call the agent (`DevOpsAgent`). */
  id: string;
  /** Definition name, the `*.md` file name: what artifacts and memories are attributed to (`dev-ops`). */
  definition: string;
  description: string;
  tools: string[];
  /** `inherit` means the configured provider model. */
  model: string;
  persona?: string;
  instruction: string;
}

export interface CatalogStage {
  id: string;
  label: string;
  /** Name of the node the engine runs for the stage (`ProductManagementNode`), as it appears in run events. */
  node: string;
  /** Runtime name of the bound agent. Absent for stages that are pure code (the quality gate). */
  agent?: string;
  action?: string;
}

/** A human decision point in a flow. */
export interface CatalogApproval {
  node: string;
  name: string;
  label: string;
}

/**
 * One step of the flow as a person would list it: a stage, several stages that run side by side, or a human approval.
 * Each appears once, where the flow first reaches it (a stage the retry loop runs again is still one step).
 */
export interface CatalogLane {
  kind: 'stage' | 'approval';
  /** Ids of the stages in this step (several when they run in parallel). Empty for an approval. */
  stages: string[];
  /** The node names the step runs as, which is what run events carry: stage nodes, or the approval gate node. */
  nodes: string[];
  /** Runtime names of the agents the step uses. */
  agents: string[];
  /** For an approval, what the human is called (e.g. `Reviewer` or `Approver`) and what they are asked to decide on (e.g. `approval brief`). */
  approval?: { name: string; label: string };
}

export interface CatalogWorkflow {
  id: string;
  description?: string;
  /** In definition order. This is not the order the stages run in; `lanes` is. */
  stages: CatalogStage[];
  approvals: CatalogApproval[];
  /** The flow's steps in the order it reaches them. Absent from a catalog saved before it existed. */
  lanes?: CatalogLane[];
}

/** A ready-made task the Studio offers to file, supplied by the application. */
export interface CatalogPreset {
  title: string;
  description: string;
  requestedBy?: string;
  targetDirectory?: string;
  isHighImpact: boolean;
  allocatedBudgetUsd?: number;
}

/** What may be run to verify a change: `<packageManager> <subcommand> [args]`, every word matching `argumentPattern` (not called `token...`: the server redacts keys with that name as secrets). */
export interface CatalogVerification {
  packageManagers: string[];
  subcommands: string[];
  argumentPattern: string;
}

export interface Catalog {
  agents: CatalogAgent[];
  /** The profile's personas (`personas/*.yaml`) with their SLA targets. Empty for a profile that has none. */
  personas: EnterprisePersona[];
  workflows: CatalogWorkflow[];
  /** Id of the workflow that runs an initiative: the one the pipeline view shows. Absent means the first. */
  workflow?: string;
  presets: CatalogPreset[];
  verification: CatalogVerification;
  /** The folder runs use when the UI has not connected another one. */
  workspaceRoot: string;
  /** Folders a run may target. Empty means any folder on the machine. */
  allowedRoots: string[];
  /** The model `inherit` resolves to. Filled in by the server, which owns the provider configuration. */
  llm?: { provider: string; model: string };
}

/** Where one application's agents and workflows come from. */
export interface CatalogSource {
  /** The folder of its agent `*.md` definitions. */
  agentsDir: string;
  /** Its loaded workflows. */
  workflows: Iterable<WorkflowDefinition>;
}

export interface CatalogExtras {
  personas?: EnterprisePersona[];
  presets?: CatalogPreset[];
  allowedRoots?: string[];
  /** Id of the workflow that runs an initiative. */
  workflow?: string;
}

/** The steps of a flow in the order it reaches them, each once. Pure: it reads the parsed workflow and nothing else. */
export function lanesOf(wf: WorkflowDefinition): CatalogLane[] {
  const lanes: CatalogLane[] = [];
  const seen = new Set<string>();
  const stageLane = (ids: string[]): void => {
    const fresh = ids.filter((id) => !seen.has(id) && wf.stages.has(id));
    if (fresh.length === 0) return;
    fresh.forEach((id) => seen.add(id));
    const stages = fresh.map((id) => wf.stages.get(id)!);
    lanes.push({
      kind: 'stage',
      stages: fresh,
      nodes: stages.map((s) => s.node),
      agents: stages.flatMap((s) => (s.agent ? [toAgentName(s.agent)] : [])),
    });
  };
  for (const step of collectSteps(wf.spec.flow ?? [])) {
    if (step.kind === 'stage' || step.kind === 'verify') stageLane([step.stage]);
    else if (step.kind === 'parallel') stageLane(step.stages);
    else if (step.kind === 'approval' && step.approval.node) {
      lanes.push({ kind: 'approval', stages: [], nodes: [step.approval.node], agents: [], approval: { name: step.approval.name, label: step.approval.label } });
    }
  }
  return lanes;
}

/** Reads one application's agents and workflows. Throws if a definition is broken, like the engine would. */
export function buildCatalog(source: CatalogSource, extras: CatalogExtras = {}): Catalog {
  const agents = discoverAgentNames(source.agentsDir).map((name): CatalogAgent => {
    const def = readAgentDefinition(name, source.agentsDir);
    return {
      id: toAgentName(name),
      definition: name,
      description: def.description,
      tools: def.tools,
      model: def.model,
      persona: def.persona,
      instruction: def.instruction.length > INSTRUCTION_CHARS ? `${def.instruction.slice(0, INSTRUCTION_CHARS)}...` : def.instruction,
    };
  });

  const workflows = [...source.workflows].map((wf): CatalogWorkflow => {
    const approvals: CatalogApproval[] = [];
    for (const step of collectSteps(wf.spec.flow ?? [])) {
      if (step.kind === 'approval' && step.approval.node) {
        approvals.push({ node: step.approval.node, name: step.approval.name, label: step.approval.label });
      }
    }
    return {
      id: wf.id,
      description: wf.description,
      stages: [...wf.stages.values()].map((stage) => ({
        id: stage.id,
        label: stage.label,
        node: stage.node,
        agent: stage.agent ? toAgentName(stage.agent) : undefined,
        action: stage.action,
      })),
      approvals,
      lanes: lanesOf(wf),
    };
  });

  return {
    agents,
    personas: extras.personas ?? [],
    workflows,
    workflow: extras.workflow,
    presets: extras.presets ?? [],
    verification: describeVerificationPolicy(),
    workspaceRoot: getWorkspaceRoot(),
    allowedRoots: extras.allowedRoots ?? [],
  };
}
