/**
 * Deterministic receipts and claim reconciliation for chat replies.
 *
 * Every field here comes from the board snapshot, entity vitals or a read-only git probe, never from the
 * model's imagination. The reply pipeline uses these to correct run/queue/git statements instead of
 * letting the model narrate state it has not read.
 */
import type { BoardTask } from '../board/types.js';
import { getBoardService } from '../board/service.js';
import { readGitReceipt, renderGitReceipt, type GitExec, type GitReceipt } from './git_receipt.js';

/**
 * A compact, read-only receipt of live board state that chat replies can quote
 * instead of inventing status prose. Every field comes from the board snapshot
 * or entity vitals, never from the model's imagination.
 */
export interface StatusReceipt {
  running: Array<{ id: string; title: string; app: string; startedAt?: string }>;
  awaitingApproval: Array<{ id: string; title: string; app: string }>;
  todoCount: number;
  backlogCount: number;
  finished: Array<{ id: string; title: string; status: string; mutatedFiles: number }>;
  activeRuns: number;
}

/** Builds a deterministic receipt of live board state. Never throws. */
export function buildStatusReceipt(board?: ReturnType<typeof getBoardService>): StatusReceipt {
  const tasks: BoardTask[] = board?.snapshot().tasks ?? [];

  const running = tasks
    .filter((t) => t.status === 'running')
    .map((t) => ({ id: t.id, title: t.title, app: t.app, startedAt: t.startedAt }));

  const awaitingApproval = tasks
    .filter((t) => t.status === 'awaiting_approval')
    .map((t) => ({ id: t.id, title: t.title, app: t.app }));

  const finished = tasks
    .filter((t) => t.status === 'done' || t.status === 'failed')
    .sort((a, b) => Date.parse(b.finishedAt ?? b.updatedAt) - Date.parse(a.finishedAt ?? a.updatedAt))
    .slice(0, 5)
    .map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      mutatedFiles: t.result?.mutatedFiles?.length ?? 0,
    }));

  return {
    running,
    awaitingApproval,
    todoCount: tasks.filter((t) => t.status === 'todo').length,
    backlogCount: tasks.filter((t) => t.status === 'backlog').length,
    finished,
    activeRuns: tasks.filter((t) => t.status === 'running').length,
  };
}

