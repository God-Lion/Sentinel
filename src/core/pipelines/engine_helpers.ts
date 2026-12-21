import { node, type NodeContext } from '@google/adk';
import { renderTree, textOf, type Scope } from './expr.js';
import type { ApprovalDefinition, Step } from './workflow_spec.js';
import type { WorkflowDefinition } from './workflows.js';
import {
  resolveDefinition,
  stateKeys,
  type DefinitionSource,
  type WorkflowHost,
} from './engine_types.js';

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
      payload:
        event.payload === undefined
          ? {}
          : renderTree(event.payload, { run: { id: runId }, brief, decision, status }),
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
    return approval.state.brief
      ? { status: approval.statuses.suspended, brief }
      : { status: approval.statuses.suspended };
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
export function assertHostCovers(definition: WorkflowDefinition, host: WorkflowHost): void {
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

export function describeStep(step: Step): string {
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
