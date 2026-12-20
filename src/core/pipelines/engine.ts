/**
 * The workflow engine: runs any workflow definition (`<id>/pipeline.yaml`) against a request.
 *
 * The engine knows the grammar in `workflow_spec.ts` and nothing about what a workflow is for. Everything
 * that touches the outside world (workspace, journal, sessions, telemetry, SLA checks, artifact store) and
 * every domain operation (`call` steps, stage `action`s) comes from a `WorkflowHost`, so a workflow that
 * needs a new capability adds it to the host rather than to the engine.
 *
 * Scope seen by expressions and templates while a flow runs:
 *   request    the request the run was started with
 *   plan       the routing plan (`archetype`, `reasoning`, `stages`, `approval`, rosters, named flags)
 *   stages     output of every stage that ran (or its `bypass` value), by stage id
 *   run        `id`, `startedAt`, `now`, `timestamp`, `tokens`, `durationMs`, `stageMs`
 *   remediation  `{ max }` from the definition
 *   state      the current value of every declared state key, by name
 *   keys       the resolved state key of every declared state name
 *   loop, <as> inside `repeat`; `changes`, `rollback`, `discarded` after the matching steps; `let` values
 */
import { node, Workflow, type NodeContext } from '@google/adk';
import { getRunScope } from '../runtime/run_scope.js';
import { compileExpression, compileTemplate, isTrue, renderTree, textOf, UnknownVariableError, type Scope } from './expr.js';
import { resolveRoute, type RoutePlan } from './router.js';
import type { StageDefinition, Step, ApprovalDefinition, EventDefinition, WorkflowSpec } from './workflow_spec.js';
import type { WorkflowDefinition } from './workflows.js';
import { askStructured, StructuredReplyError, type OutputSchema } from './structured.js';
import { canReuseStageCheckpoint, readCheckpoint, saveStageCheckpoint } from './checkpoint.js';
export { type OutputSchema } from './structured.js';
// Host contract

/** A run's record of the files it changed, so a failed run can be put back. Paths are workspace-relative. */
export interface JournalHandle {
  readonly size: number;
  /** Files too large to track; they cannot be restored. */
  readonly untracked: readonly string[];
  changedPaths(): Promise<string[]>;
  rollback(): Promise<void>;
}

export interface SessionRecord {
  sessionId: string;
  userId: string;
  taskId: string;
  scopes: string[];
  expiresAt: number;
  revoked: boolean;
  createdAt: number;
}

export interface ArtifactDocument {
  id: string;
  title: string;
  content: string;
  tags: string[];
  agent: string;
  summary: string;
}

/** Everything a stage `action` handler gets. */
export interface StageRun {
  ctx: NodeContext;
  definition: WorkflowDefinition;
  stage: StageDefinition;
  host: WorkflowHost;
  /** The run's scope when the stage started (`request`, `plan`, `stages`, ...). */
  scope: Scope;
  /** The stage's rendered prompt variables. */
  vars: Record<string, unknown>;
  /** The stage's rendered `args`, plus anything the step that started it added (`verify` adds `commands`...). */
  args: Record<string, unknown>;
  /** One turn of the stage's agent. Without an argument it renders the stage's prompt template from `vars`. */
  askAgent(prompt?: string): Promise<unknown>;
}

export type ActionHandler = (run: StageRun) => Promise<unknown> | unknown;

export interface OperationContext {
  ctx: NodeContext;
  definition: WorkflowDefinition;
  scope: Scope;
  host: WorkflowHost;
}

/** A `call` step's operation. */
export type OperationHandler = (args: any, cx?: OperationContext) => Promise<unknown> | unknown;

export interface WorkflowHost {
  workspace: {
    /** Binds the run to the folder its request names. */
    bind(root: string): void;
    root(): string;
    /**
     * A briefing on the bound folder (where it is, what is in it, whether the request's target directory exists),
     * put in front of every agent turn so an agent never has to guess its surroundings.
     */
    brief?(targetDirectory?: string): Promise<string> | string;
    /** The folder to work in when the request names `targetDirectory`: the host may correct a guess the bound folder contradicts. */
    resolveTarget?(targetDirectory: string): Promise<string> | string;
  };
  /** True once the operator has stopped the run. The engine checks it before every step. */
  cancelled?(): boolean;
  journal: {
    begin(): JournalHandle;
    end(journal: JournalHandle): void;
  };
  session: {
    create(session: SessionRecord): Promise<unknown> | unknown;
    revoke(session: { taskId: string; sessionId: string }): Promise<unknown> | unknown;
  };
  telemetry: {
    record(event: { runId: string; tenantId: string; eventType: string; payload: unknown }): Promise<unknown> | unknown;
    archive(record: {
      runId: string;
      tenantId: string;
      workflowName: string;
      taskTree: unknown;
      tokenCount: number;
      durationMs: number;
      actorId: string;
      timestamp: string;
    }): Promise<unknown> | unknown;
  };
  sla: {
    verify(persona: string, metrics: Record<string, number>): unknown;
  };
  verification: {
    enabled(): boolean;
    detect(root: string, subDirectory?: string): Promise<string[]>;
  };
  usage: {
    /** Starts counting; the returned function reports the tokens spent since. */
    begin(): () => number;
  };
  artifacts: {
    store(document: ArtifactDocument): Promise<unknown> | unknown;
  };
  /** Shapes a stage's `schema` can name: what its agent must reply with, and how the reply is checked. */
  schemas?: Record<string, OutputSchema>;
  /** Built-in stage behaviours, by `action` name. */
  actions: Partial<Record<NonNullable<StageDefinition['action']>, ActionHandler>>;
  /** Operations `call` steps may invoke, by name. */
  operations: Record<string, OperationHandler>;
}

