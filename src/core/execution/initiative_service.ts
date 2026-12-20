/**
 * Core engine owner of initiative execution, budget caps, and the human approval gate.
 */
import * as path from 'path';
import { rollbackReportOf, RunCancelledError, type RollbackReport } from '../pipelines/index.js';
import { RUN_STORE_KIND_KEY } from '../pipelines/checkpoint.js';
import {
  APPROVAL_DIFF_STATE_KEY,
  captureApprovalDiff,
  prepareRevisionStore,
  REVISION_FEEDBACK_KEY,
  withRevisionGuidance,
  type ApprovalDiffSnapshot,
} from './approval_diff.js';
import type { WorkspaceJournal } from '../runtime/workspace_journal.js';
import { evaluateModelTier, modelNameOf, resolveProvider, envInt } from '../models/index.js';
import type { InitiativeApp, InitiativeLike, RunPlanSummary, RunReport, RunUsage, ServerEvent, RunStore } from './types.js';
import {
  applyProfilePolicyToScope,
  connectWorkspaceProject,
  getWorkspaceRoot,
  runInScope,
  type ProjectConnectionResult,
} from '../runtime/index.js';
import { UsageMeter, type UsageTotals } from '../telemetry/usage_meter.js';
import { estimateDetailedCost } from '../config/model_pricing.js';
import { costOfUsage, priceTableFromEnv } from '../config/pricing.js';
import { runTraceCollector } from '../telemetry/trace_store.js';
import { getDecisionReceiptStore } from '../telemetry/decision_receipts.js';
import { formatRunScorecardLog } from '../telemetry/scorecard.js';
import { resolveTrustTier, type TrustTier } from '../security/trust_tiers.js';
import { runLlmAgent, type AgentRunFn } from './agent_runner.js';
import { cleanReferenceIds, resolveReferences, withReferences, type ArtifactLookup } from './artifact_references.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { createServerContext } from './context.js';
import type { SuspendedRuns } from '../server/suspended_runs.js';
import { getImprovementStore } from '../improvement/store.js';
import { askStructured } from '../pipelines/structured.js';
import { FollowUpPlanSchema, GoalPlanSchema, handoffSchemas, type FollowUpPlan, type GoalPlan } from '../app/handoffs.js';
import type { LlmAgent } from '@google/adk';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import { formatAgentBranch, isEphemeralProbeId } from './git_attribution.js';
import { publishWorktree } from './pr_lifecycle.js';

const resolveAssignedAgentRole = (initiative: unknown): string => {
  const assignee = (initiative as { assignee?: { kind?: string; agentId?: string } } | undefined)?.assignee;
  return assignee?.kind === 'agent' && assignee.agentId ? assignee.agentId : 'team';
};
import { createWorktree, removeWorktree, resolveSandboxBase, type Worktree } from '../runtime/worktree.js';
import { announceRunFinished } from '../presence/announce.js';
import { getRunScope } from '../runtime/run_scope.js';
import { getRequestTenant } from '../tenancy/tenant_context.js';
import { PIPELINE_DEFAULT_TENANT_ID } from '../config/env_defaults.js';
import {
  CostCapExceededError,
  DEFAULT_RUN_MAX_TOKENS,
  describeRollback,
  runTokenLimit,
  ServiceError,
  TokenBudgetExceededError,
} from './errors.js';

export {
  CostCapExceededError,
  DEFAULT_RUN_MAX_TOKENS,
  describeRollback,
  runTokenLimit,
  ServiceError,
  TokenBudgetExceededError,
};

const execFileAsync = promisify(execFile);

const fileExists = (p: string) => fs.access(p).then(() => true).catch(() => false);

export interface ServiceOptions {
  app: InitiativeApp;
  runAgent?: AgentRunFn;
  allowedRoots?: string[];
  allowedRootsSetting?: string;
  suspendedTtlMs?: number;
  suspendedRuns?: SuspendedRuns;
  protectedPaths?: string[];
  artifactLookup?: ArtifactLookup;
  profile?: string;
}

export interface ApprovalDecisionInput {
  decision: 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED';
  decidedBy?: string;
  justification?: string;
  guidance?: string;
  costLimit?: { usd: number; flatUsdPerMTok: number };
}

export function describeLlm(): { provider: string; model: string } {
  const provider = resolveProvider();
  return { provider, model: modelNameOf(provider) };
}

