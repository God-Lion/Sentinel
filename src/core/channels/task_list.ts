/**
 * The text of `/task`, `/tasks` and `/board`: the board's counts, what is active, and what finished or failed lately.
 *
 * It used to list only running and to-do tasks and say "Task board is idle. No pending or running tasks." when there were none, which read
 * as "the board is empty" next to a `/status` that counted a finished task. Now a board with nothing active still shows its latest results.
 */

export interface ListedTask {
  id: string;
  title: string;
  status: string;
  /** The profile whose board column holds the task (the Board tab shows one profile at a time, so this explains a count that differs from it). */
  app?: string;
  updatedAt?: string;
}

const ACTIVE = ['running', 'awaiting_approval', 'todo'] as const;
const COUNTED = ['running', 'awaiting_approval', 'todo', 'backlog', 'done', 'failed'] as const;
const LABEL: Record<string, string> = { awaiting_approval: 'awaiting approval', todo: 'to do' };

const MAX_ACTIVE = 10;
const MAX_RECENT = 5;

const stamp = (task: ListedTask): number => {
  const ms = Date.parse(task.updatedAt ?? '');
  return Number.isFinite(ms) ? ms : 0;
};

const line = (task: ListedTask): string => `• [${task.status.toUpperCase()}] \`${task.id}\`: ${task.title}${task.app ? ` (${task.app})` : ''}`;

export function formatTaskList(tasks: readonly ListedTask[]): string {
  if (tasks.length === 0) return 'The board is empty: no tasks yet.';

  const counts = COUNTED.map((status) => `${tasks.filter((t) => t.status === status).length} ${LABEL[status] ?? status}`).join(', ');
  const newestFirst = (a: ListedTask, b: ListedTask) => stamp(b) - stamp(a);
  const active = tasks.filter((t) => (ACTIVE as readonly string[]).includes(t.status));
  // Running first, then the approval gate, then the queue; newest first inside each
  active.sort((a, b) => ACTIVE.indexOf(a.status as (typeof ACTIVE)[number]) - ACTIVE.indexOf(b.status as (typeof ACTIVE)[number]) || newestFirst(a, b));
  const recent = tasks.filter((t) => t.status === 'done' || t.status === 'failed').sort(newestFirst);

  const parts = [`Board: ${counts}.`];
  if (active.length > 0) {
    parts.push(['Active:', ...active.slice(0, MAX_ACTIVE).map(line), ...(active.length > MAX_ACTIVE ? [`…and ${active.length - MAX_ACTIVE} more`] : [])].join('\n'));
  } else {
    parts.push('Nothing is running or queued right now.');
  }
  if (recent.length > 0) {
    parts.push(['Recently finished:', ...recent.slice(0, MAX_RECENT).map(line)].join('\n'));
  }
  return parts.join('\n\n');
}