/** A definition, or a function that finds it when the run starts (so the registry's current copy is always used). */
export type DefinitionSource = WorkflowDefinition | (() => WorkflowDefinition);

const resolveDefinition = (source: DefinitionSource): WorkflowDefinition => (typeof source === 'function' ? source() : source);

// ============================================================================
// Rollback report
// ============================================================================

/** What a failed run's rollback did, so callers can report it (the error itself only says why it failed). */
export interface RollbackReport {
  /** Workspace-relative paths that were reverted. */
  files: string[];
  /** Set when the rollback itself failed and the workspace may be dirty. */
  failure?: string;
}

const rollbackReports = new WeakMap<object, RollbackReport>();

/** The rollback outcome recorded for an error thrown out of `runWorkflow`, if any. */
export function rollbackReportOf(err: unknown): RollbackReport | undefined {
  return err && typeof err === 'object' ? rollbackReports.get(err) : undefined;
}

const rolledBackJournals = new WeakSet<JournalHandle>();

/** Reverts the run's changes and remembers what was reverted against the error being thrown. */
async function rollbackAndReport(journal: JournalHandle, err: unknown): Promise<void> {
  if (rolledBackJournals.has(journal)) return;
  rolledBackJournals.add(journal);
  const report: RollbackReport = { files: [] };
  try {
    report.files = await journal.changedPaths();
    await journal.rollback();
  } catch (rollbackErr: any) {
    // The original error is the one worth surfacing; the rollback failure travels alongside it
    report.failure = rollbackErr?.message ?? String(rollbackErr);
  }
  if (err && typeof err === 'object' && !rollbackReports.has(err)) rollbackReports.set(err, report);
}

// Scope helpers

const messageOf = (err: unknown): string => (err as { message?: string })?.message ?? String(err);

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

/** Renders a stage's prompt variables. Unlike `renderTree`, a variable that renders to `undefined` stays (as empty text). */
export function renderVars(vars: Record<string, unknown>, scope: Scope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(vars)) {
    out[name] = typeof raw === 'string' ? (raw.includes('{{') ? compileTemplate(raw).value(scope) : raw) : renderTree(raw, scope);
  }
  return out;
}

const evaluateIn = (source: string, scope: Scope): unknown => compileExpression(source)(scope);

/** Input of a stage node: the stage's `args` at the top level plus the run's scope and prompt variables. */
export interface StageInput {
  [arg: string]: unknown;
  $scope: Scope;
  $vars: Record<string, unknown>;
}

const INPUT_KEYS = new Set(['$scope', '$vars']);

// One stage turn (runs inside the stage's ADK node)

/**
 * Runs one stage: its action or its agent, then builds the deliverable from `output`. When the turn fails and
 * the stage has a `fallback`, the fallback is the deliverable; otherwise the failure propagates.
 */
export async function runStageTurn(
  ctx: NodeContext,
  definition: WorkflowDefinition,
  host: WorkflowHost,
  stage: StageDefinition,
  input: StageInput
): Promise<unknown> {
  const scope = input.$scope;
  const vars = input.$vars;
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) if (!INPUT_KEYS.has(key)) args[key] = value;

  const schema = stage.schema === undefined ? undefined : host.schemas?.[stage.schema];
  if (stage.schema !== undefined && !schema) {
    throw new Error(`Workflow "${definition.id}" stage "${stage.id}" names the schema "${stage.schema}", which the host does not provide`);
  }

  const askText = async (text: string): Promise<unknown> => (await ctx.runNode(definition.agent(stage.id), text)).output;

  const askAgent = async (prompt?: string): Promise<unknown> => {
    const body = prompt ?? definition.prompt(stage.id, vars);
    // Only the first message of a stage carries it: a repair turn continues the same conversation
    const brief = await workspaceBrief(host, scope);
    const text = brief ? `${brief}

---

${body}` : body;
    if (!schema) return askText(text);
    return askStructured(
      text,
      schema,
      {
        ask: async (next) => textOf(await askText(next)),
        onRepair: async (problems) => {
          try {
            await host.telemetry.record({
              runId: ctx.runId || `${definition.id}-${stage.id}`,
              tenantId: definition.spec.audit?.tenant ?? definition.id,
              eventType: 'STAGE_REPLY_REPAIR',
              payload: { stage: stage.id, problems },
            });
          } catch {
            // Telemetry must not decide whether a stage succeeds
          }
        },
      },
      `Stage "${stage.id}"`
    );
  };

  let output: unknown;
  let reply: unknown;
  try {
    if (stage.action) {
      const action = host.actions[stage.action];
      if (!action) throw new Error(`Workflow "${definition.id}" stage "${stage.id}" needs the "${stage.action}" action, which the host does not provide`);
      reply = await action({ ctx, definition, stage, host, scope, vars, args, askAgent });
    } else {
      reply = await askAgent();
    }
    output = stage.output === undefined ? reply : renderTree(stage.output, { ...scope, reply, vars, args });
  } catch (err) {
    // A stopped run is not a failed stage: its fallback must not turn the stop into a result
    if (err instanceof RunCancelledError || host.cancelled?.()) throw err instanceof RunCancelledError ? err : new RunCancelledError();
    // A reply that never became valid has its own deliverable; a model that failed outright does not get it
    if (err instanceof StructuredReplyError && stage.invalid !== undefined) {
      return renderTree(stage.invalid, { ...scope, error: messageOf(err), vars, args });
    }
    if (stage.fallback === undefined) throw err;
    return renderTree(stage.fallback, { ...scope, error: messageOf(err), vars, args });
  }

  if (stage.artifact !== undefined) {
    try {
      const doc = renderTree(stage.artifact, { ...scope, reply, output, vars, args }) as Partial<ArtifactDocument> & { agent?: string };
      await host.artifacts.store({
        id: String(doc.id ?? ''),
        title: String(doc.title ?? ''),
        content: String(doc.content ?? ''),
        tags: listOf(doc.tags).map(String),
        agent: String(doc.agent ?? stage.agent ?? ''),
        summary: String(doc.summary ?? ''),
      });
    } catch {
      // Best-effort artifact persistence
    }
  }
  return output;
}

