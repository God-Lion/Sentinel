import type {
  Initiative,
  Initiative as EnterpriseInitiative,
  ExecutionResult,
  ExecutionResult as EnterpriseExecutionResult,
  ReviewerDecision,
} from '../../core/app/schemas.js';

import { evaluatePersonaTargets } from '../../profiles/shared/personas/sla.js';
import { useAgentPipelineStore, type NodeStreamEvent } from '../hooks/useAgentPipelineStore.js';
import { useSavedFoldersStore } from '../hooks/useSavedFoldersStore.js';
import { useWorkspaceStore } from '../hooks/useWorkspaceStore.js';
import { ApiError, apiFetch, apiJson, apiUrl, getActiveProfile, setApiBase } from './apiClient.js';

/** Re-exported so callers keep one import for everything the UI needs from the backend. */
export { setApiBase };
import type { ExecutionPlan } from '../../core/app/application.js';
import type { Catalog } from '../../core/server/catalog.js';
import type { WorkspaceIdentity } from '../../core/workspace/types.js';

/** The event stream broke after it opened (reload, restart, proxy hiccup). The run itself may still be going. */
class StreamDropped extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamDropped';
  }
}

/** The run ended because the operator stopped it. That is an outcome the operator chose, not a failure of the run. */
export class RunCancelled extends Error {
  constructor(message = 'Stopped by you.') {
    super(message);
    this.name = 'RunCancelled';
  }
}

interface StreamRecord {
  event: string;
  data: any;
  /** Position in the run's journal, when the server sent one. Re-attach with `?after=<id>`. */
  id?: number;
  /** When the server recorded the event (epoch ms). */
  at?: number;
  /** The event is history replayed to a late subscriber, not something happening now. */
  replay?: boolean;
}

