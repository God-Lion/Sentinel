/**
 * What the goal planner is shown each round: the goal, what it has cost, and every task made for it with how it ended. An account
 * built from facts the board already holds (pure, no I/O), so the planner judges evidence instead of recalling it.
 */
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { GoalRecord, TaskRecord } from './store.js';

const TEXT_CHARS = 3000;
const NOTE_CHARS = 700;
/** The newest tasks are shown in full; older finished ones are only counted, so a long goal does not grow the prompt without end. */
const TASKS_SHOWN = 30;

export interface GoalFacts {
  goal: Pick<GoalRecord, 'id' | 'title' | 'objective' | 'successCriteria' | 'rounds' | 'maxRounds' | 'budgetUsd' | 'targetDirectory' | 'progress'>;
  /** Dollars the goal has cost so far. */
  spentUsd: number;
  /** Every task made for the goal, oldest first. */
  tasks: Array<Pick<TaskRecord, 'id' | 'title' | 'status' | 'assignee' | 'note' | 'finishedAt'>>;
  /** Most tasks the planner may propose now. */
  maxTasks: number;
}

const clean = (value: unknown, chars: number): string => {
  const safe = String(sanitizeLogValue(typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value))).trim();
  return safe.length > chars ? `${safe.slice(0, chars)}\n... (cut)` : safe;
};
const oneLine = (value: unknown, chars: number): string => clean(value, chars).replace(/\s+/g, ' ');

const whoOf = (assignee: TaskRecord['assignee']): string => (assignee === null ? 'nobody' : assignee.kind === 'team' ? 'the studio team' : assignee.agentId);

const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** The account of where a goal stands, in the order a person would want it, ending in what is asked of the planner. */
export function buildGoalPlannerInput(facts: GoalFacts): string {
  const { goal, tasks } = facts;
  const remaining = Math.max(0, goal.budgetUsd - facts.spentUsd);
  const lines: string[] = [
    '# A standing goal is waiting for its next step',
    '',
    `Goal ${goal.id}: ${oneLine(goal.title, 200)}`,
    `Workspace folder it is about: ${oneLine(goal.targetDirectory, 200) || '(the workspace root)'}`,
    '',
    '## The objective',
    clean(goal.objective, TEXT_CHARS),
    '',
    '## Success criteria',
    clean(goal.successCriteria, TEXT_CHARS) || '(none were given: judge by the objective, and say what you relied on)',
    '',
    '## Spent so far',
    `${money(facts.spentUsd)} of ${money(goal.budgetUsd)} (${money(remaining)} left). Planning round ${goal.rounds + 1} of at most ${goal.maxRounds}.`,
  ];

  if (goal.progress) lines.push('', '## Your own account after the last round', clean(goal.progress, NOTE_CHARS));

  lines.push('', `## Tasks made for this goal (${tasks.length})`);
  if (tasks.length === 0) lines.push('None yet: this is the first round.');
  const shown = tasks.slice(-TASKS_SHOWN);
  if (tasks.length > shown.length) lines.push(`(${tasks.length - shown.length} older task(s) not shown; they are all finished)`);
  for (const task of shown) {
    const how =
      task.status === 'done' ? 'finished' : task.status === 'failed' ? 'FAILED' : task.status === 'running' ? 'running' : task.status === 'awaiting_approval' ? 'waiting for a human to sign off' : 'not started';
    lines.push('', `- ${task.id} [${how}] ${oneLine(task.title, 160)} (${whoOf(task.assignee)})`);
    if (task.note && (task.status === 'done' || task.status === 'failed')) lines.push(`  Outcome: ${oneLine(task.note, NOTE_CHARS)}`);
  }

  lines.push(
    '',
    '## What to do',
    `Decide whether the goal is complete, blocked on a person, or needs more work. If more: propose at most ${facts.maxTasks} task(s), the smallest set that moves it forward now.`,
    'Do not repeat any task listed above, finished or not.'
  );
  return lines.filter((line, i, all) => !(line === '' && all[i - 1] === '')).join('\n');
}