/** Thrown out of a run the operator stopped. It rolls the run back like any failure, but no stage `fallback` may absorb it. */
export class RunCancelledError extends Error {
  constructor(message = 'The run was stopped by the operator.') {
    super(message);
    this.name = 'RunCancelledError';
  }
}

/** Default maximum number of stage/branch/reroute/repeat hops a single workflow run may take. */
export const DEFAULT_MAX_HOPS = 100;

/** Thrown when a workflow exceeds its configured hop cap (`max_hops`), preventing runaway branching or loops. */
export class HopCapExceededError extends Error {
  constructor(
    public readonly workflowId: string,
    public readonly maxHops: number,
    public readonly hops: number,
    public readonly lastHop?: string
  ) {
    super(
      `Workflow "${workflowId}" exceeded its hop cap (${hops}/${maxHops})${lastHop ? ` at ${lastHop}` : ''}. Stopping to prevent an infinite loop.`
    );
    this.name = 'HopCapExceededError';
  }
}

/** The host's briefing on the run's workspace, or nothing when the host gives none or cannot build it. */
async function workspaceBrief(host: WorkflowHost, scope: Scope): Promise<string> {
  if (!host.workspace?.brief) return '';
  const target = (scope.request as { targetDirectory?: unknown } | undefined)?.targetDirectory;
  try {
    return String((await host.workspace.brief(typeof target === 'string' ? target : undefined)) ?? '').trim();
  } catch {
    return '';
  }
}

/** An ADK node for one stage. Its name is the stage's `node` (default: the id in PascalCase plus `Node`). */
export function createStageNode(definition: DefinitionSource, host: WorkflowHost, stageId: string) {
  const stage = resolveDefinition(definition).stage(stageId);
  return node(
    async (ctx: NodeContext, input: StageInput) => {
      const def = resolveDefinition(definition);
      return runStageTurn(ctx, def, host, def.stage(stageId), input);
    },
    { name: stage.node }
  );
}

// ============================================================================
// Approval gate
// ============================================================================

function stateKeys(spec: WorkflowSpec, scope: Scope): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [name, template] of Object.entries(spec.state)) {
    try {
      keys[name] = compileTemplate(template).render(scope);
    } catch {
      keys[name] = template;
    }
  }
  return new Proxy(keys, {
    get(target, prop: string | symbol) {
      if (typeof prop !== 'string') return undefined;
      if (prop in target) return target[prop];
      if (prop.includes(':') || prop.includes('{{')) {
        try {
          return compileTemplate(prop).render(scope);
        } catch {
          return prop;
        }
      }
      return `temp:${prop}`;
    },
  });
}

/**
 * Reads a human decision from state and reports what it means: suspended (no decision yet), approved or
 * rejected. Anything else fails closed (or pauses, when the approval says `unknown: pause`).
 */
export async function evaluateApproval(
  ctx: NodeContext,
  definition: WorkflowDefinition,
  host: WorkflowHost,
  approval: ApprovalDefinition,
  runId: string,
  scope?: Scope
): Promise<{ status: string; brief?: unknown }> {
  const spec = definition.spec;
  const mergedScope: Record<string, any> = { run: { id: runId }, ...(scope ?? {}) };
  const keys = stateKeys(spec, mergedScope);
  const briefKey = approval.state.brief ? (keys[approval.state.brief] ?? approval.state.brief) : undefined;
  const brief = approval.state.brief
    ? (mergedScope[approval.state.brief] ?? (briefKey ? ctx.state.get(briefKey) : undefined))
    : undefined;
  if (approval.requireBrief && !brief) throw new Error(`Missing ${approval.label}. Fail closed.`);

  const decisionKey = keys[approval.state.decision] ?? approval.state.decision;
  const decision = ctx.state.get(decisionKey) as unknown;
  const tenantId = spec.audit?.tenant ?? definition.id;

  const announce = async (which: 'suspended' | 'approved' | 'rejected', status: string) => {
    const event = approval.events[which];
    if (!event) return;
    await host.telemetry.record({
      runId: ctx.runId || `approval-gate-${runId}`,
      tenantId,
      eventType: event.type,
      payload: event.payload === undefined ? {} : renderTree(event.payload, { run: { id: runId }, brief, decision, status }),
    });
  };
  const setStatus = async (status: string) => {
    if (approval.state.status) {
      const statusKey = keys[approval.state.status] ?? approval.state.status;
      await ctx.state.set(statusKey, status);
    }
  };
  const suspend = async () => {
    await setStatus(approval.statuses.suspended);
    await announce('suspended', approval.statuses.suspended);
    return approval.state.brief ? { status: approval.statuses.suspended, brief } : { status: approval.statuses.suspended };
  };

  if (!decision) return suspend();
  if (approval.approve.includes(decision)) {
    await setStatus(approval.statuses.approved);
    await announce('approved', approval.statuses.approved);
    return { status: approval.statuses.approved };
  }
  if (approval.reject.includes(decision)) {
    await setStatus(approval.statuses.rejected);
    await announce('rejected', approval.statuses.rejected);
    return { status: approval.statuses.rejected };
  }
  if (approval.unknown === 'pause') return suspend();
  throw new Error(`Invalid ${approval.name} decision: ${textOf(decision)}. Fail closed.`);
}

