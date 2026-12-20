/**
 * Per-run isolation for state that used to be process-wide: the sandbox root, the repo path, the
 * change journal, the workspace-root guard and the token meter.
 *
 * Code running inside `runInScope` sees (and mutates) only its own scope, so several initiatives
 * can execute concurrently against different folders. Outside any scope every accessor falls back
 * to the process-level default, which keeps scripts and tests that never open a scope unchanged.
 *
 * The scope is carried by AsyncLocalStorage, so it follows `await`s, timers and async generators,
 * including the tool calls an LLM agent makes mid-run.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkspaceJournal } from './workspace_journal.js';
import type { UsageMeter } from '../telemetry/usage_meter.js';
import type { TrustTier } from '../security/trust_tiers.js';
import type { EditScopeManifest } from './edit_scope.js';
import type { PreGateRollbackOptions } from './pregate_guard.js';
import type { ProfilePolicyOverlay } from './profile_policy.js';

export interface RunScope {
  /** The tenant this run executes within, for strict data isolation. */
  tenantId?: string;
  /** The initiative this run executes, so what it produces (artifacts) can be linked back to its Board task. */
  initiativeId?: string;
  /** Aborted when the operator stops the run: agent turns, child processes and the engine all stop at it. */
  signal?: AbortSignal;
  /** No person is watching this run (Autopilot or a schedule started it): checks that a person would otherwise make by eye run by default. */
  unattended?: boolean;
  workspaceRoot?: string;
  repoPath?: string;
  journal?: WorkspaceJournal | null;
  usage?: UsageMeter;
  /** Most tokens this run may use (prompt and completion, over every model call). Reaching it stops the run, see `recordModelUsage`. */
  tokenLimit?: number;
  /** Set when the limit stopped the run, with what it used. */
  budgetExceeded?: { limit: number; used: number };
  /** The most this run may cost in dollars, counted the way the board books it (priced providers by their price, the rest at the flat rate). Reaching it stops the run. */
  costLimit?: { usd: number; flatUsdPerMTok: number };
  /** Set when the cost limit stopped the run, with what it had cost. */
  costExceeded?: { limitUsd: number; usedUsd: number };
  /** Stops the run: what the limit calls when it is reached. */
  abort?: () => void;
  /** Consulted before the sandbox is repointed at another folder. */
  rootGuard?: ((resolvedRoot: string) => boolean) | null;
  /** Folders the agents of this run may read but not change: the profiles that define them. */
  protectedPaths?: string[];
  /** The calls to outside services the owner approved in this run (`actionKey` of each), the only `act` calls the MCP bridge runs. */
  approvedActions?: Set<string>;
  /** Where this run first read text the owner did not write (a web page, a search result, an email): set by `markUntrusted`, never cleared. */
  untrusted?: string;
  /** Dynamic model provider override for this run scope (e.g. from evaluateModelTier pre-flight gate). */
  providerOverride?: string;
  /** Monotonic fencing epoch for this run, preventing stale workers from overwriting newer board/sync state. */
  runEpoch?: number;
  /** Lease identifier (`<name>:<epoch>:<owner>`) associated with this run, if launched under a fenced lease. */
  leaseId?: string;
  /** Explicit ingress trust tier determining the fail-closed capability ceiling for this run. */
  trustTier?: TrustTier;
  /** Optional per-run scoped edit manifest restricting which files/symbols write tools may mutate. */
  editScope?: EditScopeManifest;
  /**
   * Pre-gate per-write syntax/validator rollback + redacted `repro_bundle` emission.
   * Enabled when `true`, an options object, or automatically for runs with `initiativeId` unless `false`.
   */
  preGateRollback?: boolean | PreGateRollbackOptions;
  /** Resolved domain policy overlay for the active profile (`engineering`, `accounting`, `hr`, `governance`, `general`). */
  profilePolicy?: ProfilePolicyOverlay;
}

const storage = new AsyncLocalStorage<RunScope>();

export function runInScope<T>(scope: RunScope, fn: () => T): T {
  return storage.run(scope, fn);
}

export function getRunScope(): RunScope | undefined {
  return storage.getStore();
}

/**
 * Notes that the run in progress has read text the owner did not write. From then on, nothing it asks of the physical world goes ahead
 * by itself (`home/actuator.ts`): an instruction hidden in a web page or an email must not be able to move anything.
 */
export function markUntrusted(source: string): void {
  const scope = storage.getStore();
  if (scope && !scope.untrusted) scope.untrusted = source;
}
