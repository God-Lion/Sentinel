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
import { compileTemplate, isTrue, renderTree, textOf, UnknownVariableError, type Scope } from './expr.js';
import { resolveRoute, type RoutePlan } from './router.js';
import type { StageDefinition, Step, ApprovalDefinition, EventDefinition, WorkflowSpec } from './workflow_spec.js';
import type { WorkflowDefinition } from './workflows.js';
import { askStructured, StructuredReplyError } from './structured.js';
import { canReuseStageCheckpoint, readCheckpoint, saveStageCheckpoint } from './checkpoint.js';
import {
  DEFAULT_MAX_HOPS,
  HopCapExceededError,
  INPUT_KEYS,
  RunCancelledError,
  evaluateIn,
  listOf,
  messageOf,
  renderVars,
  resolveDefinition,
  rollbackAndReport,
  rollbackReportOf,
  stateKeys,
  type ActionHandler,
  type ArtifactDocument,
  type DefinitionSource,
  type JournalHandle,
  type OperationContext,
  type OperationHandler,
  type RollbackReport,
  type SessionRecord,
  type StageInput,
  type StageRun,
  type WorkflowHost,
} from './engine_types.js';
import {
  assertHostCovers,
  collectSteps,
  createApprovalGateNode,
  describeStep,
  evaluateApproval,
  findApproval,
} from './engine_helpers.js';

export { type OutputSchema } from './structured.js';
export {
  DEFAULT_MAX_HOPS,
  HopCapExceededError,
  RunCancelledError,
  renderVars,
  rollbackReportOf,
  type ActionHandler,
  type ArtifactDocument,
  type DefinitionSource,
  type JournalHandle,
  type OperationContext,
  type OperationHandler,
  type RollbackReport,
  type SessionRecord,
  type StageInput,
  type StageRun,
  type WorkflowHost,
};
export { collectSteps, createApprovalGateNode, evaluateApproval, findApproval };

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