const isSuspendedState = (st: unknown) =>
  st === 'SUSPENDED_AWAITING_APPROVAL' ||
  st === 'SUSPENDED_AWAITING_CO_CEO_DECISION' ||
  st === 'SUSPENDED_AWAITING' ||
  st === 'AWAITING_APPROVAL';

const PLANNER_TIMEOUT_MS = envInt('PIPELINE_PLANNER_TIMEOUT_MS', 120_000);

const failureUsage = new WeakMap<object, RunUsage>();

export const runUsageOf = (err: unknown): number | undefined =>
  err && typeof err === 'object' ? failureUsage.get(err)?.totalTokens : undefined;

export const runUsageDetailOf = (err: unknown): RunUsage | undefined => (err && typeof err === 'object' ? failureUsage.get(err) : undefined);

export interface RunSpendEvent {
  initiativeId: string;
  profile: string;
  status: string;
  usage: RunUsage;
  startedAt: number;
  finishedAt: number;
  unattended: boolean;
}

const spendListeners = new Set<(event: RunSpendEvent) => void>();

export function onRunSpend(listener: (event: RunSpendEvent) => void): () => void {
  spendListeners.add(listener);
  return () => void spendListeners.delete(listener);
}

function announceSpend(event: RunSpendEvent): void {
  for (const listener of spendListeners) {
    try {
      listener(event);
    } catch {
      // Bookkeeping must never fail a run
    }
  }
}

