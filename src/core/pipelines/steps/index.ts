import { defaultStepRegistry, type StepHandler } from '../step_registry.js';
import { approvalStepHandler } from './approval.js';
import { branchStepHandler, guardStepHandler, ifStepHandler, repeatStepHandler } from './control.js';
import { callStepHandler, rerouteStepHandler, slaStepHandler } from './ops.js';
import { parallelStepHandler, stageStepHandler } from './stage.js';
import { finishStepHandler, letStepHandler, setStepHandler } from './state.js';
import {
  discardChangesStepHandler,
  rollbackStepHandler,
  trackChangesStepHandler,
  verifyStepHandler,
} from './workspace.js';

export const BUILTIN_STEP_HANDLERS: readonly StepHandler<any, any>[] = [
  stageStepHandler,
  parallelStepHandler,
  letStepHandler,
  setStepHandler,
  ifStepHandler,
  branchStepHandler,
  finishStepHandler,
  approvalStepHandler,
  guardStepHandler,
  repeatStepHandler,
  verifyStepHandler,
  trackChangesStepHandler,
  rollbackStepHandler,
  discardChangesStepHandler,
  slaStepHandler,
  callStepHandler,
  rerouteStepHandler,
];

let builtinsRegistered = false;

/** Ensures all built-in step handlers are registered on `defaultStepRegistry` (idempotent). */
export function ensureBuiltinStepsRegistered(): void {
  if (builtinsRegistered) return;
  builtinsRegistered = true;
  for (const handler of BUILTIN_STEP_HANDLERS) {
    if (!defaultStepRegistry.has(handler.kind)) {
      defaultStepRegistry.register(handler);
    }
  }
}

ensureBuiltinStepsRegistered();