/** Renders a StatusReceipt as a compact text block for injection into chat replies. */
export function renderStatusReceipt(receipt: StatusReceipt): string {
  const lines: string[] = [];

  if (receipt.running.length > 0) {
    lines.push(`*Active runs:* ${receipt.running.map((r) => `\`${r.id}\` "${r.title}" (${r.app})`).join('; ')}`);
  }

  if (receipt.awaitingApproval.length > 0) {
    lines.push(`*Awaiting approval:* ${receipt.awaitingApproval.map((r) => `\`${r.id}\` "${r.title}"`).join('; ')}`);
  }

  lines.push(`*Queue:* ${receipt.todoCount} to-do, ${receipt.backlogCount} backlog`);

  if (receipt.finished.length > 0) {
    lines.push(`*Recent:* ${receipt.finished.map((r) => `\`${r.id}\` "${r.title}" → ${r.status} (${r.mutatedFiles} files)`).join('; ')}`);
  }

  return lines.join('\n');
}

const TASK_ID_CLAIM_REGEX = /\bTASK-[A-Z0-9]{6,}\b/gi;
const ACTIVE_RUNS_COUNT_REGEX = /\bActive Runs:\s*(\d+)/i;
const NO_RUNNING_CLAIM =
  /\b(?:nothing(?:'s|\s+is|\s+was)?\s+(?:running|in\s+progress)|no\s+(?:active\s+)?(?:runs?|tasks?)(?:\s+(?:are|were))?\s+(?:running|active|in\s+progress))\b/i;
const NO_QUEUED_CLAIM =
  /\b(?:nothing(?:'s|\s+is|\s+was)?\s+queued|no\s+(?:tasks?|items?|runs?)(?:\s+(?:are|were))?\s+queued|the\s+queue\s+is\s+empty)\b/i;
const RUNNING_CLAIM = /\b(?:running|executing|in progress)\b/i;
const STOP_CLAIM = /\b(?:failed|finished|completed|done|rolled back|rolled_back|cancelled|canceled|stopped)\b/i;
const COMPLETED_CLAIM = /\b(?:completed|succeeded|finished\s+successfully|already\s+done|is\s+done|are\s+done|passed)\b/i;

/** The reply text around a task ID, used to judge what the reply claims about that task. */
function claimWindow(content: string, id: string): string {
  const at = content.toUpperCase().indexOf(id);
  if (at === -1) return content;
  return content.slice(Math.max(0, at - 80), at + id.length + 120);
}

/**
 * Deterministic corrections for run/queue claims that the board receipt contradicts: a "nothing is running"
 * or "nothing was queued" reply while runs/tasks are active or queued, an "Active Runs: N" that disagrees
 * with the board, or a task ID described as running/finished/completed the other way round. Every note
 * comes from the board snapshot, never from the model.
 */
export function statusContradictions(
  content: string,
  board?: ReturnType<typeof getBoardService>,
  receipt: StatusReceipt = buildStatusReceipt(board)
): string[] {
  const byId = new Map((board?.snapshot().tasks ?? []).map((t) => [t.id.toUpperCase(), t]));
  const notes: string[] = [];

  if (NO_RUNNING_CLAIM.test(content) && receipt.activeRuns > 0) {
    notes.push(
      `Correction: ${receipt.activeRuns} run(s) are active right now: ${receipt.running.map((r) => `\`${r.id}\` "${r.title}"`).join('; ')}.`
    );
  } else if (NO_QUEUED_CLAIM.test(content) && (receipt.activeRuns > 0 || receipt.todoCount > 0)) {
    const parts: string[] = [];
    if (receipt.activeRuns > 0) {
      parts.push(`${receipt.activeRuns} run(s) are active (${receipt.running.map((r) => `\`${r.id}\``).join(', ')})`);
    }
    if (receipt.todoCount > 0) {
      parts.push(`${receipt.todoCount} task(s) are queued in to-do`);
    }
    notes.push(`Correction: ${parts.join(' and ')}.`);
  }

  const count = content.match(ACTIVE_RUNS_COUNT_REGEX);
  if (count && Number(count[1]) !== receipt.activeRuns) {
    notes.push(`Correction: the board shows ${receipt.activeRuns} active run(s), not ${count[1]}.`);
  }

  const seen = new Set<string>();
  for (const raw of content.match(TASK_ID_CLAIM_REGEX) ?? []) {
    const id = raw.toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const task = byId.get(id);
    if (!task) {
      notes.push(`Correction: \`${id}\` is not on the board.`);
      continue;
    }
    const window = claimWindow(content, id);
    if (RUNNING_CLAIM.test(window) && task.status !== 'running') {
      notes.push(`Correction: \`${id}\` is ${task.status}, not running.`);
    } else if (STOP_CLAIM.test(window) && task.status === 'running') {
      notes.push(`Correction: \`${id}\` is still running; the board has no finished result for it.`);
    } else if (COMPLETED_CLAIM.test(window) && task.status !== 'done') {
      notes.push(`Correction: \`${id}\` is ${task.status}, not completed.`);
    }
  }
  return notes;
}