/**
 * The ADK node for an approval gate that names a `node`. It reads the run id from state (the flow stores it
 * under `state.id`), so it can be re-entered on resume without any input. `find` locates the approval in the
 * definition when the gate runs.
 */
export function createApprovalGateNode(
  definition: DefinitionSource,
  host: WorkflowHost,
  find: (definition: WorkflowDefinition) => ApprovalDefinition
) {
  const approval = find(resolveDefinition(definition));
  if (!approval.node) throw new Error('An approval gate node needs the approval to name a "node"');
  return node(
    async (ctx: NodeContext) => {
      const def = resolveDefinition(definition);
      const current = find(def);
      const idKey = current.state.id ? stateKeys(def.spec, { run: { id: undefined } })[current.state.id] : undefined;
      const runId = idKey ? String(ctx.state.get(idKey) ?? '') : '';
      return evaluateApproval(ctx, def, host, current, runId);
    },
    { name: approval.node, rerunOnResume: true }
  );
}

// Running a flow

interface Finished {
  done: true;
  value: unknown;
}

interface RunState {
  ctx: NodeContext;
  definition: WorkflowDefinition;
  spec: WorkflowSpec;
  host: WorkflowHost;
  plan?: RoutePlan;
  journal?: JournalHandle;
  scope: Scope;
  stageMs: Record<string, number>;
  nodes: Map<string, ReturnType<typeof createStageNode>>;
  gates: Map<ApprovalDefinition, ReturnType<typeof createApprovalGateNode>>;
  tokens: () => number;
  startedAt: number;
  /** Escalations (by position in `routing.escalations`) that have already been applied to the plan. */
  applied: Set<number>;
  /** Number of stage/branch/reroute/repeat transitions executed so far in this run. */
  hops: number;
  /** Maximum hops permitted before throwing `HopCapExceededError` (0 = unlimited). */
  maxHops: number;
}

function recordHop(rs: RunState, label: string): void {
  rs.hops += 1;
  if (rs.maxHops > 0 && rs.hops > rs.maxHops) {
    throw new HopCapExceededError(rs.definition.id, rs.maxHops, rs.hops, label);
  }
}

/** Every step of a flow, including those nested in `if`, `guard`, `repeat` and approval branches. */
export function collectSteps(steps: Step[], into: Step[] = []): Step[] {
  for (const step of steps) {
    into.push(step);
    switch (step.kind) {
      case 'if':
        collectSteps(step.then, into);
        collectSteps(step.otherwise, into);
        break;
      case 'branch':
        for (const c of step.cases) collectSteps(c.steps, into);
        collectSteps(step.defaultSteps, into);
        break;
      case 'guard':
        collectSteps(step.steps, into);
        collectSteps(step.onError, into);
        break;
      case 'repeat':
        collectSteps(step.steps, into);
        break;
      case 'approval':
        collectSteps(step.approval.onSuspended, into);
        collectSteps(step.approval.onRejected, into);
        break;
    }
  }
  return into;
}

/** The approval step of a definition whose gate node is called `nodeName`. */
export function findApproval(definition: WorkflowDefinition, nodeName: string): ApprovalDefinition {
  for (const step of collectSteps(definition.spec.flow ?? [])) {
    if (step.kind === 'approval' && step.approval.node === nodeName) return step.approval;
  }
  throw new Error(`Workflow "${definition.id}" has no approval gate node "${nodeName}"`);
}

/** Everything the flow needs from the host is checked before the first step, so a missing capability fails before any side effect. */
function assertHostCovers(definition: WorkflowDefinition, host: WorkflowHost): void {
  const missing: string[] = [];
  for (const stage of definition.stages.values()) {
    if (stage.action && !host.actions[stage.action]) missing.push(`action "${stage.action}" (stage "${stage.id}")`);
    if (stage.schema !== undefined && !host.schemas?.[stage.schema]) missing.push(`schema "${stage.schema}" (stage "${stage.id}")`);
  }
  for (const step of collectSteps(definition.spec.flow ?? [])) {
    if (step.kind === 'call' && !host.operations[step.op]) missing.push(`operation "${step.op}"`);
  }
  if (missing.length > 0) {
    throw new Error(`Workflow "${definition.id}" needs ${missing.join(', ')}, which the host does not provide`);
  }
  if (!definition.spec.routing && collectSteps(definition.spec.flow ?? []).some((step) => step.kind === 'reroute')) {
    throw new Error(`Workflow "${definition.id}" uses a "reroute" step, which needs a "routing" section`);
  }
}

