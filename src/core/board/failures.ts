/**
 * Telling a run that failed because the model provider was unavailable from one that failed because of the work.
 *
 * Autopilot switches itself off after a few failed runs, which is right for work that keeps failing and wrong for a provider
 * that is down for ten minutes: nothing is wrong with the tasks, and nothing a person does to them helps. A provider failure
 * is retried later instead (the task goes back to To Do, Autopilot waits and backs off), and it does not count as a failed run.
 *
 * Pure functions, so the rules are in one place and tested without a server.
 */

/**
 * What a provider says when it is rate limiting, overloaded, down, out of quota or out of balance, or the network between us
 * dropped. The run's error is the agent runner's `"<agent> failed: <provider message>"`, so the provider's words are in it.
 */
const PROVIDER_TROUBLE =
  /\b(402|429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|quota|rate.?limit|too many requests| 402 |insufficient.?balance|credits? (?:are |is )?(?:depleted|exhausted)|payment required|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|network (?:error|timeout)|temporarily unavailable|bad gateway|gateway timeout/i;

/** Local model emitted malformed/truncated JSON or failed schema validation (not a logic bug or provider outage). */
const MODEL_FORMAT_ERROR_RE =
  /MODEL_FORMAT_ERROR|unexpected end of JSON input|unterminated string in JSON|VALIDATION CIRCUIT BREAKER|Tool arguments could not be parsed|Missing required "filePath"|Missing or invalid required "filePath"/i;

/** Missing local dependency, binary, environment variable, or stopped local runtime (distinct from logic bugs). */
const BLOCKED_BY_ENV_RE =
  /BLOCKED_BY_ENV|BLOCKED_BY_ENVIRONMENT|EnvironmentBlockedError|bash was not found|ENOENT.*(?:spawn|git|node|pnpm|npm|docker|python)|Cannot find module|PIPELINE_SANDBOX_IMAGE|not authenticated|GH_TOKEN|EACCES|EPERM/i;

/** Policy / Zero-Trust / capability denial requiring human elevation. */
const POLICY_DENIED_RE =
  /PolicyViolation|Tenant Boundary Violation|Security Violation|not allowed by policy|capability.*denied|needs_human_elevation/i;

/** The agent used up its allowance of model calls: the work looped, which is the task's problem and a retry would loop again. */
const CALL_CAP = /Max number of llm calls/i;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : typeof error === 'string' ? error : String((error as { message?: unknown })?.message ?? ''));

export type FailureCategory =
  | 'BLOCKED_BY_ENV'
  | 'MODEL_FORMAT_ERROR'
  | 'PROVIDER_TRANSIENT'
  | 'POLICY_DENIED'
  | 'CANCELLED'
  | 'BUDGET_EXCEEDED'
  | 'LOGIC_ERROR';

export interface FailureClassification {
  category: FailureCategory;
  retryable: boolean;
  reason: string;
}

/**
 * Classifies a run/tool failure into an explicit operational state so empty diffs, truncated
 * local-SLM JSON (`MODEL_FORMAT_ERROR`), and missing local tooling (`BLOCKED_BY_ENV`) are not
 * misreported as code/logic bugs.
 */
export function classifyRunFailure(error: unknown): FailureClassification {
  const name = (error as { name?: string })?.name;
  const code = (error as { errorCode?: string; code?: string })?.errorCode ?? (error as { code?: string })?.code;
  const message = messageOf(error);

  if (name === 'RunCancelledError') {
    return { category: 'CANCELLED', retryable: false, reason: message || 'Run cancelled' };
  }
  if (name === 'TokenBudgetExceededError' || name === 'CostCapExceededError') {
    return { category: 'BUDGET_EXCEEDED', retryable: false, reason: message || 'Budget exceeded' };
  }
  if (name === 'EnvironmentBlockedError' || code === 'BLOCKED_BY_ENV' || BLOCKED_BY_ENV_RE.test(message)) {
    return { category: 'BLOCKED_BY_ENV', retryable: true, reason: message || 'Blocked by local environment' };
  }
  if (code === 'MODEL_FORMAT_ERROR' || MODEL_FORMAT_ERROR_RE.test(message)) {
    return { category: 'MODEL_FORMAT_ERROR', retryable: true, reason: message || 'Model emitted malformed tool/JSON output' };
  }
  if (name === 'PolicyViolation' || POLICY_DENIED_RE.test(message)) {
    return { category: 'POLICY_DENIED', retryable: false, reason: message || 'Denied by policy' };
  }
  if (isProviderTrouble(error)) {
    return { category: 'PROVIDER_TRANSIENT', retryable: true, reason: message || 'Transient provider failure' };
  }
  return { category: 'LOGIC_ERROR', retryable: false, reason: message || 'Execution failed' };
}

/** True when a run's error is the provider's trouble and not the task's. A stop is never trouble. */
export function isProviderTrouble(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  // A stop is never trouble, and neither is a run that used up its token budget: the task did that, and a retry would again
  if (name === 'RunCancelledError' || name === 'TokenBudgetExceededError' || name === 'CostCapExceededError' || name === 'EnvironmentBlockedError') return false;
  const message = messageOf(error);
  if (MODEL_FORMAT_ERROR_RE.test(message)) return false;
  return PROVIDER_TROUBLE.test(message) && !CALL_CAP.test(message);
}

/** How long to leave the provider alone after this many failures in a row: a minute, doubling, to half an hour. */
export function backoffMs(failuresInARow: number, baseMs = 60_000, capMs = 30 * 60_000): number {
  const n = Math.max(1, Math.floor(failuresInARow));
  return Math.min(capMs, baseMs * 2 ** (n - 1));
}
