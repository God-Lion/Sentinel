import { renderTree } from '../expr.js';
import { evaluateIn, listOf, type OperationContext } from '../engine_types.js';
import type { StepHandler } from '../step_registry.js';
import type { Step } from '../workflow_spec.js';

type SlaStep = Extract<Step, { kind: 'sla' }>;
type RerouteStep = Extract<Step, { kind: 'reroute' }>;
type CallStep = Extract<Step, { kind: 'call' }>;

export const slaStepHandler: StepHandler<SlaStep> = {
  kind: 'sla',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, mapOf, onlyKeys, expression } = cx;
    allow();
    const s = mapOf(step.sla, `${where}.sla`);
    onlyKeys(s, ['persona', 'metrics'], `${where}.sla`);
    if (typeof s.persona !== 'string' || !s.persona) fail(`${where}.sla needs a "persona"`);
    const metrics: Record<string, string> = {};
    for (const [name, expr] of Object.entries(mapOf(s.metrics, `${where}.sla.metrics`))) {
      metrics[name] = expression(expr, `${where}.sla.metrics.${name}`);
    }
    return { ...base, kind: 'sla', persona: s.persona, metrics };
  },
  async exec(step, ec) {
    const metrics: Record<string, number> = {};
    for (const [name, expr] of Object.entries(step.metrics)) {
      metrics[name] = Number(evaluateIn(expr, ec.scope));
    }
    ec.host.sla.verify(step.persona, metrics);
    return undefined;
  },
};

export const rerouteStepHandler: StepHandler<RerouteStep> = {
  kind: 'reroute',
  parse(_raw, cx) {
    const { step, where, base, allow, mapOf, onlyKeys, event } = cx;
    allow();
    const r = mapOf(step.reroute ?? {}, `${where}.reroute`);
    onlyKeys(r, ['event'], `${where}.reroute`);
    return { ...base, kind: 'reroute', event: event(r.event, `${where}.reroute.event`) };
  },
  async exec(step, ec) {
    ec.recordHop('reroute');
    await ec.reroute(step.event);
    return undefined;
  },
};

export const callStepHandler: StepHandler<CallStep> = {
  kind: 'call',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, mapOf, tree, expression, isUsableName } = cx;
    allow('with', 'into', 'for_each');
    if (typeof step.call !== 'string' || !step.call) fail(`${where}.call must name an operation`);
    const args = mapOf(step.with, `${where}.with`);
    tree(args, `${where}.with`);
    if (step.into !== undefined && !isUsableName(step.into)) {
      fail(`${where}.into is not a usable name`);
    }
    return {
      ...base,
      kind: 'call',
      op: step.call,
      args,
      into: step.into,
      forEach: step.for_each === undefined ? undefined : expression(step.for_each, `${where}.for_each`),
    };
  },
  async exec(step, ec) {
    const operation = ec.host.operations[step.op];
    const cx: OperationContext = { ctx: ec.ctx, definition: ec.definition, scope: ec.scope, host: ec.host };
    const once = async (item?: unknown) =>
      operation(renderTree(step.args, item === undefined ? ec.scope : { ...ec.scope, item }), cx);
    let value: unknown;
    if (step.forEach) {
      value = [];
      for (const item of listOf(evaluateIn(step.forEach, ec.scope))) {
        (value as unknown[]).push(await once(item));
      }
    } else {
      value = await once();
    }
    if (step.into) ec.scope[step.into] = value;
    return undefined;
  },
};
