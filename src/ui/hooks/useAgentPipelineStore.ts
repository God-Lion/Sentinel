import { create } from 'zustand';
import type {
  Initiative,
  Initiative as EnterpriseInitiative,
  ExecutiveBrief,
  ProductRequirementsDocument,
  LeadArchitectureSpec,
  QualityGateResult,
  ReviewerDecision,
} from '../../core/app/schemas.js';

import type { PersonaComplianceReport } from '../../profiles/shared/personas/types.js';
import type {
  MnemoryEntry,
  MnemoryHealthCheckResult,
  MemoryCategory,
  MnemoryArtifact,
} from '../../profiles/shared/mnemory_types.js';
import { knowledgeApi, type MemoryResetResult } from '../services/knowledgeApi.js';
import { errorMessage } from '../services/apiClient.js';
import type {
  GraphStats,
  GraphQueryResult,
  GraphNode,
  GraphDependencyResult,
  GraphPathResult,
} from '../../core/tools/graphify/types.js';
import type { Catalog } from '../../core/server/catalog.js';
import { EMPTY_STEP_INDEX, buildLanes, buildStepIndex, type StepIndex } from '../data/pipelineMap.js';
import { redactCwe532Secrets } from '../../profiles/shared/log_sanitizer.js';

/** Console entries kept in memory; older ones are dropped. */
export const MAX_LOG_ENTRIES = 100;

export type PipelineExecutionState =
  | 'idle'
  | 'running'
  | 'paused_approval'
  | 'completed'
  | 'error';

export interface DagNodeState {
  id: string;
  name: string;
  /** The group the step belongs to (shown on its row). */
  stage: string;
  /** A human approval gate rather than a stage the team works on. */
  kind?: 'stage' | 'approval';
  /** What the step is for, shown in the inspector. */
  description?: string;
  /** The workflow stages the step runs, which the routing plan switches on and off. */
  stageIds?: string[];
  status: 'idle' | 'running' | 'completed' | 'failed' | 'paused' | 'skipped';
  durationMs?: number;
  outputSummary?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface AgentToolCall {
  id: string;
  at: number;
  tool: string;
  args: string;
}

/** Live record of one backend node/agent during the current run. */
export interface AgentRunState {
  name: string;
  kind: 'node' | 'agent';
  dagId?: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  finishedAt?: number;
  /** How many times it started this run (the quality gate can loop). */
  attempts: number;
  cached?: boolean;
  summary?: string;
  output?: string;
  toolCalls: AgentToolCall[];
  /** Recorded before the catalog said which step is which (a page reloaded mid-run); `setCatalog` places it. */
  unplaced?: boolean;
}

export interface NodeStreamEvent {
  name: string;
  kind: 'node' | 'agent';
  status: 'started' | 'completed' | 'failed';
  cached?: boolean;
  summary?: string;
  output?: string;
  /** When it happened on the server (epoch ms). Absent for an event that is happening now. */
  at?: number;
}

export type CatalogStatus = 'idle' | 'loading' | 'ready' | 'error';

/** What the inspector drawer is showing: a pipeline step or a single agent. */
export interface InspectorTarget {
  kind: 'step' | 'agent';
  id: string;
}

export interface UiLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'security';
  message: string;
  component: string;
  /** Epoch ms, so a run's own entries can be told apart from older ones. */
  at: number;
}

export interface AgentPipelineStore {
  // Connected Codebase & Target Project State
  connectedProjectFolder: string;
  connectedProjectName: string;
  connectedProjectFiles: string[];
  /** Top-level folders of the connected project, for choosing a target directory. */
  connectedProjectDirs: string[];
  isConnectedProjectValid: boolean;
  setConnectedProjectFolder: (path: string) => void;
  setConnectedProjectInfo: (info: { folder: string; name: string; files: string[]; dirs?: string[]; isValid: boolean }) => void;