/** First-person or reported git actions a chat reply cannot have performed: chat runs no git. */
const GIT_ACTION_CLAIM =
  /\b(?:(?:i|we)(?:'ve| have| just| already)?\s+(?:pushed|committed|merged|deployed|force-?pushed)|(?:pushed|committed|merged)\s+(?:it\s+)?(?:to|into)\s+(?:origin|github|the\s+remote))\b/i;
/** Future-tense promises to push to GitHub or open a PR directly from chat/agents. */
const GITHUB_PUSH_PROMISE =
  /\b(?:(?:i|we)(?:'ll| will| can| am going to)\s+(?:[\w\s]{0,30}\b)?(?:push|publish)\s+(?:it|this|that|the\s+\w+|changes|code)?\s*(?:to|on)\s+(?:origin|github|remote)|(?:i|we)(?:'ll| will)\s+(?:open|create)\s+(?:a\s+)?(?:pr|pull request))\b/i;
const CLEAN_TREE_CLAIM = /\b(?:working tree (?:is )?clean|clean (?:working )?tree|nothing to commit|no (?:uncommitted|pending) changes)\b/i;
const DIRTY_TREE_CLAIM = /\b(?:(?:uncommitted|pending) (?:changes|files)|dirty (?:tree|working tree))\b/i;
const ON_MAIN_CLAIM = /\b(?:on|checkout(?:ed)?\s+(?:to)?)\s+(?:the\s+)?(?:branch\s+)?(?:main|master)\b/i;

/** Corrections for git claims the repo receipt contradicts or cannot back. Pure: the receipt is passed in. */
export function gitContradictions(content: string, receipt?: GitReceipt): string[] {
  if (!receipt) return [];
  const notes: string[] = [];
  if (GIT_ACTION_CLAIM.test(content)) {
    notes.push(`Note: this chat reply did not run git. Current repo: ${renderGitReceipt(receipt)}.`);
  }
  if (CLEAN_TREE_CLAIM.test(content) && receipt.dirtyFiles > 0) {
    notes.push(`Correction: the working tree is not clean: ${receipt.dirtyFiles} uncommitted file(s).`);
  }
  if (DIRTY_TREE_CLAIM.test(content) && receipt.dirtyFiles === 0) {
    notes.push('Correction: the working tree is clean; there are no uncommitted changes.');
  }
  if (ON_MAIN_CLAIM.test(content)) {
    if (receipt.branch === undefined) {
      notes.push(`Correction: HEAD is detached at \`${receipt.headSha ?? 'unknown'}\`; no branch is checked out.`);
    } else if (receipt.branch !== 'main' && receipt.branch !== 'master') {
      notes.push(`Correction: HEAD is on branch \`${receipt.branch}\`, not \`main\`.`);
    }
  }
  return notes;
}

/** Reads the git receipt only when the reply talks about git, and appends what the repo actually shows. */
export async function groundGitClaims(
  content: string,
  options: { root?: string; git?: GitExec; ghAuthenticated?: boolean } = {}
): Promise<string> {
  const hasPushPromise = GITHUB_PUSH_PROMISE.test(content);
  const hasGitClaim =
    GIT_ACTION_CLAIM.test(content) ||
    CLEAN_TREE_CLAIM.test(content) ||
    DIRTY_TREE_CLAIM.test(content) ||
    ON_MAIN_CLAIM.test(content);

  if (!hasGitClaim && !hasPushPromise) {
    return content;
  }
  const notes: string[] = [];
  if (hasGitClaim) {
    const receipt = await readGitReceipt(options);
    notes.push(...gitContradictions(content, receipt));
  }
  if (hasPushPromise) {
    const hasToken =
      options.ghAuthenticated !== undefined
        ? options.ghAuthenticated
        : Boolean((process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim());
    notes.push(
      hasToken
        ? 'Note: agents cannot run `git push` directly (shell policy restricts remote pushes to humans); changes are committed locally for your review/push.'
        : 'Note: GitHub CLI/token is not authenticated in this runtime and agents cannot run `git push` directly — I can write and test the code locally, and you can push once authenticated.'
    );
  }
  if (notes.length === 0) return content;
  return `${content}\n\n${notes.map((n) => `⚠️ ${n}`).join('\n')}`;
}
