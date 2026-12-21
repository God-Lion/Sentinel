import type { StepHandler } from '../step_registry.js';
import type { Step } from '../workflow_spec.js';

type StageStep = Extract<Step, { kind: 'stage' }>;
type ParallelStep = Extract<Step, { kind: 'parallel' }>;

export const stageStepHandler: StepHandler<StageStep> = {
  kind: 'stage',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, stageRef, isUsableName } = cx;
    allow('record', 'into');
    if (step.into !== undefined && !isUsableName(step.into)) {
      fail(`${where}.into is not a usable name`);
    }
    return {
      ...base,
      kind: 'stage',
      stage: stageRef(step.stage, where),
      record: step.record !== false,
      into: step.into,
    };
  },
  async exec(step, ec) {
    const output = await ec.runStage(step.stage, step.record);
    if (step.into) ec.scope[step.into] = output;
    return undefined;
  },
};

export const parallelStepHandler: StepHandler<ParallelStep> = {
  kind: 'parallel',
  parse(_raw, cx) {
    const { step, where, base, allow, fail, stageRef } = cx;
    allow('record');
    if (!Array.isArray(step.parallel) || step.parallel.length === 0) {
      fail(`${where}.parallel must be a non-empty list of stage ids`);
    }
    return {
      ...base,
      kind: 'parallel',
      stages: step.parallel.map((s: unknown) => stageRef(s, `${where}.parallel`)),
      record: step.record !== false,
    };
  },
  async exec(step, ec) {
    await Promise.all(step.stages.map((id) => ec.runStage(id, step.record)));
    return undefined;
  },
};