  // Option A: Mission Control State
  executionState: PipelineExecutionState;
  activeInitiative: Initiative | null;
  brief: ExecutiveBrief | null;
  prd: ProductRequirementsDocument | null;
  architectureSpec: LeadArchitectureSpec | null;
  qualityGate: QualityGateResult | null;
  approvalDecision: ReviewerDecision | null;
  dagNodes: DagNodeState[];
  setExecutionState: (state: PipelineExecutionState) => void;
  setActiveInitiative: (initiative: Initiative) => void;
  setApprovalDecision: (decision: ReviewerDecision) => void;
  updateDagNode: (id: string, update: Partial<DagNodeState>) => void;
  resetDagNodes: () => void;
  /** Live per-agent activity for the current run, keyed by backend node/agent name. */
  agentRuns: Record<string, AgentRunState>;
  /**
   * Applies one event of the run. `replay` marks history being replayed to a page that attached late: it says what
   * happened, but a step it never mentions is not concluded to have been skipped (only a live start does that).
   */
  recordNodeEvent: (event: NodeStreamEvent, opts?: { replay?: boolean }) => void;
  recordToolCall: (agent: string, tool: string, args: string, at?: number) => void;
  /** Marks whatever is still running as failed, after the run died. */
  failRunningNodes: (reason: string) => void;
  inspector: InspectorTarget | null;
  openInspector: (target: InspectorTarget | null) => void;

  /** The agents, stages and gates the backend runs. Null until it has been loaded (see AgentPipelineBridge.loadCatalog). */
  catalog: Catalog | null;
  /** Backend node/agent name -> pipeline lane, derived from the catalog. */
  stepIndex: StepIndex;
  catalogStatus: CatalogStatus;
  catalogError: string | null;
  setCatalog: (catalog: Catalog) => void;
  setCatalogStatus: (status: CatalogStatus, error?: string) => void;

  // Option C: persona SLA compliance state
  personaComplianceReports: Record<string, PersonaComplianceReport>;
  observedMetrics: Record<string, number>;
  updateObservedMetric: (key: string, value: number) => void;
  setPersonaComplianceReports: (reports: Record<string, PersonaComplianceReport>) => void;
  // Option D: Mnemory Persistent Agent Memory Hub State
  mnemoryConnected: boolean;
  mnemoryEndpoint: string;
  /** Round trip of the last Mnemory health probe; null until the backend has answered. */
  mnemoryLatencyMs: number | null;
  isLoadingMnemories: boolean;
  /** Why the memory list could not be loaded or changed; null when the last call worked. */
  mnemoryError: string | null;
  mnemories: MnemoryEntry[];
  mnemorySearchQuery: string;
  mnemorySearchResults: MnemoryEntry[];
  mnemorySelectedAgent: string;
  isMnemorySearching: boolean;
  setMnemorySearchQuery: (query: string) => void;
  setMnemorySelectedAgent: (agentId: string) => void;
  refreshMnemories: () => Promise<void>;
  searchMnemories: (query: string) => Promise<void>;
  /** Resolves true when the fact was stored. */
  storeMnemory: (content: string, category: MemoryCategory, agentId: string) => Promise<boolean>;
  /** Null when the backend could not run the check (see `mnemoryError`). */
  runMnemoryHealthCheck: () => Promise<MnemoryHealthCheckResult | null>;
  /** Forgets one memory. Resolves true when it is gone. */
  deleteMnemory: (id: string) => Promise<boolean>;
  /** Hard reset: wipes every memory, artifact and lesson. Null when the backend refused (see `mnemoryError`). */
  hardResetMemory: () => Promise<MemoryResetResult | null>;

