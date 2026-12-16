/**
 * Environment platform defaults and timeouts isolated from model graph to prevent circular dependencies.
 */
import { envInt } from '../models/config.js';

// Node-only, browser-safe (Vite replaces process.env and has no loadEnvFile).
try {
  const p: any = typeof process !== 'undefined' ? process : undefined;
  if (p?.versions?.node && typeof p.loadEnvFile === 'function') p.loadEnvFile('.env');
} catch {
  // no .env file: rely on the real environment
}

const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[k] : undefined) || undefined;

/** The tenant the audit events of runs that belong to no tenant are filed under. */
export const PIPELINE_DEFAULT_TENANT_ID = env('PIPELINE_DEFAULT_TENANT_ID') ?? 'enterprise-root';

/** How long the temporary credentials of a Zero Standing Privilege session live. */
export const ZSP_CREDENTIAL_TTL_SECONDS = envInt('ZSP_CREDENTIAL_TTL_SECONDS', 300);

/** What a Claude Code delegation may use, and for how long, when the caller does not say. */
export const CLAUDE_DEFAULT_ALLOWED_TOOLS = env('CLAUDE_DEFAULT_ALLOWED_TOOLS') ?? 'Bash,Read,Edit';
export const CLAUDE_DEFAULT_MAX_TURNS = envInt('CLAUDE_DEFAULT_MAX_TURNS', 5);
export const CLAUDE_DEFAULT_TIMEOUT_MS = envInt('CLAUDE_DEFAULT_TIMEOUT_MS', 120_000);
export const PIPELINE_PLANNER_TIMEOUT_MS = envInt('PIPELINE_PLANNER_TIMEOUT_MS', 120_000);

/** The folder runs use when nothing connects another one. `WORKSPACE` is the older name of `PIPELINE_WORKSPACE`. */
export const WORKSPACE_PATH = env('PIPELINE_WORKSPACE') ?? env('WORKSPACE') ?? './workspace';

export { envInt };
