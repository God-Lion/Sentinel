import type { RunSummary } from '../../core/improvement/service.js';
import type { ProposalStatus } from '../../core/improvement/store.js';

export interface StatusLabel {
  label: string;
  color: 'default' | 'success' | 'warning' | 'error' | 'info';
}

const STATUSES: Record<ProposalStatus, StatusLabel> = {
  pending: { label: 'Waiting for review', color: 'warning' },
  applied: { label: 'Applied', color: 'success' },
  rejected: { label: 'Rejected', color: 'default' },
  invalid: { label: 'Failed the rules', color: 'error' },
  stale: { label: 'Out of date', color: 'default' },
  rolled_back: { label: 'Rolled back', color: 'info' },
};

export const statusLabel = (status: ProposalStatus): StatusLabel => STATUSES[status];

/** What a proposal changes: 1 an agent's prompt, 2 a workflow's routing, 3 an engine tool, 4 a server route or engine upgrade. */
export const levelLabel = (level: 1 | 2 | 3 | 4): string =>
  level === 1 ? 'Prompt' : level === 2 ? 'Routing' : level === 3 ? 'Engine tool' : 'Server / Engine';

/** What a decision button does, in the words of the confirmation. */
export const DECISION_TEXT = {
  approve: { title: 'Apply this change?', confirm: 'Approve and apply', detail: 'The file in the profile is replaced with the proposed one. A copy of what is there now is kept, so it can be rolled back.' },
  apply: { title: 'Apply proposal autonomously?', confirm: 'Apply & Verify', detail: 'The backend writes the code to disk, runs Quality Gate verifications (typecheck & vitest), and hot-reloads the updated profile or engine.' },
  reject: { title: 'Reject this change?', confirm: 'Reject', detail: 'Nothing changes. Your reason is shown to the critic the next time it looks at this file, so it does not propose the same thing again.' },
  rollback: { title: 'Roll this change back?', confirm: 'Roll back', detail: 'The file goes back to what it was before this change was applied.' },
  applied: { title: 'Mark this patch as applied?', confirm: 'Mark as applied', detail: 'Nothing is applied here: this only records that you applied the patch yourself (git apply). Run the type check and the tests first.' },
} as const;

/** What the improver can be asked to look at. */
export type ReflectKind = 'prompt' | 'routing' | 'tools' | 'server_route' | 'engine_upgrade';

export const REFLECT_KINDS: Array<{ value: ReflectKind; label: string; detail: string }> = [
  { value: 'prompt', label: "An agent's prompt", detail: 'Reads how recent runs went and proposes a better prompt for one agent.' },
  { value: 'routing', label: "A workflow's routing", detail: 'Proposes changes to which stages run for which requests. It can only add safeguards.' },
  { value: 'tools', label: 'A new engine tool', detail: 'Proposes a new engine tool with execution tests and registration in the engine runtime.' },
  { value: 'server_route', label: 'HTTP Server Route', detail: 'Proposes a new or optimized HTTP API server route in src/core/server/routes/.' },
  { value: 'engine_upgrade', label: 'Core Engine Logic', detail: 'Proposes architectural fixes or upgrades for core engine subsystems (src/core/).' },
];

/** The request's `targetDirectory` that asks the improver for `kind` of `profile`; `name` is the agent or workflow (not used for tools). */
export const reflectTarget = (kind: ReflectKind, profile: string, name: string): string => {
  switch (kind) {
    case 'tools':
      return `${profile}/tools`;
    case 'routing':
      return `${profile}/workflows/${name}`;
    case 'server_route':
      return name.trim() ? `server/routes/${name.trim()}` : 'server/routes/custom';
    case 'engine_upgrade':
      return name.trim() ? `src/core/${name.trim()}` : 'src/core/engine';
    case 'prompt':
    default:
      return `${profile}/${name}`;
  }
};

export type RunOutcome = { ok: true; summary: string } | { ok: false; message: string };

/** What a run's event stream ended with: its summary, or the reason it failed. */
export function readRunOutcome(stream: string): RunOutcome {
  let outcome: RunOutcome = { ok: false, message: 'The run ended without a result.' };
  for (const block of stream.split(/\r?\n\r?\n/)) {
    const event = /^event:\s*(.+)$/m.exec(block)?.[1].trim();
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (!data || (event !== 'result' && event !== 'error')) continue;
    try {
      const parsed = JSON.parse(data);
      if (event === 'error') outcome = { ok: false, message: String(parsed.message ?? 'The run failed.') };
      else if (parsed.status === 'FAILED_EXECUTION') outcome = { ok: false, message: String(parsed.summary ?? 'The run failed.') };
      else outcome = { ok: true, summary: String(parsed.summary ?? 'The run finished.') };
    } catch {
      // a block that is not JSON is not an outcome
    }
  }
  return outcome;
}

export type LineKind = 'add' | 'remove' | 'hunk' | 'context';

/** One line of a unified diff, with what kind it is, for coloring. */
export const classifyDiffLine = (line: string): LineKind =>
  // A patch's file headers read like added and removed lines but are not
  line.startsWith('@@') || /^(diff --git |new file mode |--- (a\/|\/dev\/null)|\+\+\+ b\/)/.test(line)
    ? 'hunk'
    : line.startsWith('+')
      ? 'add'
      : line.startsWith('-')
        ? 'remove'
        : 'context';

/** "3 of 10 runs failed", for one side of a before/after comparison. */
export function describeRuns(summary: RunSummary): string {
  if (summary.runs === 0) return 'no runs';
  const attempts = summary.averageAttempts === undefined ? '' : `, ${summary.averageAttempts} attempt${summary.averageAttempts === 1 ? '' : 's'} on average`;
  return `${summary.failed} of ${summary.runs} run${summary.runs === 1 ? '' : 's'} failed, ${summary.retried} retried${attempts}`;
}

/** Whether runs got worse, better or stayed alike after a change, judged by the share that failed. `unknown` when either side has no runs. */
export function trend(before: RunSummary, after: RunSummary): 'better' | 'worse' | 'same' | 'unknown' {
  if (before.runs === 0 || after.runs === 0) return 'unknown';
  const was = before.failed / before.runs;
  const now = after.failed / after.runs;
  return now < was ? 'better' : now > was ? 'worse' : 'same';
}