/**
 * Applies the escalations whose condition now holds. They only ever add to the plan (switch a stage on, require the
 * approval gate), and each applies once, so a run can become more careful as it learns things but never less.
 * `added` lists the stages this call switched on, for a flow that runs them at once.
 */
async function reroute(rs: RunState, eventDef: EventDefinition | undefined): Promise<void> {
  const { spec, definition, scope } = rs;
  const routing = spec.routing;
  const plan = rs.plan;
  if (!routing || !plan) throw new Error(`Workflow "${definition.id}" uses a "reroute" step, which needs a "routing" section`);

  const added: string[] = [];
  const reasons: string[] = [];
  routing.escalations.forEach((escalation, index) => {
    if (rs.applied.has(index) || !isTrue(escalation.when, scope)) return;
    rs.applied.add(index);

    for (const id of escalation.stages) {
      if (plan.stages[id] === true) continue;
      plan.stages[id] = true;
      added.push(id);
      const requires = definition.stage(id).requires;
      if (requires) plan[requires] = true;
    }
    if (escalation.approval) {
      plan.approval = true;
      plan.approvalRaised = true;
      if (routing.approvalFlag) plan[routing.approvalFlag] = true;
    }
    const reason = textOf(renderTree(escalation.reason, scope));
    reasons.push(reason);
    plan.escalations = [...((plan.escalations as unknown[] | undefined) ?? []), { reason, stages: escalation.stages, approval: escalation.approval }];
  });

  scope.added = added;
  if (reasons.length === 0) return;

  plan.activeAgents = [...definition.stages.values()].filter((stage) => plan.stages[stage.id]).map((stage) => stage.label);
  plan.bypassedAgents = [...definition.stages.values()].filter((stage) => !plan.stages[stage.id]).map((stage) => stage.label);
  plan.reasoning = `${plan.reasoning}; escalated: ${reasons.join('; ')}`;
  if (eventDef) await emit(rs, eventDef);
}

function describeStep(step: Step): string {
  switch (step.kind) {
    case 'stage':
      return `stage "${step.stage}"`;
    case 'parallel':
      return `parallel [${step.stages.join(', ')}]`;
    case 'finish':
      return `finish "${step.result}"`;
    case 'call':
      return `call "${step.op}"`;
    default:
      return step.kind;
  }
}

/**
 * Runs the workflow's flow for a request and returns the value of the result the flow finishes with
 * (`undefined` when it ends without one). A failed run rolls back its journal and rethrows.
 */
export async function runWorkflow(
  ctx: NodeContext,
  source: DefinitionSource,
  request: unknown,
  host: WorkflowHost
): Promise<unknown> {
  const definition = resolveDefinition(source);
  const spec = definition.spec;
  if (!spec.flow) throw new Error(`Workflow "${definition.id}" has no "flow" to run`);
  assertHostCovers(definition, host);

  const journal = spec.journal ? host.journal.begin() : undefined;
  try {
    return await execute(ctx, definition, host, request, journal);
  } catch (err) {
    if (journal) await rollbackAndReport(journal, err);
    throw err;
  } finally {
    if (journal) host.journal.end(journal);
  }
}

async function execute(
  ctx: NodeContext,
  definition: WorkflowDefinition,
  host: WorkflowHost,
  request: unknown,
  journal: JournalHandle | undefined
): Promise<unknown> {
  const spec = definition.spec;
  const startedAt = Date.now();
  const tokens = host.usage.begin();
  const requestFields = (request ?? {}) as Record<string, unknown>;
  const runId = spec.requestId ? String(requestFields[spec.requestId] ?? '') : '';

  const stageMs: Record<string, number> = {};
  const scope: Scope = { request, stages: {}, remediation: { max: spec.maxRemediationIterations } };
  const maxHops = spec.maxHops ?? DEFAULT_MAX_HOPS;
  const rs: RunState = {
    ctx,
    definition,
    spec,
    host,
    journal,
    scope,
    stageMs,
    nodes: new Map(),
    gates: new Map(),
    tokens,
    startedAt,
    applied: new Set(),
    hops: 0,
    maxHops,
  };
  Object.defineProperty(scope, 'run', {
    enumerable: true,
    value: {
      id: runId,
      startedAt,
      get now() {
        return Date.now();
      },
      get timestamp() {
        return new Date().toISOString();
      },
      get tokens() {
        return tokens();
      },
      get durationMs() {
        return Date.now() - startedAt;
      },
      get hops() {
        return rs.hops;
      },
      maxHops,
      stageMs,
    },
  });
  const keys = stateKeys(spec, scope);
  scope.keys = keys;
  const stateView: Record<string, unknown> = {};
  for (const name of Object.keys(keys)) Object.defineProperty(stateView, name, { enumerable: true, get: () => ctx.state.get(keys[name]) });
  scope.state = stateView;
  if (spec.routing) scope.patterns = spec.routing.patterns;

  // Names a flow's expressions may rely on before the step that normally sets them has run
  scope.loop = { iteration: 0 };
  scope.added = [];

  if (spec.workspaceRoot) {
    const targetRoot = getRunScope()?.workspaceRoot ?? evaluateIn(spec.workspaceRoot, scope);
    if (typeof targetRoot === 'string' && targetRoot) host.workspace.bind(targetRoot);
    const requested = (request as { targetDirectory?: unknown } | undefined)?.targetDirectory;
    if (host.workspace.resolveTarget && typeof requested === 'string' && requested) {
      try {
        const resolved = await host.workspace.resolveTarget(requested);
        if (resolved && resolved !== requested) scope.request = { ...(request as object), targetDirectory: resolved };
      } catch {
        // keep the request as it came
      }
    }
  }

  if (spec.routing) {
    rs.plan = resolveRoute(definition, request);
    scope.plan = rs.plan;
    const event = spec.routing.event;
    if (event) await emit(rs, event);
  }

  try {
    const outcome = await execSteps(spec.flow!, rs);
    return outcome?.value;
  } catch (err) {
    if (err instanceof UnknownVariableError) {
      throw new Error(`Workflow "${definition.id}": ${err.message}`);
    }
    throw err;
  }
}

