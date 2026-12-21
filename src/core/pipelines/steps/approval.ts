import { textOf } from '../expr.js';
import { createApprovalGateNode, evaluateApproval, findApproval } from '../engine_helpers.js';
import type { StepHandler } from '../step_registry.js';
import type { Step } from '../workflow_spec.js';

type ApprovalStep = Extract<Step, { kind: 'approval' }>;

export const approvalStepHandler: StepHandler<ApprovalStep> = {
  kind: 'approval',
  parse(_raw, cx) {
    const { step, where, base, allow, parseApproval } = cx;
    allow();
    return { ...base, kind: 'approval', approval: parseApproval(step.approval, `${where}.approval`) };
  },
  async exec(step, ec) {
    const { scope, ctx, host, definition, gates } = ec;
    const approval = step.approval;
    const runId = textOf((scope.run as { id: string }).id);
    let verdict: { status: string };
    if (approval.node) {
      let gate = gates.get(approval);
      if (!gate) {
        gate = createApprovalGateNode(definition, host, (def) => findApproval(def, approval.node!));
        gates.set(approval, gate);
      }
      verdict = (await ctx.runNode(gate)).output as { status: string };
    } else {
      verdict = await evaluateApproval(ctx, definition, host, approval, runId, scope);
    }

    if (verdict.status === approval.statuses.suspended || verdict.status === approval.statuses.rejected) {
      const branch = verdict.status === approval.statuses.suspended ? approval.onSuspended : approval.onRejected;
      const outcome = await ec.execSteps(branch);
      return outcome ?? { done: true, value: undefined };
    }
    return undefined;
  },
};
