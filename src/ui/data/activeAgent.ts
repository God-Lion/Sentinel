import type { Catalog, CatalogAgent } from '../../core/server/catalog.js';
import type { BoardTask } from '../../core/board/types.js';
import type { AgentRunState, DagNodeState, UiLogEntry } from '../hooks/useAgentPipelineStore.js';
import { primaryWorkflow } from './pipelineMap.js';

export type ActiveAgentSource = 'live-agent' | 'live-node' | 'log-fallback' | 'stage-mapping' | 'assignee' | 'none';

export interface ActiveAgentInfo {
  /** Runtime or catalog agent identifier (e.g. `TriageAgent`). */
  name: string;
  /** All currently active runtime agent names (when parallel agents run in the same step). */
  names: string[];
  /** Catalog model override when distinct from `inherit`. */
  model?: string;
  /** Optional stage/step label alongside the agent. */
  stageName?: string;
  /** Where the active agent was resolved from. */
  source: ActiveAgentSource;
  /** Epoch ms when the active agent or step started. */
  startedAt?: number;
}

const SYSTEM_LOG_COMPONENTS = new Set([
  'Orchestrator',
  'CoreEngine',
  'CodebaseConnector',
  'GovernanceGate',
  'MnemoryEngine',
  'System',
]);

/** Looks up a catalog agent by runtime id (`TriageAgent`) or definition slug (`triage`). */
function findCatalogAgent(catalog: Catalog | null, idOrDef: string): CatalogAgent | undefined {
  if (!catalog) return undefined;
  return catalog.agents.find((a) => a.id === idOrDef || a.definition === idOrDef);
}

/** Resolves the runtime agent names mapped to a given DAG node from the catalog workflow. */
function agentsForDagNode(catalog: Catalog | null, node: DagNodeState | undefined): string[] {
  if (!catalog || !node) return [];
  const wf = primaryWorkflow(catalog);
  if (!wf) return [];
  const idx = Number(node.id) - 1;
  const lane = wf.lanes?.[idx];
  if (lane?.agents?.length) return lane.agents;
  if (node.stageIds?.length) {
    const stageMap = new Map(wf.stages.map((s) => [s.id, s]));
    const mapped = node.stageIds.map((sid) => stageMap.get(sid)?.agent).filter((a): a is string => Boolean(a));
    if (mapped.length) return mapped;
  }
  return [];
}

function modelOf(catalog: Catalog | null, agentName: string): string | undefined {
  const model = findCatalogAgent(catalog, agentName)?.model;
  return model && model !== 'inherit' ? model : undefined;
}

export interface ResolveActiveAgentInput {
  dagNodes: DagNodeState[];
  agentRuns: Record<string, AgentRunState>;
  catalog: Catalog | null;
  logs?: UiLogEntry[];
  task?: Pick<BoardTask, 'status' | 'startedAt' | 'assignee'> | null;
}

/**
 * Resolves the currently active agent for a running task with deterministic fallbacks:
 * 1. Live running `agent` entries from SSE `node` events
 * 2. Live running `node` entries mapped to their catalog agent(s)
 * 3. Latest non-system run log component since `task.startedAt`
 * 4. Catalog workflow stage-to-agent mapping for the current DAG node
 * 5. Explicit single-agent task assignee
 */
export function resolveActiveAgent({
  dagNodes,
  agentRuns,
  catalog,
  logs = [],
  task,
}: ResolveActiveAgentInput): ActiveAgentInfo | null {
  if (task && task.status !== 'running') return null;

  const current = dagNodes.find((n) => n.status === 'running') ?? dagNodes.find((n) => n.status === 'idle');
  const runs = Object.values(agentRuns);

  // 1. Live running agent(s)
  const runningAgents = runs
    .filter((r) => r.kind === 'agent' && r.status === 'running')
    .sort((a, b) => b.startedAt - a.startedAt);
  if (runningAgents.length > 0) {
    const primary = runningAgents[0];
    const names = runningAgents.map((r) => r.name);
    return {
      name: primary.name,
      names,
      model: modelOf(catalog, primary.name),
      stageName: current?.name,
      source: 'live-agent',
      startedAt: primary.startedAt,
    };
  }

  // 2. Live running workflow node -> map to its bound catalog agent(s) if available
  const runningNodes = runs
    .filter((r) => r.kind === 'node' && r.status === 'running')
    .sort((a, b) => b.startedAt - a.startedAt);
  if (runningNodes.length > 0) {
    const primary = runningNodes[0];
    const nodeDag = primary.dagId ? dagNodes.find((n) => n.id === primary.dagId) : current;
    const mapped = agentsForDagNode(catalog, nodeDag);
    const names = mapped.length > 0 ? mapped : [primary.name];
    return {
      name: names[0],
      names,
      model: modelOf(catalog, names[0]),
      stageName: nodeDag?.name,
      source: 'live-node',
      startedAt: primary.startedAt,
    };
  }

  // 3. Fallback to latest run log entry (when an SSE agent_started event hasn't arrived yet)
  const taskStartedMs = task?.startedAt ? new Date(task.startedAt).getTime() : 0;
  const recentLog = logs.find((l) => l.at >= taskStartedMs && l.component && !SYSTEM_LOG_COMPONENTS.has(l.component));
  if (recentLog) {
    const matched = findCatalogAgent(catalog, recentLog.component);
    const name = matched?.id ?? recentLog.component;
    return {
      name,
      names: [name],
      model: modelOf(catalog, name),
      stageName: current?.name,
      source: 'log-fallback',
      startedAt: recentLog.at,
    };
  }

  // 4. Fallback to catalog stage -> agent mapping for the current (running or first idle) DAG node
  const stageAgents = agentsForDagNode(catalog, current);
  if (stageAgents.length > 0) {
    return {
      name: stageAgents[0],
      names: stageAgents,
      model: modelOf(catalog, stageAgents[0]),
      stageName: current?.name,
      source: 'stage-mapping',
      startedAt: current?.startedAt ?? (taskStartedMs || undefined),
    };
  }

  // 5. Fallback to explicit single-agent assignee
  if (task?.assignee?.kind === 'agent') {
    const matched = findCatalogAgent(catalog, task.assignee.agentId);
    const name = matched?.id ?? task.assignee.agentId;
    return {
      name,
      names: [name],
      model: modelOf(catalog, name),
      stageName: current?.name,
      source: 'assignee',
      startedAt: taskStartedMs || undefined,
    };
  }

  return null;
}