async function emit(rs: RunState, event: EventDefinition): Promise<void> {
  await rs.host.telemetry.record({
    runId: rs.ctx.runId || `${rs.definition.id}-${textOf((rs.scope.run as { id: string }).id)}`,
    tenantId: rs.spec.audit?.tenant ?? rs.definition.id,
    eventType: event.type,
    payload: event.payload === undefined ? {} : renderTree(event.payload, rs.scope),
  });
}

async function execSteps(steps: Step[], rs: RunState): Promise<Finished | undefined> {
  for (const step of steps) {
    if (rs.host.cancelled?.()) throw new RunCancelledError();
    if (step.when !== undefined && !isTrue(step.when, rs.scope)) continue;
    let outcome: Finished | undefined;
    try {
      outcome = await execStep(step, rs);
    } catch (err) {
      if (err instanceof UnknownVariableError) {
        throw new Error(`Workflow "${rs.definition.id}" ${describeStep(step)}: ${err.message}`);
      }
      throw err;
    }
    if (outcome) return outcome;
  }
  return undefined;
}

/** A snapshot of the scope that can travel as a node input (the live `run` and `state` views are read out). */
function snapshot(rs: RunState): Scope {
  const run = rs.scope.run as Record<string, unknown>;
  const snapRun = {
    id: run.id,
    startedAt: run.startedAt,
    get now() { return (run.now as number) ?? Date.now(); },
    get timestamp() { return (run.timestamp as string) ?? new Date().toISOString(); },
    get tokens() { return typeof run.tokens === 'number' ? (rs.tokens ? rs.tokens() : run.tokens) : (rs.tokens ? rs.tokens() : 0); },
    get durationMs() { return Date.now() - (run.startedAt as number); },
    stageMs: { ...rs.stageMs },
  };
  return {
    ...rs.scope,
    run: snapRun,
    state: { ...(rs.scope.state as object) },
  };
}

function nodeFor(rs: RunState, stage: StageDefinition) {
  let existing = rs.nodes.get(stage.id);
  if (!existing) {
    existing = createStageNode(rs.definition, rs.host, stage.id);
    rs.nodes.set(stage.id, existing);
  }
  return existing;
}

const stageActive = (rs: RunState, stage: StageDefinition): boolean => (rs.plan ? rs.plan.stages[stage.id] === true : true);

/** Runs one stage (or produces its `bypass` value when the plan leaves it out). `record` stores the deliverable in `stages`. */
async function runStage(rs: RunState, stageId: string, record: boolean, extra: Record<string, unknown> = {}, force = false): Promise<unknown> {
  const stage = rs.definition.stage(stageId);
  const stages = rs.scope.stages as Record<string, unknown>;
  const runId = textOf((rs.scope.run as { id: string }).id);
  const cacheable = canReuseStageCheckpoint(rs.scope, force, record);

  if (!force && !stageActive(rs, stage)) {
    if (!record) return undefined;
    const value = stage.bypass === undefined ? undefined : renderTree(stage.bypass, rs.scope);
    stages[stageId] = value;
    rs.stageMs[stageId] = 0;
    return value;
  }

  const saved = cacheable ? readCheckpoint(rs.ctx, runId, rs.definition.id)?.completedStages[stageId] : undefined;
  if (saved) {
    stages[stageId] = saved.output;
    rs.stageMs[stageId] = saved.durationMs;
    return saved.output;
  }

  recordHop(rs, `stage "${stageId}"`);
  const startedAt = Date.now();
  const vars = renderVars(stage.vars, rs.scope);
  const args = renderTree(stage.args, rs.scope) as Record<string, unknown>;
  const input: StageInput = { ...args, ...extra, $scope: snapshot(rs), $vars: vars };
  const res = await rs.ctx.runNode(nodeFor(rs, stage), input);
  if (record) {
    const durationMs = Date.now() - startedAt;
    stages[stageId] = res.output;
    rs.stageMs[stageId] = durationMs;
    if (cacheable) await saveStageCheckpoint(rs.ctx, runId, rs.definition.id, stageId, res.output, durationMs, (rs.ctx as { __onCheckpoint?: () => void }).__onCheckpoint);
  }
  return res.output;
}

