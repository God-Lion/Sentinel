/** ADK only accepts plain tool objects; callable Proxies must be unwrapped before use in an LlmAgent. */
import { FunctionTool } from '@google/adk';

export const unwrapTool = (t: any) => (typeof t === 'function' && t.__rawTool ? t.__rawTool : t);

export function makeCallableTool<T extends FunctionTool>(tool: T): T & ((input: any) => Promise<any>) {
  const callable = function (input: any) {
    return (tool as any).execute(input);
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
      return (tool as any).execute(argArray[0]);
    },
  });
}