  // Tier-2 Mnemory Artifacts (PRDs, Specs, Architecture Blueprints, Design Tokens)
  artifacts: MnemoryArtifact[];
  selectedArtifact: MnemoryArtifact | null;
  isLoadingArtifacts: boolean;
  /** Why the artifact list could not be loaded or changed; null when the last call worked. */
  artifactsError: string | null;
  artifactFilterAgent: string;
  artifactSearchQuery: string;
  refreshArtifacts: () => Promise<void>;
  saveArtifact: (artifact: { artifactId?: string; title: string; content: string; tags?: string[]; agentId: string; changeSummary?: string }) => Promise<MnemoryArtifact>;
  selectArtifact: (artifact: MnemoryArtifact | null) => void;
  setArtifactFilterAgent: (agentId: string) => void;
  setArtifactSearchQuery: (query: string) => void;
  deleteArtifact: (artifactId: string) => Promise<void>;

  // Option E: Graphify AST Knowledge Graph & Architecture Hub State
  graphStats: GraphStats | null;
  graphQueryResult: GraphQueryResult | null;
  graphSelectedNode: GraphNode | null;
  isGraphQuerying: boolean;
  graphQueryText: string;
  setGraphQueryText: (text: string) => void;
  setGraphSelectedNode: (node: GraphNode | null) => void;
  queryGraphify: (query: string) => Promise<void>;
  loadGraphStats: () => Promise<void>;
  findGraphDependencies: (symbol: string) => Promise<GraphDependencyResult>;
  findGraphPath: (startSymbol: string, endSymbol: string) => Promise<GraphPathResult>;

  // Real-Time Sanitized Logs (CWE-532 mitigation)
  logs: UiLogEntry[];
  /** `at` is when it happened (epoch ms), for entries replayed from the server; it defaults to now. */
  addLog: (level: UiLogEntry['level'], message: string, component: string, at?: number) => void;
  clearLogs: () => void;
}

/** The steps of the pipeline view, all not started: one per step of the workflow the catalog describes. */
export function dagFromCatalog(catalog: Catalog | null): DagNodeState[] {
  return buildLanes(catalog).map((lane) => ({
    id: lane.id,
    name: lane.name,
    stage: lane.group,
    kind: lane.kind,
    description: lane.description,
    stageIds: lane.stageIds,
    status: 'idle',
  }));
}

/** Whether two sets of steps are the same pipeline, so a catalog that reloads does not wipe a run's progress. */
const samePipeline = (a: DagNodeState[], b: DagNodeState[]): boolean =>
  a.length === b.length && a.every((n, i) => n.id === b[i].id && n.name === b[i].name && n.kind === b[i].kind);

/**
 * Rebuilds the steps' state from what the agents did. Used for a run recorded before the catalog said which step is
 * which: each step takes the state its agents are in. A step none of them belong to is left as it is.
 */
function projectRuns(nodes: DagNodeState[], runs: AgentRunState[]): DagNodeState[] {
  return nodes.map((node) => {
    const mine = runs.filter((r) => r.dagId === node.id);
    if (!mine.length) return node;
    const failed = mine.find((r) => r.status === 'failed');
    const running = mine.some((r) => r.status === 'running');
    const startedAt = Math.min(...mine.map((r) => r.startedAt));
    const finishedAt = running ? undefined : Math.max(...mine.map((r) => r.finishedAt ?? r.startedAt));
    const summary = failed?.summary ?? [...mine].reverse().find((r) => r.kind === 'agent' && r.summary)?.summary;
    return {
      ...node,
      status: failed ? 'failed' : running ? 'running' : 'completed',
      startedAt,
      finishedAt,
      durationMs: finishedAt === undefined ? undefined : finishedAt - startedAt,
      ...(summary && { outputSummary: summary }),
    };
  });
}

/** Applies an update and records when the step started and how long it took (`at` is when it happened, default now). */
function stampNode(node: DagNodeState, update: Partial<DagNodeState>, at = Date.now()): DagNodeState {
  const next = { ...node, ...update };
  if (next.status === 'running' && !next.startedAt) next.startedAt = at;
  if ((next.status === 'completed' || next.status === 'failed' || next.status === 'skipped') && !next.finishedAt) {
    next.finishedAt = at;
    next.durationMs = next.startedAt ? at - next.startedAt : 0;
  }
  return next;
}

