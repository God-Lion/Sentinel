/** ADK only accepts plain tool objects; callable Proxies must be unwrapped before use in an LlmAgent. */
import { FunctionTool } from '@google/adk';
import {
  checkToolLoopBreaker,
  recordToolOutcomeForLoopGuard,
  recordToolValidationFailure,
  resetToolValidationFailures,
} from './run_guards.js';
import { repairAndValidateToolInput } from './tool_validation.js';

export const unwrapTool = (t: any) => (typeof t === 'function' && t.__rawTool ? t.__rawTool : t);

export function makeCallableTool<T extends FunctionTool>(tool: T): T & ((input: any) => Promise<any>) {
  const runWithLoopGuard = async (input: any) => {
    const toolName = String((tool as any).name ?? '');
    const refusal = checkToolLoopBreaker(toolName, input);
    if (refusal) {
      return { status: 'BLOCKED', error: refusal };
    }

    const validated = repairAndValidateToolInput(toolName, input, (tool as any).parameters);
    if (!validated.ok) {
      const breaker = recordToolValidationFailure(toolName, validated.errors);
      return {
        status: breaker.tripped ? 'BLOCKED' : 'ERROR',
        validationFailed: true,
        circuitTripped: breaker.tripped,
        failoverRecommended: breaker.failoverRecommended,
        error: breaker.message,
      };
    }

    const result = await (tool as any).execute(validated.data);
    const isError =
      result &&
      typeof result === 'object' &&
      /^(error|failed|failure|blocked|denied|rejected)/i.test(String((result as any).status ?? ''));
    if (!isError) {
      resetToolValidationFailures(toolName);
    }
    recordToolOutcomeForLoopGuard(toolName, validated.data, result);
    return result;
  };
  const callable = function (input: any) {
    return runWithLoopGuard(input);
  };
  return new Proxy(callable as any, {
    get(target, prop, receiver) {
      if (prop === '__rawTool') return tool;
      if (prop in tool) {
        const val = (tool as any)[prop];
        return typeof val === 'function' ? val.bind(tool) : val;
      }
      return (target as any)[prop];
    },
    apply(target, thisArg, argArray) {
      return runWithLoopGuard(argArray[0]);
    },
  });
}
