import type { Catalog, CatalogLane, CatalogWorkflow } from '../../core/server/catalog.js';

/**
 * The pipeline view shows the steps of the workflow that runs an initiative, in the order its `pipeline.yaml` reaches
 * them (the catalog's `lanes`). Nothing about which steps exist is kept here: a stage added to or removed from the
 * workflow, or a profile with a different flow, changes the view with no edit. What this file adds is wording: how a
 * step is named, which group it belongs to in the roster, and what it is for.
 */

/** A step of the pipeline view. `id` is its position in the flow (1, 2, 3...), which is also the order steps are told apart in. */
export interface PipelineLane {
  id: string;
  kind: CatalogLane['kind'];
  name: string;
  /** The group it is listed under (the roster's tiers, and the label on its row). */
  group: string;
  description: string;
  /** Ids of the workflow stages the step runs; empty for an approval. The routing plan says per stage whether it runs. */
  stageIds: string[];
  /** Names that stand for the step in run events: stage nodes, agents, the approval gate. */
  members: string[];
}

/** Group of the stages the bundled profiles use. A stage not listed here is grouped under its own name. */
const GROUP_OF_STAGE: Readonly<Record<string, string>> = {
  triage: 'Executive Office',
  strategy: 'Executive Office',
  executive_decomposition: 'Executive Office',
  technical_planning: 'Executive Office',
  security_audit: 'Executive Office',
  budget_audit: 'Executive Office',
  product_management: 'Product & Architecture',
  lead_architect: 'Product & Architecture',
  workspace_inquiry: 'Product & Architecture',
  ux_ui_design: 'Engineering & Design',
  software_engineer: 'Engineering & Design',
  devops_review: 'Verification & Delivery',
  code_review: 'Verification & Delivery',
  quality_gate: 'Verification & Delivery',
};
const APPROVAL_GROUP = 'Executive Office';

function resolveStageGroup(stageId: string | undefined): string | undefined {
  if (!stageId) return undefined;
  return GROUP_OF_STAGE[stageId] ?? (/(strategy|executive|triage|planning|audit|budget)/i.test(stageId) ? 'Executive Office' : undefined);
}

/** The workflow that runs an initiative: the one the catalog names, else the first. */
export function primaryWorkflow(catalog: Catalog | null): CatalogWorkflow | undefined {
  if (!catalog) return undefined;
  return catalog.workflows.find((w) => w.id === catalog.workflow) ?? catalog.workflows[0];
}

/** Steps of a workflow without `lanes` (a catalog from an older server): one per stage in definition order. */
const lanesFromStages = (wf: CatalogWorkflow): CatalogLane[] =>
  wf.stages.map((s) => ({ kind: 'stage', stages: [s.id], nodes: [s.node], agents: s.agent ? [s.agent] : [] }));

/** The steps of the pipeline view for a catalog, in flow order. Empty until a catalog has loaded. */
export function buildLanes(catalog: Catalog | null): PipelineLane[] {
  const wf = primaryWorkflow(catalog);
  if (!catalog || !wf) return [];
  const stageOf = new Map(wf.stages.map((s) => [s.id, s]));
  const agentOf = new Map(catalog.agents.map((a) => [a.id, a]));

  return (wf.lanes ?? lanesFromStages(wf)).map((lane, i): PipelineLane => {
    const id = String(i + 1);
    if (lane.kind === 'approval') {
      const who = lane.approval?.name ?? 'Human';
      return {
        id,
        kind: 'approval',
        name: `${who} approval`,
        group: APPROVAL_GROUP,
        description: `A human gate: nothing continues until the ${who} approves or rejects the ${lane.approval?.label ?? 'request'}. A rejected run stops here and keeps none of its changes.`,
        stageIds: [],
        members: lane.nodes,
      };
    }
    const stages = lane.stages.map((sid) => stageOf.get(sid)).filter((s): s is NonNullable<typeof s> => !!s);
    const name = stages.map((s) => prettyName(s.agent ?? s.node)).join(' · ') || 'Step';
    const first = stages[0];
    const agent = first?.agent ? agentOf.get(first.agent) : undefined;
    return {
      id,
      kind: 'stage',
      name,
      group: (first && resolveStageGroup(first.id)) || name,
      description: agent
        ? stages.length > 1
          ? `Run side by side: ${stages.map((s) => prettyName(s.agent ?? s.node)).join(', ')}. ${agent.description}`
          : agent.description
        : `The "${first?.label ?? name}" step runs as code inside the pipeline engine, so it gives the same verdict every time. No model is called.`,
      stageIds: lane.stages,
      members: [...lane.nodes, ...lane.agents],
    };
  });
}

/** Backend node/agent name -> the pipeline lane it belongs to. */
export type StepIndex = Readonly<Record<string, string>>;

export const EMPTY_STEP_INDEX: StepIndex = {};

/** Indexes every agent, stage node and approval gate of the pipeline view's steps by its runtime name. */
export function buildStepIndex(catalog: Catalog | null): StepIndex {
  const index: Record<string, string> = {};
  for (const lane of buildLanes(catalog)) for (const member of lane.members) index[member] = lane.id;
  return index;
}

/** Backend names that belong to a pipeline lane, agents before workflow nodes. */
export function membersOfStep(index: StepIndex, stepId: string): string[] {
  return Object.entries(index)
    .filter(([, id]) => id === stepId)
    .map(([name]) => name)
    .sort((a, b) => Number(a.endsWith('Node')) - Number(b.endsWith('Node')));
}

/** Human-readable name for a backend node/agent identifier. */
export function prettyName(name: string): string {
  return name
    .replace(/Agent$|Node$/, '')
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\bCo Ceo\b/g, 'Co-CEO')
    .replace(/\bDev Ops\b/g, 'DevOps')
    .replace(/\b(Ceo|Cto|Cfo|Ciso|Ux|Ui)\b/g, (w) => w.toUpperCase());
}

/** Same, for a kebab or snake case id such as an agent definition name (`dev-ops`, `corporate-matrix-studio`). */
export function prettyId(id: string): string {
  return prettyName(
    id
      .split(/[-_\s]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('')
  );
}

/** Group a roster entry is listed under: that of the pipeline step it belongs to. */
export function groupOfStep(catalog: Catalog | null, stepId: string | undefined): string | undefined {
  return stepId ? buildLanes(catalog).find((l) => l.id === stepId)?.group : undefined;
}
