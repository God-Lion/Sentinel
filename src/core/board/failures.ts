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
  /\b(402|429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|quota|rate.?limit|too many requests|402|insufficient.?balance|credits? (?:are |is )?(?:depleted|exhausted)|payment required|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|network (?:error|timeout)|temporarily unavailable|bad gateway|gateway timeout/i;

/** The agent used up its allowance of model calls: the work looped, which is the task's problem and a retry would loop again. */
const CALL_CAP = /Max number of llm calls/i;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : typeof error === 'string' ? error : String((error as { message?: unknown })?.message ?? ''));

/** True when a run's error is the provider's trouble and not the task's. A stop is never trouble. */
export function isProviderTrouble(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  // A stop is never trouble, and neither is a run that used up its token budget: the task did that, and a retry would again
  if (name === 'RunCancelledError' || name === 'TokenBudgetExceededError' || name === 'CostCapExceededError') return false;
  const message = messageOf(error);
  return PROVIDER_TROUBLE.test(message) && !CALL_CAP.test(message);
}

/** How long to leave the provider alone after this many failures in a row: a minute, doubling, to half an hour. */
export function backoffMs(failuresInARow: number, baseMs = 60_000, capMs = 30 * 60_000): number {
  const n = Math.max(1, Math.floor(failuresInARow));
  return Math.min(capMs, baseMs * 2 ** (n - 1));
}
