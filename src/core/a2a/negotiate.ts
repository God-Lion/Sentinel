/**
 * Receiving a reply from a peer that writes A2A messages itself (a model asked to answer in the wire format, a remote agent): read it,
 * and when it is malformed, tell the sender exactly what is wrong and ask for a corrected one, a few times; then fall back to another
 * peer if there is one, and otherwise report a failure. A model that gets a field wrong once usually gets it right when told which.
 *
 * Every correction and fallback is written to the audit log as a negotiation failure, so how often a peer needs correcting can be read
 * back (and judged) later.
 */
import type { AuditSink } from './audit.js';
import { parseA2AMessage, replyFailure, type A2AMessage } from './types.js';

export const DEFAULT_MAX_CORRECTIONS = 2;

/** What to say to a peer whose message was refused. */
export function formatCorrection(issues: readonly string[]): string {
  return [
    'Your A2A message is invalid; please correct it and send the whole message again, as JSON only.',
    ...issues.map((i) => `- ${i}`),
  ].join('\n');
}

export interface ReceiveOptions {
  /** Asks the sender for a corrected message: gets the correction text and what it sent. Absent: no corrections are asked for. */
  correct?: (correction: string, previous: unknown) => Promise<unknown>;
  maxCorrections?: number;
  /** Another way to get an answer when the sender cannot produce a valid one. */
  fallback?: () => Promise<A2AMessage>;
  audit?: AuditSink;
  /** Who sent the messages being read, for the audit log. */
  peer: string;
}

/**
 * The valid reply to `task` in `first`, or what to do when there is none. Never throws: when no valid reply can be had, the result is
 * an `error` message with code `invalid_message` (retryable: another try may produce a valid one).
 */
export async function receiveMessage(task: A2AMessage, first: unknown, options: ReceiveOptions): Promise<A2AMessage> {
  const max = options.maxCorrections ?? DEFAULT_MAX_CORRECTIONS;
  const note = (reason: string, detail: Record<string, unknown>) =>
    options.audit?.record({ trace_id: task.trace_id, task_id: task.task_id, kind: 'negotiation_failure', actor: 'assistant', target: options.peer, reason, detail });

  let raw = first;
  let lastIssues: string[] = [];
  for (let attempt = 0; attempt <= max; attempt++) {
    const parsed = parseA2AMessage(raw);
    const issues = parsed.ok ? repliesTo(task, parsed.message) : parsed.issues;
    if (parsed.ok && issues.length === 0) return parsed.message;

    lastIssues = issues;
    note(`malformed reply from ${options.peer}`, { attempt: attempt + 1, issues: issues.slice(0, 8) });
    if (attempt === max || !options.correct) break;
    try {
      raw = await options.correct(formatCorrection(issues), raw);
    } catch (err) {
      lastIssues = [`could not get a correction: ${err instanceof Error ? err.message : String(err)}`];
      break;
    }
  }

  if (options.fallback) {
    note('using the fallback', { after_issues: lastIssues.slice(0, 8) });
    try {
      return await options.fallback();
    } catch (err) {
      lastIssues = [...lastIssues, `the fallback failed: ${err instanceof Error ? err.message : String(err)}`];
    }
  }
  return replyFailure(task, 'invalid_message', `${options.peer} did not send a valid reply: ${lastIssues.slice(0, 3).join('; ')}`, true);
}

/** A well-formed reply must still be an answer to this task: same task, coming from the one asked, with a reply kind. */
function repliesTo(task: A2AMessage, reply: A2AMessage): string[] {
  const issues: string[] = [];
  if (reply.kind === 'task') issues.push('kind: a reply cannot be a task');
  if (reply.task_id !== task.task_id) issues.push(`task_id: must be "${task.task_id}", the task being answered`);
  if (reply.sender !== task.recipient) issues.push(`sender: must be "${task.recipient}"`);
  if (reply.recipient !== task.sender) issues.push(`recipient: must be "${task.sender}"`);
  return issues;
}