export const useAgentPipelineStore = create<AgentPipelineStore>((set, get) => ({
  // Connected Codebase & Target Project. Nothing is connected until the user picks a folder: an empty folder means
  // "the server's default workspace" (its name is filled in when the catalog loads).
  connectedProjectFolder: '',
  connectedProjectName: '',
  connectedProjectFiles: [],
  connectedProjectDirs: [],
  isConnectedProjectValid: true,
  setConnectedProjectFolder: (path) =>
    set({
      connectedProjectFolder: path,
      connectedProjectName: path.replace(/[\\/]$/, '').split(/[\\/]/).pop() || 'connected-codebase',
    }),
  setConnectedProjectInfo: (info) =>
    set({
      connectedProjectFolder: info.folder,
      connectedProjectName: info.name,
      connectedProjectFiles: info.files,
      connectedProjectDirs: info.dirs ?? [],
      isConnectedProjectValid: info.isValid,
    }),

  // Option A
  executionState: 'idle',
  activeInitiative: null,
  brief: null,
  prd: null,
  architectureSpec: null,
  qualityGate: null,
  approvalDecision: null,
  // Empty until the catalog says which steps the workflow has: the pipeline is whatever its pipeline.yaml describes
  dagNodes: [],
  setExecutionState: (state) => set({ executionState: state }),
  setActiveInitiative: (initiative) => set({ activeInitiative: initiative }),
  setApprovalDecision: (decision) => set({ approvalDecision: decision }),
  updateDagNode: (id, update) =>
    set((state) => ({
      dagNodes: state.dagNodes.map((n) => (n.id === id ? stampNode(n, update) : n)),
    })),
  resetDagNodes: () => set((state) => ({ dagNodes: dagFromCatalog(state.catalog), agentRuns: {} })),
  agentRuns: {},
  inspector: null,
  openInspector: (inspector) => set({ inspector }),
  catalog: null,
  stepIndex: EMPTY_STEP_INDEX,
  catalogStatus: 'idle',
  catalogError: null,
  setCatalog: (catalog) =>
    set((state) => {
      const fresh = dagFromCatalog(catalog);
      const stepIndex = buildStepIndex(catalog);
      // Another profile, or an edited pipeline, has other steps; the same pipeline keeps the progress it has
      let dagNodes = samePipeline(state.dagNodes, fresh) ? state.dagNodes : fresh;
      // Runs recorded before there was a catalog (a page reloaded mid-run) could not say which step they belong to: place
      // them now, and show the steps the way the agents left them
      let agentRuns = state.agentRuns;
      const unplaced = Object.values(state.agentRuns).filter((r) => r.unplaced);
      if (unplaced.length) {
        agentRuns = { ...state.agentRuns };
        for (const { unplaced: _, ...run } of unplaced) agentRuns[run.name] = { ...run, dagId: stepIndex[run.name] };
        dagNodes = projectRuns(dagNodes, unplaced.map((r) => agentRuns[r.name]));
      }
      return {
      catalog,
      stepIndex,
      dagNodes,
      agentRuns,
      catalogStatus: 'ready',
      catalogError: null,
      // Nothing connected yet: name the server's default workspace so the header has something true to show
      connectedProjectName: state.connectedProjectFolder ? state.connectedProjectName : (catalog.workspaceRoot.split(/[/\\]/).filter(Boolean).pop() ?? ''),
      };
    }),
  setCatalogStatus: (catalogStatus, error) => set({ catalogStatus, catalogError: error ?? null }),
  recordNodeEvent: (event, opts) =>
    set((state) => {
      const at = event.at ?? Date.now();
      const replay = opts?.replay ?? false;
      const dagId = state.stepIndex[event.name];
      // With no catalog yet nothing says which step this belongs to; it is placed when the catalog arrives (see setCatalog)
      const unplaced = !state.catalog;
      const prev = state.agentRuns[event.name];
      let run: AgentRunState;
      if (event.status === 'started') {
        run = {
          name: event.name,
          kind: event.kind,
          dagId,
          status: 'running',
          startedAt: at,
          attempts: (prev?.attempts ?? 0) + 1,
          toolCalls: [],
          ...(unplaced && { unplaced }),
        };
      } else {
        run = {
          ...(prev ?? { name: event.name, kind: event.kind, dagId, startedAt: at, attempts: 1, toolCalls: [], ...(unplaced && { unplaced }) }),
          status: event.status === 'failed' ? 'failed' : 'completed',
          finishedAt: at,
          cached: event.cached,
          summary: event.summary,
          output: event.output ?? prev?.output,
        };
      }
      const agentRuns = { ...state.agentRuns, [event.name]: run };
      if (!dagId) return { agentRuns };

      const stillActive = (id: string) => Object.values(agentRuns).some((r) => r.dagId === id && r.status === 'running');
      const dagNodes = state.dagNodes.map((n) => {
        if (n.id === dagId) {
          if (event.status === 'started') return stampNode(n, { status: 'running' }, at);
          if (event.status === 'failed') return stampNode(n, { status: 'failed', outputSummary: event.summary }, at);
          // Reused (cached) output arrives as a completion with no start, e.g. after an approval
          if (event.cached && n.status === 'idle') return stampNode(n, { status: 'completed', outputSummary: event.summary }, at);
          return event.summary && event.kind === 'agent' ? { ...n, outputSummary: event.summary } : n;
        }
        if (event.status === 'started' && Number(n.id) < Number(dagId)) {
          // A later step starting means earlier ones that are no longer working are done.
          if (n.status === 'running' && !stillActive(n.id)) return stampNode(n, { status: 'completed' }, at);
          // ...and one that never ran was not needed (the approval gate, for tasks without one). Only a live start says so:
          // a replay may begin part way through the run, and the run's report settles what was bypassed.
          if (n.status === 'idle' && !replay) {
            return stampNode(n, { status: 'completed', outputSummary: n.kind === 'approval' ? 'Skipped: no approval needed' : 'Skipped' }, at);
          }
        }
        return n;
      });
      return { agentRuns, dagNodes };
    }),
  recordToolCall: (agent, tool, args, at) =>
    set((state) => {
      const prev = state.agentRuns[agent];
      if (!prev) return {};
      const call: AgentToolCall = { id: Math.random().toString(36).substring(7), at: at ?? Date.now(), tool, args };
      return { agentRuns: { ...state.agentRuns, [agent]: { ...prev, toolCalls: [...prev.toolCalls, call] } } };
    }),
  failRunningNodes: (reason) =>
    set((state) => {
      const at = Date.now();
      const agentRuns = Object.fromEntries(
        Object.entries(state.agentRuns).map(([k, r]) => [
          k,
          r.status === 'running' ? { ...r, status: 'failed' as const, finishedAt: at, summary: reason } : r,
        ])
      );
      const dagNodes = state.dagNodes.map((n) =>
        n.status === 'running' ? stampNode(n, { status: 'failed', outputSummary: reason }) : n
      );
      return { agentRuns, dagNodes };
    }),

  // Option C
  personaComplianceReports: {},
  observedMetrics: {
    system_uptime: 99.98,
    connector_sync_latency_sec: 18,
    patch_compliance_pct: 100,
    certification_completion_rate: 96.5,
    unresolved_critical_sod_count: 0,
    identity_risk_index: 12,
    incident_response_sla_min: 14,
    sampling_accuracy_pct: 100,
    unapproved_privileged_access_events: 0,
    leaver_termination_latency_min: 8.2,
    secret_rotation_compliance_pct: 95.8,
    hardcoded_credential_violations: 0,
    billing_variance_pct: 2.1,
    passkey_adoption_rate_pct: 72.4,
    login_velocity_drop_pct: 4.2,
    passkey_enrollment_status_pct: 100,
    access_request_fulfillment_hours: 2.4,
  },
  updateObservedMetric: (key, value) =>
    set((state) => ({
      observedMetrics: { ...state.observedMetrics, [key]: value },
    })),
  setPersonaComplianceReports: (reports: Record<string, PersonaComplianceReport>) =>
    set({ personaComplianceReports: reports }),

  // Option D: Mnemory Persistent Memory Hub. Everything comes from the backend, which owns the store the agents use.
  mnemoryConnected: false,
  mnemoryEndpoint: '',
  mnemoryLatencyMs: null,
  isLoadingMnemories: false,
  mnemoryError: null,
  mnemories: [],
  mnemorySearchQuery: '',
  mnemorySearchResults: [],
  mnemorySelectedAgent: 'all',
  isMnemorySearching: false,
  setMnemorySearchQuery: (query: string) => set({ mnemorySearchQuery: query }),
  setMnemorySelectedAgent: (agentId: string) => set({ mnemorySelectedAgent: agentId }),
  refreshMnemories: async () => {
    set({ isLoadingMnemories: true });
    try {
      const { connection, memories } = await knowledgeApi.memoryStatus();
      set({
        mnemoryConnected: connection.isConnected,
        mnemoryEndpoint: connection.endpoint,
        mnemoryLatencyMs: connection.latencyMs,
        mnemories: memories,
        mnemoryError: null,
        isLoadingMnemories: false,
      });
    } catch (err) {
      set({ mnemoryConnected: false, mnemoryError: errorMessage(err), isLoadingMnemories: false });
    }
  },
  searchMnemories: async (query: string) => {
    if (!query.trim()) {
      set({ mnemorySearchQuery: query, mnemorySearchResults: [] });
      return;
    }
    set({ isMnemorySearching: true, mnemorySearchQuery: query });
    try {
      const res = await knowledgeApi.memoryRecall(query);
      set({ mnemorySearchResults: res.memories, mnemoryLatencyMs: res.latencyMs, mnemoryError: null, isMnemorySearching: false });
    } catch (err) {
      set({ mnemoryError: errorMessage(err), isMnemorySearching: false });
    }
  },
  storeMnemory: async (content: string, category: MemoryCategory, agentId: string) => {
    try {
      const { memories } = await knowledgeApi.memoryRemember(content, category, agentId);
      set({ mnemories: memories, mnemoryError: null });
      get().addLog('info', `[Mnemory] Stored new persistent memory for agent: ${agentId}`, 'MnemoryEngine');
      return true;
    } catch (err) {
      set({ mnemoryError: errorMessage(err) });
      return false;
    }
  },
  runMnemoryHealthCheck: async () => {
    try {
      const result = await knowledgeApi.memoryHealth();
      set({ mnemoryError: null });
      return result;
    } catch (err) {
      set({ mnemoryError: errorMessage(err) });
      return null;
    }
  },

  deleteMnemory: async (id: string) => {
    try {
      const { memories } = await knowledgeApi.deleteMemory(id);
      set((state) => ({
        mnemories: memories,
        mnemorySearchResults: state.mnemorySearchResults.filter((m) => m.id !== id),
        mnemoryError: null,
      }));
      get().addLog('info', `[Mnemory] Deleted memory '${id}'`, 'MnemoryEngine');
      return true;
    } catch (err) {
      set({ mnemoryError: errorMessage(err) });
      return false;
    }
  },
  hardResetMemory: async () => {
    try {
      const result = await knowledgeApi.hardReset();
      set({ mnemories: [], mnemorySearchResults: [], artifacts: [], selectedArtifact: null, mnemoryError: null, artifactsError: null });
      const { memories, artifacts, lessons } = result.removed;
      get().addLog('warn', `[Mnemory] Hard reset: removed ${memories} memories, ${artifacts} artifacts and ${lessons} lessons`, 'MnemoryEngine');
      return result;
    } catch (err) {
      set({ mnemoryError: errorMessage(err) });
      return null;
    }
  },

  // Tier-2 Mnemory Artifacts, also read from and written to the backend
  artifacts: [],
  selectedArtifact: null,
  isLoadingArtifacts: false,
  artifactsError: null,
  artifactFilterAgent: 'all',
  artifactSearchQuery: '',
  setArtifactFilterAgent: (agentId: string) => set({ artifactFilterAgent: agentId }),
  setArtifactSearchQuery: (query: string) => set({ artifactSearchQuery: query }),
  selectArtifact: (artifact: MnemoryArtifact | null) => set({ selectedArtifact: artifact }),
  refreshArtifacts: async () => {
    set({ isLoadingArtifacts: true });
    try {
      set({ artifacts: await knowledgeApi.listArtifacts(), artifactsError: null, isLoadingArtifacts: false });
    } catch (err) {
      set({ artifactsError: errorMessage(err), isLoadingArtifacts: false });
    }
  },
  /** Throws when the backend refuses, so the editor can show why and stay open. */
  saveArtifact: async (payload) => {
    const { artifact, artifacts } = await knowledgeApi.saveArtifact(payload);
    set({ artifacts, selectedArtifact: artifact, artifactsError: null });
    get().addLog(
      'info',
      `[Mnemory] ${payload.artifactId ? 'Updated' : 'Created'} artifact '${artifact.title}' (v${artifact.version || 1}) by ${payload.agentId}`,
      'MnemoryEngine'
    );
    return artifact;
  },
  deleteArtifact: async (artifactId: string) => {
    try {
      const { artifacts } = await knowledgeApi.deleteArtifact(artifactId);
      set({
        artifacts,
        artifactsError: null,
        selectedArtifact: get().selectedArtifact?.artifactId === artifactId ? null : get().selectedArtifact,
      });
      get().addLog('info', `[Mnemory] Deleted artifact '${artifactId}'`, 'MnemoryEngine');
    } catch (err) {
      set({ artifactsError: errorMessage(err) });
    }
  },

  // Option E: Graphify AST Knowledge Graph
  graphStats: null,
  graphQueryResult: null,
  graphSelectedNode: null,
  isGraphQuerying: false,
  graphQueryText: '',
  setGraphQueryText: (text) => set({ graphQueryText: text }),
  setGraphSelectedNode: (node) => set({ graphSelectedNode: node }),
  loadGraphStats: async () => {
    try {
      set({ graphStats: await knowledgeApi.graphStats() });
    } catch {
      set({ graphStats: null });
    }
  },
  queryGraphify: async (query: string) => {
    set({ isGraphQuerying: true, graphQueryText: query });
    try {
      const res = await knowledgeApi.graphQuery(query, 25);
      set({ graphQueryResult: res, isGraphQuerying: false });
    } catch {
      set({ isGraphQuerying: false });
    }
  },
  findGraphDependencies: async (symbol: string) => {
    return await knowledgeApi.graphDependencies(symbol);
  },
  findGraphPath: async (startSymbol: string, endSymbol: string) => {
    return await knowledgeApi.graphPath(startSymbol, endSymbol);
  },

  // Logs
  logs: [
    {
      id: 'init-1',
      timestamp: new Date().toLocaleTimeString(),
      level: 'info',
      message: 'Agent Pipeline Mission Control initialized. CWE-532 sanitization active.',
      component: 'CoreEngine',
      at: Date.now(),
    },
  ],
  addLog: (level, message, component, at) =>
    set((state) => ({
      logs: [
        {
          id: Math.random().toString(36).substring(7),
          timestamp: new Date(at ?? Date.now()).toLocaleTimeString(),
          level,
          // Console text is copied and downloaded, so secrets never enter the buffer (CWE-532)
          message: redactCwe532Secrets(message),
          component: redactCwe532Secrets(component),
          at: at ?? Date.now(),
        },
        ...state.logs.slice(0, MAX_LOG_ENTRIES - 1),
      ],
    })),
  clearLogs: () => set({ logs: [] }),
}));
