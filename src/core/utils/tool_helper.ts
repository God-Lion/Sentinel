/**
 * Helper to invoke FunctionTool instances with strongly typed parameters.
 */

import { FunctionTool, Context } from '@google/adk';

export async function invokeTool<
  TParams extends Record<string, unknown> = Record<string, unknown>,
  TResult = any
>(
  tool: FunctionTool<any>,
  args: TParams,
  toolContext?: Context
): Promise<TResult> {
  if (typeof (tool as any).execute === 'function') {
    return await (tool as any).execute(args, toolContext);
  }
  return (await tool.runAsync({ args, toolContext: toolContext! })) as TResult;
}
