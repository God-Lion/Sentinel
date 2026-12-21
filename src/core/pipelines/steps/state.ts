import { renderTree } from '../expr.js';
import type { StepHandler } from '../step_registry.js';
import type { Step } from '../workflow_spec.js';

type LetStep = Extract<Step, { kind: 'let' }>;
type SetStep = Extract<Step, { kind: 'set' }>;
type FinishStep = Extract<Step, { kind: 'finish' }>;

export const letStepHandler: StepHandler<LetStep> = {
  kind: 'let',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, mapOf, tree, isUsableName } = cx;
    allow();
    const values = mapOf(step.let, `${where}.let`);
    for (const name of Object.keys(values)) {
      if (!isUsableName(name)) fail(`${where}.let name "${name}" is not allowed`);
      tree(values[name], `${where}.let.${name}`);
    }
    return { ...base, kind: 'let', values };
  },
  async exec(step, ec) {
    for (const [name, value] of Object.entries(step.values)) {
      ec.scope[name] = renderTree(value, ec.scope);
    }
    return undefined;
  },
};

export const setStepHandler: StepHandler<SetStep> = {
  kind: 'set',
  parse(_raw, cx) {
    const { step, where, base, allow, mapOf, stateRef, tree } = cx;
    allow();
    const values = mapOf(step.set, `${where}.set`);
    for (const name of Object.keys(values)) {
      stateRef(name, `${where}.set`);
      tree(values[name], `${where}.set.${name}`);
    }
    return { ...base, kind: 'set', values };
  },
  async exec(step, ec) {
    const keys = ec.scope.keys as Record<string, string>;
    for (const [name, value] of Object.entries(step.values)) {
      await ec.ctx.state.set(keys[name], renderTree(value, ec.scope));
    }
    return undefined;
  },
};

export const finishStepHandler: StepHandler<FinishStep> = {
  kind: 'finish',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, resultNames } = cx;
    allow();
    if (typeof step.finish !== 'string' || !resultNames.has(step.finish)) {
      fail(
        `${where}.finish names result "${String(step.finish)}", which is not defined under "results" (have: ${[...resultNames].join(', ')})`
      );
    }
    return { ...base, kind: 'finish', result: step.finish };
  },
  async exec(step, ec) {
    return ec.finish(step.result);
  },
};
