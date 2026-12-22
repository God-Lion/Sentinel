/** ADK only accepts plain tool objects; callable Proxies must be unwrapped before use in an LlmAgent. */
import { FunctionTool } from '@google/adk';
import {
  checkToolLoopBreaker,
  getCachedToolOutcome,
  recordToolOutcomeForLoopGuard,
  recordToolValidationFailure,
  resetToolValidationFailures,
} from './run_guards.js';
import { repairAndValidateToolInput } from './tool_validation.js';

export const unwrapTool = (t: any) => (typeof t === 'function' && t.__rawTool ? t.__rawTool : t);

export function makeCallableTool<T extends FunctionTool>(tool: T): T & ((input: any) => Promise<any>) {
  const rawExecute = (tool as any).execute.bind(tool);
  const runWithLoopGuard = async (input: any) => {
    const toolName = String((tool as any).name ?? '');
    const refusal = checkToolLoopBreaker(toolName, input);
    if (refusal) {
      const cached = getCachedToolOutcome(toolName, input);
      if (cached) {
        return {
          status: 'CACHED',
          cached: true,
          reason: 'already_executed',
          toolName,
          outputHash: cached.outputHash,
          cachedResult: cached.output,
          note: refusal,
        };
      }
      return { status: 'BLOCKED', error: refusal };
    }

    const validated = repairAndValidateToolInput(toolName, input, (tool as any).parameters);
    if (!validated.ok) {
      const breaker = recordToolValidationFailure(toolName, validated.errors);
      const isWriteFile = toolName === 'write_workspace_file';
      return {
        status: breaker.tripped ? 'BLOCKED' : 'ERROR',
        errorCode: 'MODEL_FORMAT_ERROR',
        validationFailed: true,
        quarantined: breaker.tripped,
        circuitTripped: breaker.tripped,
        failoverRecommended: breaker.failoverRecommended,
        ...(isWriteFile && {
          chunkedWriteFallback: true,
          suggestedAction:
            'Emit "filePath" FIRST before "content" and break large file writes into smaller chunked modules or targeted edits.',
        }),
        error: breaker.message,
      };
    }

    const result = await rawExecute(validated.data);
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
  // Patch the underlying FunctionTool.execute so ADK invocations via unwrapTool(t) also pass
  // through the exact same validation, single-shot repair, and loop-breaker gate.
  (tool as any).execute = runWithLoopGuard;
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
