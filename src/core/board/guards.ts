/**
 * What keeps work an agent adds to the board from running away. Pure functions, used by everything that makes tasks without
 * a person: an agent's `board_create_task`, the planner that derives follow-ups from a finished run, and (for the limits on
 * what it may start) Autopilot.
 *
 * The rules, in one place, because they are the safety of the feature:
 *   - an agent may make a task more careful (ask for the approval gate) and never less: `highImpact` is inherited and can only
 *     be raised, `autonomous` is never set, the budget and priority never exceed the parent's;
 *   - work cannot recurse without end: a task made by an agent is one level deeper than its parent, and there is a depth
 *     limit, a limit per run, a limit on open agent-made tasks, and a spending limit on the whole tree of tasks;
 *   - the same work is not queued twice: a task whose fingerprint (who, what, where) is already open on the board, or
 *     anywhere in the same tree, is refused.
 */
import { createHash } from 'node:crypto';
import type { NewTaskRecord, TaskRecord } from './store.js';
import type { Assignee, BoardSettings, TaskOrigin } from './types.js';
import { requireChangesFor } from './defaults.js';

/** What an agent (or the planner) asks for. Everything but the title and description is a suggestion the guards may overrule. */
export interface TaskDraft {
  title: string;
  description: string;
  /** `team`, or the definition name of an agent. Absent: nobody yet, so the task waits in the Backlog. */
  assignee?: string;
  priority?: 'low' | 'normal' | 'high';
  targetDirectory?: string;
  highImpact?: boolean;
  /** Which profile/application should handle this task. Defaults to the parent's profile. */
  app?: string;
  /** Lets the same work be recognised when it is worded differently. */
  dedupKey?: string;
  sourceArtifactIds?: string[];
}

const PRIORITY: Record<NonNullable<TaskDraft['priority']>, number> = { low: 0, normal: 1, high: 2 };
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 20_000;
const MAX_SOURCES = 8;

/** Text compared for sameness: case, punctuation and spacing do not make two tasks different. */
export const normalizeText = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Who, what and where, as a short stable string. A `dedupKey` replaces the wording, so the same work worded twice is one task. */
export function fingerprintOf(parts: { app: string; assignee: Assignee | null; title: string; targetDirectory: string; dedupKey?: string }): string {
  const who = parts.assignee === null ? '-' : parts.assignee.kind === 'team' ? 'team' : `agent:${parts.assignee.agentId}`;
  const what = parts.dedupKey?.trim() ? normalizeText(parts.dedupKey) : normalizeText(parts.title);
  return createHash('sha256').update([parts.app, who, what, normalizeText(parts.targetDirectory)].join('\u0000')).digest('hex').slice(0, 24);
}

export interface CreateContext {
  settings: BoardSettings;
  /** The task whose run (or result) the new one comes from. */
  parent: TaskRecord;
  /** Tasks this run has already asked for (not yet on the board). */
  askedThisRun: number;
  /** Dollars the parent's whole tree of tasks has cost so far. */
  treeSpentUsd: number;
  /** Open tasks agents made, in the application. */
  openAgentTasks: number;
  /** A task already on the board with the same fingerprint. */
  duplicate?: Pick<TaskRecord, 'id' | 'status'>;
}

/** Why a task may not be made, or undefined when it may. The reason is written for the agent that asked, so it can adjust. */
export function checkCreate(ctx: CreateContext): string | undefined {
  const { settings, parent } = ctx;
  if (parent.depth + 1 > settings.maxDepth) {
    return `Follow-up tasks go at most ${settings.maxDepth} level(s) deep, and this task is already at level ${parent.depth}. Put what is left in your summary for a person.`;
  }
  if (ctx.askedThisRun >= settings.maxTasksPerRun) {
    return `A run may add at most ${settings.maxTasksPerRun} task(s) to the board, and this one already has. Combine the rest into one task or leave it in your summary.`;
  }
  if (ctx.treeSpentUsd >= settings.treeBudgetUsd) {
    return `This task and what came from it have already used their $${settings.treeBudgetUsd} budget, so no more work is added. Say what is left in your summary.`;
  }
  if (ctx.openAgentTasks >= settings.maxOpenAgentTasks) {
    return `There are already ${ctx.openAgentTasks} open tasks made by agents (the limit is ${settings.maxOpenAgentTasks}). A person has to clear some before more are added.`;
  }
  if (ctx.duplicate) {
    return `The same work is already on the board as ${ctx.duplicate.id} (${ctx.duplicate.status}).`;
  }
  return undefined;
}