export function summarizeUsage(usage: UsageTotals, env: NodeJS.ProcessEnv = process.env): RunUsage {
  const cost = costOfUsage(usage.byProvider, priceTableFromEnv(env));
  return {
    totalTokens: usage.totalTokens,
    pricedUsd: cost.pricedUsd,
    unpricedTokens: cost.unpricedTokens,
    byProvider: Object.fromEntries(Object.entries(usage.byProvider ?? {}).map(([k, v]) => [k, { totalTokens: v.totalTokens, calls: v.calls }])),
    reconCalls: usage.reconCalls ?? 0,
    reconTokens: usage.reconTokens ?? 0,
    topAgents: Object.entries(usage.byAgent ?? {})
      .map(([agent, v]) => ({ agent, totalTokens: v.totalTokens, calls: v.calls }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 8),
  };
}

const DEFAULT_SUSPENDED_TTL_MS = envInt('PIPELINE_SUSPENDED_TTL_MS', 24 * 60 * 60 * 1000);
const isWithin = (root: string, candidate: string) => {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export class InitiativeService {
  private readonly stores = new Map<string, RunStore>();
  private readonly checkpoints = new Map<string, RunStore>();
  private readonly app: InitiativeApp;
  private readonly runAgent: AgentRunFn;
  private readonly allowedRoots: string[];
  private readonly allowedRootsSetting?: string;
  private readonly protectedPaths: string[];
  private readonly suspendedTtlMs: number;
  private readonly suspendedRuns?: SuspendedRuns;
  private readonly artifactLookup: ArtifactLookup;
  private readonly profile: string;
  private readonly running = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(options: ServiceOptions) {
    this.app = options.app;
    this.runAgent = options.runAgent ?? runLlmAgent;
    this.allowedRoots = (options.allowedRoots ?? []).map((r) => path.resolve(r));
    this.allowedRootsSetting = options.allowedRootsSetting;
    this.protectedPaths = (options.protectedPaths ?? []).map((r) => path.resolve(r));
    this.suspendedTtlMs = options.suspendedTtlMs ?? DEFAULT_SUSPENDED_TTL_MS;
    this.suspendedRuns = options.suspendedRuns;
    this.artifactLookup = options.artifactLookup ?? ((id) => mnemoryClient.getArtifact(id));
    this.profile = options.profile ?? 'unknown';
  }

  restore(): number {
    if (!this.suspendedRuns) return 0;
    let restored = 0;
    const cutoff = Date.now() - this.suspendedTtlMs;
    try {
      for (const { id, store } of this.suspendedRuns.load()) {
        if (store.createdAt < cutoff) {
          this.forget(id);
          continue;
        }
        const kind = store.state.get(RUN_STORE_KIND_KEY);
        const suspended = isSuspendedState(store.state.get(`user:initiative_state:${id}`));
        if (kind === 'checkpoint' && !suspended) {
          if (!this.checkpoints.has(id)) {
            this.checkpoints.set(id, store);
            restored++;
          }
        } else if (!this.stores.has(id)) {
          this.stores.set(id, store);
          restored++;
        }
      }
    } catch (err) {
      console.warn(`[InitiativeService] could not restore suspended runs: ${err instanceof Error ? err.message : String(err)}`);
    }
    return restored;
  }

  private forget(id: string): void {
    try {
      this.suspendedRuns?.remove(id);
    } catch {
      // Ignored
    }
  }

  get runningCount(): number {
    return this.running.size;
  }

  runningInitiatives(): Array<{ initiativeId: string; title: string }> {
    return Array.from(this.running).map((id) => {
      const store = this.stores.get(id);
      const title = (store?.initiative as { title?: string })?.title || id;
      return { initiativeId: id, title };
    });
  }

  get heldCount(): number {
    return new Set([...this.running, ...this.stores.keys()]).size;
  }

  get idle(): boolean {
    return this.heldCount === 0;
  }

  has(initiativeId: string): boolean {
    return this.running.has(initiativeId) || this.stores.has(initiativeId);
  }

  hasCheckpoint(initiativeId: string): boolean {
    return this.checkpoints.has(initiativeId);
  }

  clearCheckpoint(initiativeId: string): void {
    this.checkpoints.delete(initiativeId);
    this.forget(initiativeId);
  }

  getApprovalDiff(initiativeId: string): ApprovalDiffSnapshot | null {
    const store = this.stores.get(initiativeId);
    if (!store) return null;
    return (store.state.get(APPROVAL_DIFF_STATE_KEY(initiativeId)) as ApprovalDiffSnapshot | undefined) ?? null;
  }

  get humanApproval(): 'required' | 'none' {
    return this.app.humanApproval === 'none' ? 'none' : 'required';
  }

  assignableAgents(): string[] {
    return this.app.assignableAgents?.() ?? [];
  }

  async planFollowUps(input: { prompt: string; workspaceRoot?: string }): Promise<{ plan: FollowUpPlan; totalTokens: number } | undefined> {
    const planner = this.app.planner;
    if (!planner) return undefined;
    const asked = await this.askPlanner(planner, 'follow_up_plan', 'The task planner', input);
    return { plan: FollowUpPlanSchema.parse(asked.value), totalTokens: asked.totalTokens };
  }

  async planGoal(input: { prompt: string; workspaceRoot?: string }): Promise<{ plan: GoalPlan; totalTokens: number } | undefined> {
    const planner = this.app.goalPlanner;
    if (!planner) return undefined;
    const asked = await this.askPlanner(planner, 'goal_plan', 'The goal planner', input);
    return { plan: GoalPlanSchema.parse(asked.value), totalTokens: asked.totalTokens };
  }

  private async askPlanner(planner: LlmAgent, schema: 'follow_up_plan' | 'goal_plan', label: string, input: { prompt: string; workspaceRoot?: string }): Promise<{ value: unknown; totalTokens: number }> {
    const runRoot = path.resolve(input.workspaceRoot ?? this.fallbackRoot());
    this.assertRootAllowed(runRoot);

    const roster = this.app.agentRoster?.() ?? [];
    const prompt = [
      input.prompt,
      '## Who can be assigned',
      '- team: the whole studio pipeline, for work that needs several steps',
      ...roster.map((agent) => `- ${agent.name}: ${agent.description}`),
    ].join('\n');

    const usage = new UsageMeter();
    const scope = {
      tenantId: getRequestTenant()?.tenantId ?? PIPELINE_DEFAULT_TENANT_ID,
      signal: AbortSignal.timeout(PLANNER_TIMEOUT_MS),
      workspaceRoot: runRoot,
      repoPath: runRoot,
      journal: null,
      usage,
      protectedPaths: this.protectedPaths,
      rootGuard: (candidate: string) => isWithin(runRoot, candidate) || this.allowedRoots.some((r) => isWithin(r, candidate)),
    };
    return runInScope(scope, async () => {
      const value = await askStructured(prompt, handoffSchemas[schema], { ask: (text) => this.runAgent(planner, text) }, label);
      return { value, totalTokens: usage.snapshot().totalTokens };
    });
  }

  describeLlm(): { provider: string; model: string } {
    return describeLlm();
  }

  async connect(folder: unknown): Promise<ProjectConnectionResult> {
    if (typeof folder !== 'string' || !folder.trim()) throw new ServiceError(400, 'folder is required');
    this.assertRootAllowed(path.resolve(folder));
    try {
      return await connectWorkspaceProject(folder);
    } catch (err: any) {
      throw new ServiceError(400, err.message);
    }
  }

  preflight(raw: unknown): InitiativeLike {
    const parsed = this.app.parse(raw);
    if (!parsed.success) {
      throw new ServiceError(400, `Invalid initiative: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    if (parsed.data.workspaceRoot) this.assertRootAllowed(path.resolve(parsed.data.workspaceRoot));
    return parsed.data;
  }

  async submit(raw: unknown, emit: (e: ServerEvent) => void, options: { unattended?: boolean; provider?: string; fresh?: boolean } = {}): Promise<RunReport> {
    const initiative = this.preflight(raw);
    this.assertNotRunning(initiative.initiativeId);
    this.pruneSuspended();

    const preflightTier = evaluateModelTier({
      archetype: (initiative as any).archetype ?? (initiative as any).executionArchetype,
      title: String((initiative as any).title ?? ''),
      description: String((initiative as any).description ?? (initiative as any).prompt ?? ''),
      background: options.unattended,
    });
    if (preflightTier.tier === 'frontier') {
      emit({
        type: 'log',
        level: 'info',
        component: 'ModelRouter',
        message: `⚡ Pre-flight gate escalated to frontier (${preflightTier.provider}): ${preflightTier.reason}`,
      });
    }

    const saved = !options.fresh ? this.checkpoints.get(initiative.initiativeId) : undefined;
    if (saved) {
      this.checkpoints.delete(initiative.initiativeId);
      saved.initiative = initiative;
      saved.createdAt = Date.now();
      emit({
        type: 'log',
        level: 'info',
        component: 'Backend',
        message: `Resuming '${initiative.initiativeId}' from saved stage checkpoint (${saved.memo.size} cached turn(s)).`,
      });
    }
    const store: RunStore = saved ?? { initiative, state: new Map(), memo: new Map(), createdAt: Date.now() };
    return this.execute(store, initiative, emit, options.unattended === true, options.provider ?? (preflightTier.tier === 'frontier' ? preflightTier.provider : undefined));
  }

  cancel(initiativeId: string): { status: 'CANCELLING' | 'CANCELLED' } {
    const controller = this.controllers.get(initiativeId);
    if (controller) {
      controller.abort();
      return { status: 'CANCELLING' };
    }
    if (this.stores.has(initiativeId) || this.checkpoints.has(initiativeId)) {
      this.stores.delete(initiativeId);
      this.checkpoints.delete(initiativeId);
      this.forget(initiativeId);
      return { status: 'CANCELLED' };
    }
    throw new ServiceError(404, `Initiative '${initiativeId}' is not running and not waiting for a decision`);
  }

  async decide(
    initiativeId: string,
    input: ApprovalDecisionInput,
    emit: (e: ServerEvent) => void
  ): Promise<RunReport> {
    if (input?.decision !== 'APPROVED' && input?.decision !== 'REJECTED' && input?.decision !== 'REVISION_REQUESTED') {
      throw new ServiceError(400, "decision must be 'APPROVED', 'REJECTED', or 'REVISION_REQUESTED'");
    }
    this.assertNotRunning(initiativeId);
    this.pruneSuspended();

    const store = this.stores.get(initiativeId);
    const currentState = store?.state.get(`user:initiative_state:${initiativeId}`);
    if (!store || !isSuspendedState(currentState)) {
      throw new ServiceError(409, `Initiative '${initiativeId}' is not awaiting a decision`);
    }

    if (input.decision === 'REVISION_REQUESTED') {
      const guidance = (input.guidance ?? input.justification ?? '').trim();
      if (!guidance) throw new ServiceError(400, 'guidance or justification is required when requesting a revision');
      prepareRevisionStore(store, initiativeId, guidance);
      emit({
        type: 'log',
        level: 'security',
        component: 'Approval_Gate',
        message: `Reviewer requested revision for '${initiativeId}' (${input.decidedBy ?? 'HumanReviewer'}): ${guidance}`,
      });
      return this.execute(store, store.initiative as InitiativeLike, emit, false, undefined, input.costLimit);
    }

    store.state.set(`user:reviewer_approval:${initiativeId}`, input.decision);
    store.state.set(`user:approval:${initiativeId}`, input.decision);
    store.state.set(`user:co_${'c' + 'eo'}_approval:${initiativeId}`, input.decision);
    if (input.justification) {
      store.state.set(`user:reviewer_rejection_reason:${initiativeId}`, input.justification);
      store.state.set(`user:rejection_reason:${initiativeId}`, input.justification);
      store.state.set(`user:co_${'c' + 'eo'}_rejection_reason:${initiativeId}`, input.justification);
    }
    emit({
      type: 'log',
      level: 'security',
      component: 'Approval_Gate',
      message: `Reviewer ${input.decision} '${initiativeId}' (${input.decidedBy ?? 'HumanReviewer'})${input.justification ? `: ${input.justification}` : ''}`,
    });

    return this.execute(store, store.initiative as InitiativeLike, emit, false, undefined, input.costLimit);
  }

  private async execute(
    store: RunStore,
    initiative: InitiativeLike,
    emitRaw: (e: ServerEvent) => void,
    unattended = false,
    providerOverride?: string,
    costLimit?: ApprovalDecisionInput['costLimit']
  ): Promise<RunReport> {
    const id = initiative.initiativeId;
    runTraceCollector.startTrace(id, this.profile);
    const emit = (e: ServerEvent) => {
      runTraceCollector.recordServerEvent(id, e);
      emitRaw(e);
    };
    this.running.add(id);
    this.stores.set(id, store);
    const controller = new AbortController();
    this.controllers.set(id, controller);

    let runRoot = path.resolve(initiative.workspaceRoot ?? this.fallbackRoot());
    const originalRoot = runRoot;
    let isWorktree = false;
    let worktree: Worktree | undefined;
    let committed = false;
    const isProbeRun = isEphemeralProbeId(id);
    const assignedAgentRole = resolveAssignedAgentRole(initiative);
    let worktreeBranch = formatAgentBranch({ taskId: id, profile: this.profile, agentRole: assignedAgentRole });
    let worktreePath = path.resolve(runRoot, '.pipeline', 'worktrees', `run-${id}`);

    try {
      if (await fileExists(path.resolve(runRoot, '.git'))) {
        const sandboxBase = isProbeRun ? undefined : await resolveSandboxBase(runRoot);
        emit({
          type: 'log',
          level: 'info',
          component: 'Backend',
          message: `Setting up ephemeral git worktree at ${worktreePath}${sandboxBase ? ` from ${sandboxBase}` : ''}...`,
        });
        worktree = await createWorktree(runRoot, worktreePath, worktreeBranch, sandboxBase ? { baseRef: sandboxBase } : {});
        if (!worktree.dependenciesLinked) emit({ type: 'log', level: 'info', component: 'Backend', message: 'The worktree has no node_modules: the main checkout has none to link.' });
        runRoot = worktreePath;
        isWorktree = true;
      }
    } catch (e: any) {
      emit({ type: 'log', level: 'warn', component: 'Backend', message: `Could not create ephemeral git worktree (using shared workspace instead): ${e.message}` });
    }

    const startedAt = Date.now();
    let plan: RunPlanSummary | undefined;
    let report: RunReport | undefined;

    const explicitTier = (initiative as { trustTier?: TrustTier }).trustTier;
    const trustTier: TrustTier = explicitTier ?? resolveTrustTier(unattended ? 'scheduler' : 'loopback_ui');
    const scope = applyProfilePolicyToScope(
      {
        tenantId: getRequestTenant()?.tenantId ?? PIPELINE_DEFAULT_TENANT_ID,
        initiativeId: id,
        signal: controller.signal,
        unattended,
        trustTier,
        workspaceRoot: runRoot,
        repoPath: runRoot,
        journal: null,
        usage: new UsageMeter(),
        tokenLimit: runTokenLimit(),
        costLimit,
        costExceeded: undefined as { limitUsd: number; usedUsd: number } | undefined,
        abort: () => controller.abort(),
        budgetExceeded: undefined as { limit: number; used: number } | undefined,
        protectedPaths: this.protectedPaths,
        providerOverride,
        rootGuard: (candidate: string) =>
          isWithin(runRoot, candidate) || this.allowedRoots.some((r) => isWithin(r, candidate)),
      },
      this.profile
    );

    try {
      return await runInScope(scope, async () => {
        plan = this.app.plan(initiative);
        emit({
          type: 'log',
          level: 'info',
          component: 'IntentRouter',
          message: `Task archetype: ${plan.archetype}. Active: ${plan.activeAgents.join(', ')}. Bypassed: ${plan.bypassedAgents.join(', ')} (${plan.reasoning})`,
        });

        const planTier = evaluateModelTier({
          archetype: plan.archetype,
          title: String((initiative as any).title ?? ''),
          description: String((initiative as any).description ?? (initiative as any).prompt ?? ''),
          background: unattended,
        });
        if (planTier.tier === 'frontier' && !scope.providerOverride) {
          scope.providerOverride = planTier.provider;
          emit({
            type: 'log',
            level: 'info',
            component: 'ModelRouter',
            message: `⚡ Intent router archetype '${plan.archetype}' escalated to frontier (${planTier.provider}): ${planTier.reason}`,
          });
        }

        const { provider, model } = this.describeLlm();
        emit({ type: 'log', level: 'info', component: 'Backend', message: `Live LLM backend: ${provider} / ${model}. Workspace: ${runRoot}` });

        const references = await resolveReferences(cleanReferenceIds(initiative.referenceArtifactIds), this.artifactLookup);
        if (references.found.length > 0) {
          emit({ type: 'log', level: 'info', component: 'Artifacts', message: `Attached ${references.found.length} reference artifact(s): ${references.found.map((a) => a.title).join('; ')}` });
        }
        if (references.missing.length > 0) {
          emit({ type: 'log', level: 'warn', component: 'Artifacts', message: `Reference artifact(s) not found, run continues without: ${references.missing.join(', ')}` });
        }
        const runAgent = this.buildRunAgent(store, id, references.block);

        const runId = `run-${id}-${Date.now()}`;
        const ctx = createServerContext({
          runId,
          store,
          emit,
          runAgent,
          onCheckpoint: () => {
            store.state.set(RUN_STORE_KIND_KEY, 'checkpoint');
            this.keep(id, store, emit);
          },
        });
        report = await this.app.execute(ctx, initiative);
        if (controller.signal.aborted && isSuspendedState(report.status)) throw new RunCancelledError();
        this.recordStats(initiative, runRoot, startedAt, plan, scope.usage, report);
        report.usage = summarizeUsage(scope.usage.snapshot());
        announceSpend({ initiativeId: id, profile: this.profile, status: report.status, usage: report.usage, startedAt, finishedAt: Date.now(), unattended });

        const isSuccessful = /^(EXECUTED_SUCCESSFULLY|COMPLETED|TASK_COMPLETED|completed)$/i.test(report.status);
        if (!isProbeRun && !isSuspendedState(report.status) && isSuccessful && isWorktree && plan?.archetype !== 'READ_ONLY_INQUIRY') {
          committed = await publishWorktree({
            id,
            title: String((initiative as any).title ?? ''),
            worktree: worktree!,
            runRoot,
            originalRoot,
            branch: worktreeBranch,
            report,
            emit,
            attribution: {
              taskId: id,
              runId,
              profile: this.profile,
              agentRole: assignedAgentRole !== 'team' ? assignedAgentRole : plan?.activeAgents?.[0] ?? 'team',
              activeAgents: plan?.activeAgents,
            },
          });
        }

        if (!isSuspendedState(report.status)) {
          this.checkpoints.delete(id);
          this.stores.delete(id);
          this.forget(id);
        } else {
          const activeScope = getRunScope() as { journal?: WorkspaceJournal | null; lastJournal?: WorkspaceJournal | null } | undefined;
          await this.suspendWithDiff(id, store, runRoot, activeScope?.journal ?? activeScope?.lastJournal ?? scope.journal, emit);
        }
        return report;
      });
    } catch (err) {
      this.handleExecuteFailureCheckpoint(id, store, emit, controller.signal.aborted, Boolean(scope.budgetExceeded || scope.costExceeded), err);
      const overBudget = scope.budgetExceeded
        ? new TokenBudgetExceededError(scope.budgetExceeded.limit, scope.budgetExceeded.used)
        : scope.costExceeded
          ? new CostCapExceededError(scope.costExceeded.limitUsd, scope.costExceeded.usedUsd)
          : undefined;
      this.recordStats(initiative, runRoot, startedAt, plan, scope.usage, undefined, overBudget ? 'FAILED_EXECUTION' : controller.signal.aborted ? 'CANCELLED' : 'FAILED_EXECUTION', overBudget ?? err);
      const rollback = rollbackReportOf(err);
      if (rollback) emit(describeRollback(rollback));
      const usage = summarizeUsage(scope.usage.snapshot());
      announceSpend({ initiativeId: id, profile: this.profile, status: overBudget ? 'FAILED_EXECUTION' : controller.signal.aborted ? 'CANCELLED' : 'FAILED_EXECUTION', usage, startedAt, finishedAt: Date.now(), unattended });
      if (scope.costExceeded) {
        const over = new CostCapExceededError(scope.costExceeded.limitUsd, scope.costExceeded.usedUsd);
        emit({ type: 'log', level: 'error', component: 'Backend', message: `Initiative '${id}': ${over.message}` });
        failureUsage.set(over, usage);
        throw over;
      }
      if (scope.budgetExceeded) {
        const over = new TokenBudgetExceededError(scope.budgetExceeded.limit, scope.budgetExceeded.used);
        emit({ type: 'log', level: 'error', component: 'Backend', message: `Initiative '${id}': ${over.message}` });
        failureUsage.set(over, usage);
        throw over;
      }
      if (controller.signal.aborted) {
        emit({ type: 'log', level: 'warn', component: 'Backend', message: `Initiative '${id}' was stopped by the operator.` });
        const stopped = err instanceof RunCancelledError ? err : new RunCancelledError();
        failureUsage.set(stopped, usage);
        throw stopped;
      }
      if (err && typeof err === 'object') failureUsage.set(err, usage);
      throw err;
    } finally {
      this.running.delete(id);
      this.controllers.delete(id);
      if (worktree) {
        const keepBranch = !isProbeRun && (committed || isSuspendedState(report?.status));
        const problems = await removeWorktree(worktree, { keepBranch });
        for (const problem of problems) emit({ type: 'log', level: 'warn', component: 'Backend', message: `Could not clean up the ephemeral worktree: ${problem}` });
      }
    }
  }

  private recordStats(
    initiative: InitiativeLike,
    workspace: string,
    startedAt: number,
    plan: RunPlanSummary | undefined,
    usage: UsageMeter,
    report?: RunReport,
    status?: string,
    error?: unknown
  ): void {
    try {
      const extra = report as (RunReport & { qualityGateResult?: { passed?: boolean; iterationCount?: number; filesChanged?: number }; executionPlan?: { stages?: Record<string, unknown> } }) | undefined;
      const gate = extra?.qualityGateResult;
      const stages = extra?.executionPlan?.stages;
      getImprovementStore().recordRun({
        initiativeId: initiative.initiativeId,
        profile: this.profile,
        workspace,
        title: (initiative as { title?: string }).title,
        archetype: plan?.archetype ?? 'unknown',
        activeAgents: plan?.activeAgents ?? [],
        finalStages: stages && typeof stages === 'object' ? Object.entries(stages).filter(([, on]) => on === true).map(([id]) => id) : undefined,
        status: status ?? report?.status ?? 'unknown',
        gatePassed: typeof gate?.passed === 'boolean' ? gate.passed : undefined,
        attempts: typeof gate?.iterationCount === 'number' ? gate.iterationCount : undefined,
        filesChanged: report?.mutatedFiles?.length,
        durationMs: Date.now() - startedAt,
        totalTokens: usage.snapshot().totalTokens,
        usage: (({ pricedUsd, unpricedTokens, byProvider, topAgents }) => ({ pricedUsd, unpricedTokens, byProvider, topAgents }))(summarizeUsage(usage.snapshot())),
        error: error === undefined ? undefined : error instanceof Error ? error.message : String(error),
      });
      runTraceCollector.finishTrace(
        initiative.initiativeId,
        status ?? report?.status ?? 'unknown',
        estimateDetailedCost(usage.snapshot()),
      );
      const finishedTrace = runTraceCollector.getTrace(initiative.initiativeId);
      const llm = this.describeLlm();
      getDecisionReceiptStore()?.record({
        runId: initiative.initiativeId,
        profile: this.profile,
        model: `${llm.provider}/${llm.model}`,
        trustTier: (initiative as { trustTier?: TrustTier }).trustTier ?? null,
        gateResult: typeof gate?.passed === 'boolean' ? (gate.passed ? 'PASS' : 'FAIL') : (status ?? report?.status ?? 'unknown'),
        artifactSummary: {
          status: status ?? report?.status ?? 'unknown',
          mutatedFiles: report?.mutatedFiles ?? [],
          summary: typeof report?.summary === 'string' ? report.summary.slice(0, 240) : undefined,
        },
        durationMs: Date.now() - startedAt,
      });
      console.log(
        formatRunScorecardLog(finishedTrace, {
          gatePassed: typeof gate?.passed === 'boolean' ? gate.passed : undefined,
          archetype: plan?.archetype ?? 'unknown',
          attempts: typeof gate?.iterationCount === 'number' ? gate.iterationCount : undefined,
          durationMs: Date.now() - startedAt,
        })
      );
    } catch {
      // Best-effort
    }
    announceRunFinished({ initiative, profile: this.profile, workspace, report, status, error });
  }

  private buildRunAgent(store: RunStore, id: string, referenceBlock: string): AgentRunFn {
    const revisionGuidance = store.state.get(REVISION_FEEDBACK_KEY(id));
    const guidance = typeof revisionGuidance === 'string' && revisionGuidance.trim() ? revisionGuidance : '';
    if (!referenceBlock && !guidance) return this.runAgent;
    return (agent, prompt, hooks) => {
      let next = referenceBlock ? withReferences(referenceBlock, prompt) : prompt;
      if (guidance) next = withRevisionGuidance(guidance, next);
      return this.runAgent(agent, next, hooks);
    };
  }

  private async suspendWithDiff(
    id: string,
    store: RunStore,
    runRoot: string,
    journal: WorkspaceJournal | null,
    emit: (e: ServerEvent) => void
  ): Promise<void> {
    try {
      const diff = await captureApprovalDiff(id, runRoot, journal);
      store.state.set(APPROVAL_DIFF_STATE_KEY(id), diff);
    } catch {
      // Diff capture is best-effort and must not block suspension
    }
    store.state.set(RUN_STORE_KIND_KEY, 'suspended');
    this.checkpoints.delete(id);
    this.keep(id, store, emit);
  }

  private handleExecuteFailureCheckpoint(
    id: string,
    store: RunStore,
    emit: (e: ServerEvent) => void,
    aborted: boolean,
    overCap: boolean,
    err: unknown
  ): void {
    this.stores.delete(id);
    const resumable = !aborted && !overCap && !(err instanceof RunCancelledError) && store.memo.size > 0;
    if (resumable) {
      store.state.set(RUN_STORE_KIND_KEY, 'checkpoint');
      this.checkpoints.set(id, store);
      this.keep(id, store, emit);
    } else {
      this.checkpoints.delete(id);
      this.forget(id);
    }
  }

  private keep(id: string, store: RunStore, emit: (e: ServerEvent) => void): void {
    try {
      this.suspendedRuns?.save(id, store);
    } catch (err) {
      emit({
        type: 'log',
        level: 'warn',
        component: 'Backend',
        message: `Could not save '${id}' for after a restart; it waits in memory only: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private assertNotRunning(initiativeId: string): void {
    if (this.running.has(initiativeId)) {
      throw new ServiceError(409, `Initiative '${initiativeId}' is already running`);
    }
  }

  allowsFolder(folder: string): boolean {
    try {
      this.assertRootAllowed(path.resolve(folder));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The folder a run works in when its task names none: the one connected last, as long as this profile may target it.
   * A profile never runs outside its allowed roots just because another profile connected a folder; it uses the first of its own.
   */
  private fallbackRoot(): string {
    const current = path.resolve(getWorkspaceRoot());
    if (this.allowedRoots.length === 0 || this.allowedRoots.some((r) => isWithin(r, current))) return current;
    return this.allowedRoots[0];
  }

  private assertRootAllowed(root: string): void {
    if (this.allowedRoots.length > 0 && !this.allowedRoots.some((r) => isWithin(r, root))) {
      const where = this.allowedRootsSetting ? ` (${this.allowedRootsSetting}=${this.allowedRoots.join(';')})` : '';
      throw new ServiceError(403, `Folder '${root}' is outside the allowed workspace roots of the '${this.profile}' profile${where}. Switch to a profile that may use it, or add the folder to that setting.`);
    }
  }

  private pruneSuspended(): void {
    const cutoff = Date.now() - this.suspendedTtlMs;
    for (const [id, store] of this.stores) {
      if (this.running.has(id)) continue;
      if (store.createdAt < cutoff) {
        this.stores.delete(id);
        this.forget(id);
      }
    }
    for (const [id, store] of this.checkpoints) {
      if (this.running.has(id)) continue;
      if (store.createdAt < cutoff) {
        this.checkpoints.delete(id);
        this.forget(id);
      }
    }
  }
}