/** Reads a Server-Sent Events response as {event, data, id} records. A broken connection throws StreamDropped. */
async function* apiStream(open: () => Promise<Response>): AsyncGenerator<StreamRecord> {
  const res = await open();
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err: any) {
        throw new StreamDropped(err?.message ?? 'connection lost');
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });

      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = 'message';
        let id: number | undefined;
        let at: number | undefined;
        let replay = false;
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          else if (line.startsWith('id:')) id = Number(line.slice(3).trim());
          else if (line.startsWith('at:')) at = Number(line.slice(3).trim());
          else if (line.startsWith('replay:')) replay = true;
        }
        if (dataLines.length) {
          yield {
            event,
            data: JSON.parse(dataLines.join('\n')),
            id: Number.isFinite(id) ? id : undefined,
            at: Number.isFinite(at) ? at : undefined,
            replay,
          };
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Opens the event stream of a run that is already recorded on the server, from just after event `after`. */
const attachToRun = async (initiativeId: string, after: number) => {
  try {
    return await apiFetch(`/initiatives/${encodeURIComponent(initiativeId)}/events?after=${after}`, undefined, 'GET');
  } catch (err) {
    // The server's own "no such run" answer names the initiative; a bare "Not found" means the route itself is
    // missing, i.e. the backend process predates run re-attach and must be restarted.
    if (err instanceof ApiError && err.status === 404 && err.message === 'Not found') {
      throw new ApiError('The backend is running an older build that cannot re-attach to runs. Restart it (pnpm start).', 404);
    }
    throw err;
  }
};

/** How hard the bridge tries to re-attach to a run whose stream dropped before giving up. */
const reattachPolicy = { attempts: 40, baseDelayMs: 500, maxDelayMs: 5000 };

/** Tunes re-attach behaviour (tests use tiny delays). */
export function setReattachPolicy(policy: Partial<typeof reattachPolicy>): void {
  Object.assign(reattachPolicy, policy);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * AgentPipelineBridge orchestrates real-time calls to the Google ADK orchestrators
 * and dispatches state updates & sanitized telemetry logs to the UI store.
 */
export class AgentPipelineBridge {
  /**
   * Probes the live backend health status, LLM provider, active model, and active keys.
   */
  static async checkHealth(): Promise<{
    ok: boolean;
    running: number;
    provider: string;
    model: string;
    keys: { gemini: boolean; deepseek: boolean; anthropic: boolean };
    claudeCode: string;
  } | null> {
    try {
      const res = await fetch(apiUrl('/health'), {
        method: 'GET',
        headers: { 'x-pipeline-client': 'ui' },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  private static catalogRequest: Promise<void> | null = null;
  /** The profile the request in flight is for: a request for another profile must not be reused, or accepted. */
  private static catalogRequestProfile: string | null = null;
  /** Identifies the request in flight, so a superseded one does not clear its successor. */
  private static catalogRequestId = 0;

  /**
   * Loads what the backend is made of (its agents, pipeline stages and approval gates) into the store, so the roster,
   * the pipeline lanes and the agent pickers show the real thing. Safe to call repeatedly: one request at a time, and
   * nothing after it has succeeded unless `force` is set. A failure is recorded in the store, never thrown.
   * The catalog is the active profile's: if the profile changes while a request is in flight, that answer is dropped
   * and the new profile's is fetched, so the roster never shows one profile's team under another's name.
   */
  static loadCatalog(force = false): Promise<void> {
    const store = useAgentPipelineStore.getState();
    const profile = getActiveProfile();
    if (!force && store.catalogStatus === 'ready') return Promise.resolve();
    if (AgentPipelineBridge.catalogRequest && AgentPipelineBridge.catalogRequestProfile === profile) {
      return AgentPipelineBridge.catalogRequest;
    }

    store.setCatalogStatus('loading');
    const id = ++AgentPipelineBridge.catalogRequestId;
    const request = (async () => {
      const current = () => getActiveProfile() === profile;
      try {
        const res = await apiFetch('/catalog', undefined, 'GET');
        const catalog = (await res.json()) as Catalog;
        if (current()) useAgentPipelineStore.getState().setCatalog(catalog);
      } catch (err: any) {
        if (current()) useAgentPipelineStore.getState().setCatalogStatus('error', err?.message ?? String(err));
      } finally {
        if (AgentPipelineBridge.catalogRequestId === id) AgentPipelineBridge.catalogRequest = null;
      }
    })();
    AgentPipelineBridge.catalogRequest = request;
    AgentPipelineBridge.catalogRequestProfile = profile;
    return request;
  }

  /**
   * Connects the AI Studio Enterprise to a codebase folder. The folder is resolved by the API
   * server, which owns the real filesystem sandbox.
   */
  static async connectCodebaseFolder(
    folderPath: string,
    options: { restoring?: boolean; onError?: (message: string) => void } = {}
  ): Promise<boolean> {
    const store = useAgentPipelineStore.getState();
    store.addLog('info', `Connecting AI Studio to pointed codebase folder: "${folderPath}"`, 'CodebaseConnector');

    try {
      const result = await apiJson<{
        projectPath: string;
        projectName: string;
        detectedEntries: Array<{ name: string; isDirectory?: boolean }>;
        isNodeProject: boolean;
        hasGit: boolean;
        /** The identity the folder was given (absent when the server keeps no workspaces). */
        workspace?: WorkspaceIdentity;
      }>('/connect', { folder: folderPath });

      store.setConnectedProjectInfo({
        folder: result.projectPath,
        name: result.projectName,
        files: result.detectedEntries.map((e) => e.name),
        dirs: result.detectedEntries.filter((e) => e.isDirectory).map((e) => e.name),
        isValid: true,
      });
      if (result.workspace) useWorkspaceStore.getState().setIdentity(result.workspace);
      // Remember the folder (as the server resolved it), so it is offered again and reconnected after a reload
      useSavedFoldersStore.getState().save(result.projectPath);
      store.addLog(
        'info',
        `Successfully connected to codebase "${result.projectName}" (${result.detectedEntries.length} entries detected, Node.js: ${result.isNodeProject ? 'YES' : 'NO'}, Git: ${result.hasGit ? 'YES' : 'NO'}).`,
        'CodebaseConnector'
      );
      return true;
    } catch (err: any) {
      store.addLog('error', `Failed to connect to codebase "${folderPath}": ${err.message}`, 'CodebaseConnector');
      options.onError?.(err.message);
      // A folder that has since moved must not leave the app showing an error on startup: fall back to the server workspace
      if (options.restoring) return false;
      store.setConnectedProjectInfo({
        folder: folderPath,
        name: 'error',
        files: [],
        isValid: false,
      });
      return false;
    }
  }

  /** Reconnects the codebase that was connected when the app was last used, unless one is already connected. */
  static async restoreSavedCodebase(): Promise<void> {
    const { last } = useSavedFoldersStore.getState();
    if (!last || useAgentPipelineStore.getState().connectedProjectFolder) return;
    await AgentPipelineBridge.connectCodebaseFolder(last, { restoring: true });
  }

  /**
   * Option A: Executes the Initiative Pipeline on the API server with
   * the live LLM. Progress streams back as it happens. Passing `decision` resumes an
   * initiative that the server is holding at the approval gate.
   */
  static async runEnterpriseInitiative(
    initiative: Initiative,
    decision?: ReviewerDecision
  ): Promise<ExecutionResult> {
    const store = useAgentPipelineStore.getState();
    // Bind to the connected folder unless the initiative names one. Without either, the server
    // uses its own default workspace rather than anything inside this app's repository.
    const targetFolder = initiative.workspaceRoot || store.connectedProjectFolder || undefined;
    if (targetFolder) initiative.workspaceRoot = targetFolder;

    store.setExecutionState('running');
    store.setActiveInitiative(initiative);
    store.addLog(
      'info',
      `Submitting Initiative: "${initiative.title}" (ID: ${initiative.initiativeId}) to the backend${targetFolder ? ` on codebase [${targetFolder}]` : ''}${decision || !getActiveProfile() ? '' : ` with profile "${getActiveProfile()}"`}`,
      'Orchestrator'
    );

    const path = decision
      ? `/initiatives/${encodeURIComponent(initiative.initiativeId)}/decision`
      : '/initiatives';
    const body = decision
      ? {
          decision: decision.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED',
          decidedBy: decision.decidedBy,
          justification: decision.justification,
        }
      : { initiative };

    return AgentPipelineBridge.followRun(initiative, decision, () => apiFetch(path, body));
  }

  /**
   * Re-attaches to an initiative the server is already running (or finished while this page was away),
   * for example after the page reloaded. The whole recorded run is replayed so the pipeline view is rebuilt,
   * then followed live. Fails if the server has no record of the run (it restarted, or the record expired).
   */
  static async resumeEnterpriseInitiative(initiative: Initiative, decision?: ReviewerDecision): Promise<ExecutionResult> {
    const store = useAgentPipelineStore.getState();
    store.setExecutionState('running');
    store.setActiveInitiative(initiative);
    store.addLog(
      'info',
      `Re-attaching to Initiative: "${initiative.title}" (ID: ${initiative.initiativeId}) already on the backend`,
      'Orchestrator'
    );
    return AgentPipelineBridge.followRun(initiative, decision, () => attachToRun(initiative.initiativeId, 0), true);
  }

  /**
   * Feeds a run's event stream into the stores until its result arrives. If the stream drops mid-run the
   * run is still going on the server, so this re-attaches from the last event seen (with backoff) instead
   * of failing. Only a failure reported by the run itself, a run the server no longer knows, or running
   * out of attempts is treated as failure.
   */
  private static async followRun(
    initiative: Initiative,
    decision: ReviewerDecision | undefined,
    open: () => Promise<Response>,
    attached = false
  ): Promise<ExecutionResult> {
    const store = useAgentPipelineStore.getState();
    try {
      let report: EnterpriseExecutionResult | null = null;
      let lastSeq = 0;
      let failures = 0;
      let source = apiStream(open);

      for (;;) {
        try {
          for await (const { event, data, id, at, replay } of source) {
            // Only real progress earns the retry budget back, so a backend that keeps replaying the same
            // event and dying cannot keep this loop alive forever.
            if (id !== undefined && id > lastSeq) {
              lastSeq = id;
              failures = 0;
            }
            if (event === 'log') {
              store.addLog(data.level, data.message, data.component, at);
            } else if (event === 'node') {
              AgentPipelineBridge.applyNodeEvent({ ...data, at }, replay);
            } else if (event === 'tool') {
              store.recordToolCall(data.agent, data.tool, data.args, at);
              store.addLog('info', `calling ${data.tool}(${data.args})`, data.agent, at);
            } else if (event === 'result') {
              report = data as EnterpriseExecutionResult;
            } else if (event === 'error') {
              throw data.cancelled ? new RunCancelled(data.message) : new Error(data.message);
            }
          }
          if (report) break;
          throw new StreamDropped('backend closed the stream without a result');
        } catch (err: any) {
          if (report) break; // the result made it; only the tail of the stream was lost
          // The submit request itself failing (unreachable, 409, ...) means the run never started: not retryable.
          // Once attached, an unreachable backend or a 5xx from the proxy is worth another try; a 404 is not.
          const retryable =
            err instanceof StreamDropped || (attached && err instanceof ApiError && (err.status === 0 || err.status >= 500));
          if (!retryable) throw err;
          if (++failures > reattachPolicy.attempts) {
            throw new Error(`Lost the connection to the backend and could not re-attach after ${reattachPolicy.attempts} attempts: ${err.message}`);
          }
          store.addLog(
            'warn',
            `Connection to the backend dropped (${err.message}); the run continues there. Re-attaching (attempt ${failures})...`,
            'Orchestrator'
          );
          await sleep(Math.min(reattachPolicy.baseDelayMs * 2 ** (failures - 1), reattachPolicy.maxDelayMs));
          attached = true;
          const from = lastSeq;
          source = apiStream(() => attachToRun(initiative.initiativeId, from));
        }
      }

      return AgentPipelineBridge.applyReport(initiative, report!, decision);
    } catch (err: any) {
      if (err instanceof RunCancelled) {
        store.setExecutionState('idle');
        store.failRunningNodes('Stopped by you');
        store.addLog('warn', `Initiative ${initiative.initiativeId} was stopped. Anything the team had changed was reverted.`, 'Orchestrator');
        throw err;
      }
      store.setExecutionState('error');
      store.failRunningNodes(err.message);
      store.addLog('error', `Initiative failed: ${err.message}`, 'Orchestrator');
      throw err;
    }
  }

  /**
   * Asks the backend to stop an initiative. `CANCELLING`: it was running and is winding down (its stream then ends with a
   * `RunCancelled`). `CANCELLED`: it was waiting for approval and has been discarded. `UNKNOWN`: the backend does not hold
   * it (it restarted, or it already ended), so there is nothing there to stop. An unreachable backend throws.
   */
  static async cancelInitiative(initiativeId: string): Promise<'CANCELLING' | 'CANCELLED' | 'UNKNOWN'> {
    try {
      const res = await apiJson<{ status: 'CANCELLING' | 'CANCELLED' }>(`/initiatives/${encodeURIComponent(initiativeId)}/cancel`, {});
      return res.status;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return 'UNKNOWN';
      throw err;
    }
  }

  /** Maps a live backend node/agent event onto the pipeline DAG and the log stream. */
  private static applyNodeEvent(event: NodeStreamEvent, replay = false) {
    const store = useAgentPipelineStore.getState();
    store.recordNodeEvent(event, { replay });

    if (event.kind === 'agent' && event.status === 'started') {
      store.addLog('info', `${event.name} started`, event.name, event.at);
    } else if (event.kind === 'agent' && event.status === 'completed') {
      store.addLog('info', `${event.name}${event.cached ? ' (reused approved output)' : ''}: ${event.summary ?? ''}`, event.name, event.at);
    } else if (event.status === 'failed') {
      store.addLog('error', `${event.name} failed: ${event.summary ?? ''}`, event.name, event.at);
    }
  }

  /**
   * Reconciles the pipeline steps, store and execution state with the final report from the backend. It works on
   * whatever steps the workflow has: a step the routing plan switched off is shown as skipped, the approval gate (if the
   * workflow has one) as paused, vetoed or passed, and a step the run never reached is left as it was.
   */
  private static applyReport(
    initiative: EnterpriseInitiative,
    report: ExecutionResult,
    decision?: ReviewerDecision
  ): ExecutionResult {
    const store = useAgentPipelineStore.getState();
    const plan = (report as any).executionPlan as ExecutionPlan | undefined;
    const brief = report.executiveBrief as any;

    useAgentPipelineStore.setState({
      brief: report.executiveBrief,
      prd: report.prd || null,
      architectureSpec: report.architectureSpec || null,
      qualityGate: report.qualityGateResult || null,
    });

    const statusStr = (report.status as unknown) as string;
    const suspended =
      statusStr === 'SUSPENDED_AWAITING_APPROVAL' ||
      statusStr === 'AWAITING_APPROVAL' ||
      statusStr.startsWith('SUSPENDED_AWAITING');
    const rejected =
      statusStr === 'REJECTED' ||
      statusStr === 'REJECTED_BY_APPROVER' ||
      statusStr === 'GATE_REJECTED' ||
      statusStr.startsWith('REJECTED_BY');
    const failed = report.status === 'FAILED_EXECUTION';
    // The run says whether it needed the gate (an escalation can raise it, the operator's delegation can lift it)
    const gated =
      brief?.requiresApproval ??
      brief?.requiresHumanApproval ??
      Boolean(plan?.requiresApproval && initiative.isHighImpact);

    /** Steps whose every stage the routing plan left out. */
    const bypassed = (stageIds: string[] | undefined) => !!plan && !!stageIds?.length && stageIds.every((id) => plan.stages?.[id] === false);
    // A task assigned to one agent runs on a workflow of its own: its stages are not the team's, so a step of the pipeline
    // view is part of the run only if something in it ran
    const assignedRun = plan?.archetype === 'ASSIGNED';
    const ran = (nodeId: string) =>
      Object.values(useAgentPipelineStore.getState().agentRuns as Record<string, { dagId?: string }>).some((r) => r.dagId === nodeId);

    // What a finished stage produced, in the words the board uses; a stage not listed keeps what its own events said
    const doneSummary = (stageId: string): string | undefined => {
      if (stageId.endsWith('decomposition')) return brief?.actionRequired;
      switch (stageId) {
        case 'product_management':
          return report.prd?.title || 'PRD generated';
        case 'lead_architect':
          return `${report.architectureSpec?.subsystemsImpacted?.length || 0} subsystems impacted`;
        case 'workspace_inquiry':
          return 'Answered from the codebase (read-only)';
        case 'ux_ui_design':
          return report.uiUxDeliverable?.wcagCompliance || 'WCAG 2.1 AA compliant';
        case 'software_engineer':
          return `Applied ${report.mutatedFiles?.length ?? 0} file mutation(s)`;
        case 'quality_gate':
          return report.qualityGateResult?.passed ? 'Passed (Zero-Trust Verified)' : 'Audit flagged';
        default:
          return undefined;
      }
    };

    /** Once the run has stopped at the gate, the steps after it never ran. */
    let stopped = false;
    for (const node of store.dagNodes) {
      if (stopped) break;

      if (node.kind === 'approval') {
        const approver = initiative.approverRole || 'human';
        if (suspended) {
          store.updateDagNode(node.id, { status: 'paused', outputSummary: `Awaiting ${approver} signature (High Impact Initiative)` });
          stopped = true;
        } else if (rejected) {
          store.updateDagNode(node.id, { status: 'failed', outputSummary: `Initiative vetoed by ${approver}` });
          stopped = true;
        } else if (plan && !gated) {
          store.updateDagNode(node.id, {
            status: 'skipped',
            outputSummary: initiative.autonomousDelegation ? 'Autonomous Delegation: no approval checkpoint' : `No sign-off needed (${plan.archetype}, low impact)`,
          });
        } else {
          store.updateDagNode(node.id, { status: 'completed', outputSummary: decision ? `Approved by ${decision.decidedBy}` : 'Pre-approved' });
        }
        continue;
      }

      if (assignedRun ? !ran(node.id) : bypassed(node.stageIds)) {
        store.updateDagNode(node.id, {
          status: 'skipped',
          outputSummary: assignedRun ? 'Not part of this run: one agent was assigned the task' : `Bypassed by IntentRouter (${plan!.archetype})`,
        });
        continue;
      }
      const stages = node.stageIds ?? [];
      if (failed && stages.includes('software_engineer')) {
        // QualityGate rejected the run; the backend already rolled back what it could
        store.updateDagNode(node.id, { status: 'failed', outputSummary: `Rolled back ${report.rolledBackFiles?.length ?? 0} file mutation(s)` });
        continue;
      }
      if (failed && stages.includes('quality_gate')) {
        store.updateDagNode(node.id, { status: 'failed', outputSummary: 'Quality gate failed' });
        continue;
      }
      const summary = stages.map(doneSummary).find((text) => !!text);
      store.updateDagNode(node.id, { status: 'completed', ...(summary && { outputSummary: summary }) });
    }

    const approver = initiative.approverRole || 'Human';
    if (suspended) {
      store.setExecutionState('paused_approval');
      store.addLog('warn', `${approver} Approval Gate Triggered: High impact initiative suspended pending human sign-off.`, 'GovernanceGate');
    } else if (rejected) {
      store.setExecutionState('error');
      store.addLog('error', `Initiative ${initiative.initiativeId} rejected by ${approver}.`, 'GovernanceGate');
    } else if (failed) {
      store.setExecutionState('error');
      store.addLog('error', report.summary, 'QualityGate');
    } else {
      store.setExecutionState('completed');
      store.addLog('info', `Initiative ${initiative.initiativeId} finalized successfully across the workflow's steps.`, 'Orchestrator');
    }
    return report;
  }

  /**
   * Option C: Evaluates every persona of the profile on screen against runtime SLA metrics.
   */
  static evaluateAllPersonaSlas() {
    const store = useAgentPipelineStore.getState();
    const personas = store.catalog?.personas ?? [];
    const reports: Record<string, any> = {};

    personas.forEach((persona) => {
      reports[persona.id] = evaluatePersonaTargets(persona, store.observedMetrics);
    });

    store.setPersonaComplianceReports(reports);
    return reports;
  }
}