export interface SanitizeContext {
  app: string;
  parent: TaskRecord;
  /** Definition names an agent may be assigned. */
  assignable: readonly string[];
  origin: Extract<TaskOrigin, 'agent' | 'artifact-derivation' | 'goal'>;
  /** `agent:<name>` or `planner`. */
  createdBy: string;
  createdByRunId: number | null;
}

/** A draft that passed `sanitizeDraft`, as a record that can go on the board once it has an id. */
export type DraftRecord = Omit<NewTaskRecord, 'id'>;

export class DraftError extends Error {}

/**
 * Turns what an agent asked for into what the board will hold, forcing every safety property: the parent's workspace and
 * budget, the parent's impact level or higher, no delegation, a priority no higher than the parent's. Throws a `DraftError`
 * (written for the agent) for a draft that cannot be used at all.
 */
export function sanitizeDraft(draft: TaskDraft, ctx: SanitizeContext): DraftRecord {
  const title = String(draft.title ?? '').trim();
  const description = String(draft.description ?? '').trim();
  if (!title) throw new DraftError('A task needs a title.');
  if (!description) throw new DraftError('A task needs a description that says what to do and where, because whoever picks it up has not seen this run.');
  if (title.length > MAX_TITLE_CHARS) throw new DraftError(`The title is longer than ${MAX_TITLE_CHARS} characters.`);

  let assignee: Assignee | null = null;
  const who = draft.assignee?.trim();
  if (who) {
    if (who === 'team') assignee = { kind: 'team' };
    else if (ctx.assignable.includes(who)) assignee = { kind: 'agent', agentId: who };
    else throw new DraftError(`"${who}" is not an agent a task can be assigned to (have: team, ${ctx.assignable.join(', ')}).`);
  }

  const parent = ctx.parent;
  const targetDirectory = draft.targetDirectory?.trim() || parent.targetDirectory;
  if (/^([a-zA-Z]:)?[\\/]/.test(targetDirectory) || targetDirectory.split(/[\\/]/).includes('..')) {
    throw new DraftError('The target directory must be a folder inside the workspace (no absolute path, no "..").');
  }

  const sources = [...new Set((draft.sourceArtifactIds ?? []).filter((id) => typeof id === 'string' && id.trim()))].slice(0, MAX_SOURCES);
  const wanted = draft.priority === undefined ? parent.priority : PRIORITY[draft.priority] ?? parent.priority;

  const app = draft.app?.trim() || ctx.app;

  return {
    app,
    title,
    description: description.length > MAX_DESCRIPTION_CHARS ? `${description.slice(0, MAX_DESCRIPTION_CHARS)}\n... (truncated)` : description,
    status: assignee ? 'todo' : 'backlog',
    assignee,
    // Never above the parent's: an agent cannot move its own work ahead of what a person queued
    priority: Math.min(wanted, parent.priority),
    // May only add the gate, never remove it
    highImpact: draft.highImpact === true || parent.highImpact,
    // Only the operator's own switch lifts the gate, and no agent holds it
    autonomous: false,
    targetDirectory,
    workspaceRoot: parent.workspaceRoot,
    // The parent's allowance is a ceiling, not something to grow
    budgetUsd: parent.budgetUsd,
    verificationCommands: null,
    // Inherit the parent's change requirement, otherwise default from who does it and what it asks for:
    // a child of an engineering task may not drop the empty-diff rule.
    requireChanges: requireChangesFor({ requireChanges: parent.requireChanges, readOnly: false, assignee, title, description }),
    readOnly: false,
    referenceArtifactIds: sources.length > 0 ? sources : null,
    origin: ctx.origin,
    createdBy: ctx.createdBy,
    parentTaskId: parent.id,
    rootTaskId: parent.rootTaskId,
    depth: parent.depth + 1,
    sourceArtifactIds: sources,
    // What derives from a goal's task counts toward the goal's budget
    goalId: parent.goalId,
    fingerprint: fingerprintOf({ app, assignee, title, targetDirectory, dedupKey: draft.dedupKey }),
    createdByRunId: ctx.createdByRunId,
  };
}
