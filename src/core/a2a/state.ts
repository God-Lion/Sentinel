/**
 * The runtime the assistant's tools use, held apart from the code that builds it. The tools are loaded by every profile's agent
 * library, and the runtime reaches the profile loader; keeping this one variable in its own module keeps those two from importing each other.
 */
import type { A2ARuntime } from './runtime.js';

let current: A2ARuntime | undefined;

/** Installs (or, with `undefined`, removes) the runtime the assistant's tools use. */
export function useA2ARuntime(runtime: A2ARuntime | undefined): void {
  current = runtime;
}

export function getA2ARuntime(): A2ARuntime | undefined {
  return current;
}