/**
 * Runs one stage outside a flow, from a scope the caller supplies (missing pieces get empty defaults). It is how
 * a single stage is exercised on its own, for example by tests or by an embedder that keeps a stage-shaped API.
 */
export async function runStageOnce(
  ctx: NodeContext,
  source: DefinitionSource,
  host: WorkflowHost,
  stageId: string,
  scope: Scope,
  args: Record<string, unknown> = {}
): Promise<unknown> {
  const definition = resolveDefinition(source);
  const stage = definition.stage(stageId);
  const request = (scope.request ?? {}) as Record<string, unknown>;
  const full: Scope = {
    plan: {},
    stages: {},
    run: { id: definition.spec.requestId ? String(request[definition.spec.requestId] ?? '') : '', stageMs: {} },
    remediation: { max: definition.maxRemediationIterations },
    state: {},
    keys: {},
    ...scope,
  };
  return runStageTurn(ctx, definition, host, stage, { ...args, $scope: full, $vars: renderVars(stage.vars, full) });
}

async function finish(rs: RunState, name: string): Promise<Finished> {
  const result = rs.spec.results.get(name);
  if (!result) throw new Error(`Workflow "${rs.definition.id}" has no result "${name}"`);
  const value = renderTree(result.value, rs.scope);
  if (result.audit) {
    const audit = rs.spec.audit!;
    const runId = rs.ctx.runId || (audit.runId ? compileTemplate(audit.runId).render(rs.scope) : `${rs.definition.id}-${textOf((rs.scope.run as { id: string }).id)}`);
    await rs.host.telemetry.archive({
      runId,
      tenantId: audit.tenant,
      workflowName: audit.workflow,
      taskTree: value,
      tokenCount: rs.tokens(),
      durationMs: Date.now() - rs.startedAt,
      actorId: audit.actor,
      timestamp: new Date().toISOString(),
    });
  }
  return { done: true, value };
}

function requireJournal(rs: RunState, step: Step): JournalHandle {
  if (!rs.journal) throw new Error(`Workflow "${rs.definition.id}" uses a "${step.kind}" step, which needs "journal: true"`);
  return rs.journal;
}

