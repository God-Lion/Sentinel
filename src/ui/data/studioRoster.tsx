import React from 'react';
import AssignmentRoundedIcon from '@mui/icons-material/AssignmentRounded';
import AccountTreeRoundedIcon from '@mui/icons-material/AccountTreeRounded';
import CodeRoundedIcon from '@mui/icons-material/CodeRounded';
import PaletteRoundedIcon from '@mui/icons-material/PaletteRounded';
import CloudQueueRoundedIcon from '@mui/icons-material/CloudQueueRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import SmartToyRoundedIcon from '@mui/icons-material/SmartToyRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import SecurityRoundedIcon from '@mui/icons-material/SecurityRounded';
import type { Catalog, CatalogAgent, CatalogStage } from '../../core/server/catalog.js';
import { resolveAgent } from './agentDirectory.js';
import { buildLanes, prettyId, prettyName, type StepIndex } from './pipelineMap.js';

export interface StudioAgentProfile {
  /** Runtime name, the same id the server streams in run events. */
  id: string;
  /** `agent` runs a model; `engine` is a stage the pipeline runs in code. */
  kind: 'agent' | 'engine';
  name: string;
  role: string;
  /** The roster group, taken from the pipeline lane the agent works in. */
  tier: string;
  model: string;
  icon: React.ReactNode;
  accentColor: string;
  description: string;
  systemDirective: string;
  assignedTools: string[];
  capabilities: string[];
  persona?: string;
  /** Lane in the pipeline view, when the agent belongs to one. */
  stepId?: string;
}

export const OTHER_TIER = 'Other Agents';
const ENGINE_ACCENT = '#14B8A6';

const ICON_SX = { fontSize: 26 };

/** First keyword found in the agent's name wins; the fallback is a generic robot. */
const ICON_RULES: ReadonlyArray<[RegExp, React.ReactElement]> = [
  [/product|prd|spec/, <AssignmentRoundedIcon sx={ICON_SX} />],
  [/architect/, <AccountTreeRoundedIcon sx={ICON_SX} />],
  [/engineer|develop|coder/, <CodeRoundedIcon sx={ICON_SX} />],
  [/design|ux|ui|art|creative|storyboard|media/, <PaletteRoundedIcon sx={ICON_SX} />],
  [/ops|deploy|infra|sre/, <CloudQueueRoundedIcon sx={ICON_SX} />],
  [/analyst|research|inquiry|writer|content|editor|script/, <SearchRoundedIcon sx={ICON_SX} />],
  [/security|ciso|audit|compliance|governance|legal/, <SecurityRoundedIcon sx={ICON_SX} />],
];

const iconFor = (definition: string): React.ReactElement =>
  ICON_RULES.find(([pattern]) => pattern.test(definition))?.[1] ?? <SmartToyRoundedIcon sx={ICON_SX} />;

/** What an agent can do, judged from the tools its definition lists. */
const CAPABILITY_RULES: ReadonlyArray<[RegExp, string]> = [
  [/^(write|edit)_/, 'Changes files in the sandboxed workspace'],
  [/claude_code/, 'Hands heavy changes to Claude Code'],
  [/test_or_build/, 'Runs build and test commands'],
  [/^mnemory_/, 'Reads and writes shared agent memory (Mnemory)'],
  [/^graphify_/, 'Queries the code knowledge graph (Graphify)'],
  [/zero_trust|policy/, 'Checks actions against the Zero-Trust policy'],
  [/finops|budget/, 'Assesses budget and cost'],
];

/** `product_management` -> "Product Management". */
const stageName = (stage: CatalogStage) => prettyId(stage.id);

function capabilitiesOf(agent: CatalogAgent, stages: CatalogStage[]): string[] {
  const found = CAPABILITY_RULES.filter(([pattern]) => agent.tools.some((t) => pattern.test(t))).map(([, text]) => text);
  const canRead = agent.tools.some((t) => /^(read|list)_/.test(t));
  const canWrite = agent.tools.some((t) => /^(write|edit)_/.test(t));
  if (canRead) found.unshift(canWrite ? 'Reads the connected workspace' : 'Reads the connected workspace (read-only)');
  for (const stage of stages) found.push(`Runs the "${stageName(stage)}" stage`);
  if (agent.persona) found.push(`Follows the ${agent.persona} persona`);
  return found;
}

/** "Read-only DevOps reviewer. Use PROACTIVELY to ..." -> "Read-only DevOps reviewer". */
function roleOf(description: string): string {
  const sentence = description.split(/\.\s/)[0].replace(/\.$/, '').trim();
  return sentence.length > 90 ? `${sentence.slice(0, 87)}...` : sentence;
}

const byLane = (a: StudioAgentProfile, b: StudioAgentProfile) =>
  Number(a.stepId ?? 99) - Number(b.stepId ?? 99) || a.name.localeCompare(b.name);

/**
 * The team as the backend defines it: every agent definition, plus the stages the pipeline runs in code (the quality
 * gate). Ordered the way work flows through the pipeline. Empty until the catalog has loaded.
 */
export function buildRoster(catalog: Catalog | null, stepIndex: StepIndex): StudioAgentProfile[] {
  if (!catalog) return [];
  const stages = catalog.workflows.flatMap((w) => w.stages);
  const groupOf = new Map(buildLanes(catalog).map((lane) => [lane.id, lane.group]));
  const modelOf = (agent: CatalogAgent) => (agent.model === 'inherit' ? (catalog.llm?.model ?? 'default model') : agent.model);

  const agents = catalog.agents.map((agent): StudioAgentProfile => {
    const stepId = stepIndex[agent.id];
    return {
      id: agent.id,
      kind: 'agent',
      name: prettyName(agent.id),
      role: roleOf(agent.description),
      tier: (stepId && groupOf.get(stepId)) || OTHER_TIER,
      model: modelOf(agent),
      icon: iconFor(agent.definition),
      accentColor: resolveAgent(catalog, agent.id).accent,
      description: agent.description,
      systemDirective: agent.instruction,
      assignedTools: agent.tools,
      capabilities: capabilitiesOf(agent, stages.filter((s) => s.agent === agent.id)),
      persona: agent.persona,
      stepId,
    };
  });

  const engines = new Map<string, StudioAgentProfile>();
  for (const stage of stages) {
    if (stage.agent || engines.has(stage.node)) continue;
    const stepId = stepIndex[stage.node];
    engines.set(stage.node, {
      id: stage.node,
      kind: 'engine',
      name: prettyName(stage.node),
      role: stage.action ? `Built-in "${stage.action}" step` : 'Built-in step',
      tier: (stepId && groupOf.get(stepId)) || OTHER_TIER,
      model: 'no model (runs as code)',
      icon: <VerifiedUserRoundedIcon sx={ICON_SX} />,
      accentColor: ENGINE_ACCENT,
      description: `The "${stageName(stage)}" stage runs as code inside the pipeline engine, so it gives the same verdict every time. No model is called.`,
      systemDirective: 'Deterministic step: it has no prompt. Its behaviour is defined in the workflow (pipeline.yaml) and the engine.',
      assignedTools: [],
      capabilities: [`Runs the "${stageName(stage)}" stage`],
      stepId,
    });
  }

  return [...agents, ...engines.values()].sort(byLane);
}

/** The roster entry for a backend node/agent name. */
export const findRosterAgent = (roster: readonly StudioAgentProfile[], id: string): StudioAgentProfile | undefined =>
  roster.find((a) => a.id === id);