async function execStep(step: Step, rs: RunState): Promise<Finished | undefined> {
  const { scope, ctx, host, spec } = rs;

  switch (step.kind) {
    case 'stage': {
      const output = await runStage(rs, step.stage, step.record);
      if (step.into) scope[step.into] = output;
      return undefined;
    }

    case 'parallel':
      await Promise.all(step.stages.map((id) => runStage(rs, id, step.record)));
      return undefined;

    case 'let':
      for (const [name, value] of Object.entries(step.values)) scope[name] = renderTree(value, scope);
      return undefined;

    case 'set':
      for (const [name, value] of Object.entries(step.values)) {
        await ctx.state.set((scope.keys as Record<string, string>)[name], renderTree(value, scope));
      }
      return undefined;

    case 'if':
      return execSteps(isTrue(step.cond, scope) ? step.then : step.otherwise, rs);

    case 'branch': {
      const matched = step.cases.find((c) => isTrue(c.when, scope));
      recordHop(rs, matched?.label ? `branch "${matched.label}"` : 'branch');
      return execSteps(matched ? matched.steps : step.defaultSteps, rs);
    }

    case 'finish':
      return finish(rs, step.result);

    case 'approval': {
      const approval = step.approval;
      const runId = textOf((scope.run as { id: string }).id);
      let verdict: { status: string };
      if (approval.node) {
        let gate = rs.gates.get(approval);
        if (!gate) {
          gate = createApprovalGateNode(rs.definition, host, (def) => findApproval(def, approval.node!));
          rs.gates.set(approval, gate);
        }
        verdict = (await ctx.runNode(gate)).output as { status: string };
      } else {
        verdict = await evaluateApproval(ctx, rs.definition, host, approval, runId, scope);
      }

      if (verdict.status === approval.statuses.suspended || verdict.status === approval.statuses.rejected) {
        const branch = verdict.status === approval.statuses.suspended ? approval.onSuspended : approval.onRejected;
        const outcome = await execSteps(branch, rs);
        // A run that was not approved never continues, whether or not the branch produced a result
        return outcome ?? { done: true, value: undefined };
      }
      return undefined;
    }

    case 'guard': {
      let session: SessionRecord | undefined;
      if (step.session) {
        const s = step.session;
        const now = Date.now();
        session = {
          sessionId: String(compileTemplate(s.id).render(scope)),
          userId: String(compileTemplate(s.user).render(scope)),
          taskId: String(compileTemplate(s.task).render(scope)),
          scopes: s.scopes,
          expiresAt: now + s.ttlMs,
          revoked: false,
          createdAt: now,
        };
        await host.session.create(session);
      }
      try {
        return await execSteps(step.steps, rs);
      } catch (err) {
        // An unexpected error mid-run must not leave half-applied changes behind
        if (rs.journal) await rollbackAndReport(rs.journal, err);
        try {
          await execSteps(step.onError, rs);
        } catch {
          // The original error is the one worth surfacing
        }
        throw err;
      } finally {
        // Zero Standing Privilege: revoke elevated credentials on BOTH success and failure
        if (session) await host.session.revoke({ taskId: session.taskId, sessionId: session.sessionId });
      }
    }

    case 'repeat': {
      const max = Number(evaluateIn(step.max, scope));
      const carried: Record<string, unknown> = {};
      scope.loop = { iteration: 0 };
      for (let iteration = 1; iteration <= max; iteration++) {
        recordHop(rs, `repeat iteration ${iteration}`);
        scope.loop = { ...carried, iteration };
        if (step.as) scope[step.as] = iteration;
        const outcome = await execSteps(step.steps, rs);
        if (outcome) return outcome;
        if (step.until !== undefined && isTrue(step.until, scope)) break;
        const next: Record<string, unknown> = {};
        for (const [name, expr] of Object.entries(step.carry)) next[name] = evaluateIn(expr, scope);
        Object.assign(carried, next);
      }
      return undefined;
    }

    case 'verify': {
      const stage = rs.definition.stage(step.stage);
      const stages = scope.stages as Record<string, unknown>;
      const blocked = listOf(evaluateIn(step.blocked, scope));
      if (blocked.length > 0) {
        // Mutations were refused before any write, so there is nothing to verify
        stages[stage.id] = null;
        return undefined;
      }

      let commands = listOf(evaluateIn(step.commands, scope)).map(String);
      const subDirectory = step.subDirectory === undefined ? undefined : evaluateIn(step.subDirectory, scope);
      const touched = listOf(scope.changes);
      let detected = false;
      if (commands.length === 0 && host.verification.enabled() && touched.length > 0) {
        const auto = await host.verification.detect(host.workspace.root(), typeof subDirectory === 'string' ? subDirectory : undefined);
        if (auto.length > 0) {
          commands = auto;
          detected = true;
        }
      }

      const active = stageActive(rs, stage);
      if (active || detected) {
        await runStage(rs, stage.id, true, { commands, commandsOnly: !active, subDirectory }, true);
      } else {
        stages[stage.id] = stage.bypass === undefined ? undefined : renderTree(stage.bypass, scope);
        rs.stageMs[stage.id] = 0;
      }
      return undefined;
    }

    case 'track_changes': {
      const journal = requireJournal(rs, step);
      const declared = step.from === undefined ? [] : listOf(evaluateIn(step.from, scope)).map(String);
      scope.changes = [...new Set([...declared, ...(await journal.changedPaths())])];
      return undefined;
    }

    case 'rollback': {
      const journal = requireJournal(rs, step);
      let files: string[] = [];
      let state = step.states.rolledBack;
      let note: string;
      try {
        const changed = await journal.changedPaths();
        await journal.rollback();
        files = changed;
        if (files.length === 0) {
          state = step.states.failed;
          note = 'No changes had been applied, so there was nothing to roll back.';
        } else {
          note = `${files.length} file(s) reverted.`;
        }
      } catch (err) {
        // A partial rollback leaves the workspace dirty, so surface it as a hard failure
        state = step.states.failed;
        note = `ROLLBACK FAILED, manual cleanup required: ${messageOf(err)}`;
      }
      if (step.codeAgentNote && isTrue(step.codeAgentNote, scope)) {
        note += ' Rollback covers files inside the Claude Code working directory only; changes its tools made elsewhere are not tracked.';
      }
      if (journal.untracked.length > 0) {
        note += ` ${journal.untracked.length} file(s) over the size limit could not be tracked or restored.`;
      }
      scope.rollback = { state, files, note };
      return undefined;
    }

    case 'discard_changes': {
      const journal = requireJournal(rs, step);
      scope.discarded = [];
      if (journal.size === 0) return undefined;
      const changed = await journal.changedPaths();
      await journal.rollback();
      scope.discarded = changed;
      if (changed.length > 0 && step.event) await emit(rs, step.event);
      return undefined;
    }

    case 'sla': {
      const metrics: Record<string, number> = {};
      for (const [name, expr] of Object.entries(step.metrics)) metrics[name] = Number(evaluateIn(expr, scope));
      host.sla.verify(step.persona, metrics);
      return undefined;
    }

    case 'reroute':
      recordHop(rs, 'reroute');
      await reroute(rs, step.event);
      return undefined;

    case 'call': {
      const operation = host.operations[step.op];
      const cx: OperationContext = { ctx, definition: rs.definition, scope, host };
      const once = async (item?: unknown) =>
        operation(renderTree(step.args, item === undefined ? scope : { ...scope, item }), cx);
      let value: unknown;
      if (step.forEach) {
        value = [];
        for (const item of listOf(evaluateIn(step.forEach, scope))) (value as unknown[]).push(await once(item));
      } else {
        value = await once();
      }
      if (step.into) scope[step.into] = value;
      return undefined;
    }
  }
}

// ADK wiring

/** The ADK node that runs a whole workflow; it re-enters cleanly when a human decision resumes the run. */
export function createOrchestratorNode(options: { name: string; definition: DefinitionSource; host: WorkflowHost }) {
  return node(
    async (ctx: NodeContext, request: unknown) => runWorkflow(ctx, options.definition, request, options.host),
    { name: options.name, rerunOnResume: true }
  );
}

/** An ADK `Workflow` whose single edge runs the orchestrator node. */
export function createAdkWorkflow(name: string, orchestrator: ReturnType<typeof createOrchestratorNode>) {
  return new Workflow({ name, edges: [['START', orchestrator]] });
}
