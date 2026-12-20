/**
 * What a board task is expected to produce when nobody said, so a task made by an agent or the planner
 * cannot silently skip the empty-diff rule. Pure functions, shared by task creation, draft sanitizing,
 * the API view and the initiative a run is given.
 */
import type { Assignee } from './types.js';

/** Agents whose job is to write code or configuration in the workspace. */
const WRITING_AGENTS = new Set(['software-engineer', 'dev-ops']);

/** Explicit opt-out phrasing that always marks a task read-only regardless of action verbs. */
const EXPLICIT_READ_ONLY =
  /\b(?:read[- ]only|no\s+(?:file\s+|code\s+)?changes?|without\s+(?:changing|modifying|editing)|do\s+not\s+(?:change|modify|edit))\b/i;

/** Work that is explicitly read-only: a review, an audit, an analysis, a question. */
const READ_ONLY_WORK = /\b(review|audit|analy[sz](?:e|is)|inspect|investigat(?:e|ion)|assess(?:ment)?|evaluat(?:e|ion)|research|explain|look(?:ing)?\s+(?:into|at)|summar(?:y|ize|ise)|report(?:ing)?|read[- ]only|no changes?|without changing)\b/i;

/** A request that asks for a change in the workspace. */
const CHANGE_WORK = /\b(implement|fix|add|create|write|update|change|modify|refactor|remove|delete|rename|migrate|patch|repair|resolve|replace|build|harden|configure|optimi[sz]e|enable|disable|wire|integrate|extract|split|convert|bump|upgrade|downgrade|introduce|correct|adjust|move|clean\s*up)\b/i;

/** Does this assignee's own work write files? */
export function isWritingAssignee(assignee: Assignee | null | undefined): boolean {
  return assignee?.kind === 'agent' && WRITING_AGENTS.has(assignee.agentId.toLowerCase());
}

/** Does the wording ask for a read-only look rather than a change? */
export function looksLikeReadOnlyWork(title: string, description: string): boolean {
  const combined = `${title}\n${description}`;
  if (EXPLICIT_READ_ONLY.test(combined)) return true;
  // An implementation title (e.g. "Implement Pipeline Engine Core Evolution") is not read-only
  // just because its description references an earlier analysis, audit, review, or report.
  if (CHANGE_WORK.test(title) && !READ_ONLY_WORK.test(title)) return false;
  return READ_ONLY_WORK.test(combined);
}

/** Does the wording ask for a change rather than a read-only look? */
export function looksLikeChangeWork(title: string, description: string): boolean {
  if (looksLikeReadOnlyWork(title, description)) return false;
  return CHANGE_WORK.test(`${title}\n${description}`);
}

export interface TaskIntent {
  assignee?: Assignee | null;
  title: string;
  description: string;
}

/** Does completing this task require the workspace to change? Used when the task itself does not say. */
export function defaultRequireChanges(task: TaskIntent): boolean {
  // An explicit read-only opt-out always wins.
  if (EXPLICIT_READ_ONLY.test(`${task.title}\n${task.description}`)) return false;
  // A review, an audit or an investigation changes nothing even when a code-writing agent is assigned,
  // unless the title itself explicitly asks for implementation/code changes.
  if (looksLikeReadOnlyWork(task.title, task.description)) return false;
  // An agent that is not a code-writing agent is assigned to review/analyse, not to edit the workspace.
  if (task.assignee?.kind === 'agent') return isWritingAssignee(task.assignee);
  return looksLikeChangeWork(task.title, task.description);
}

export interface TaskGuardrails extends TaskIntent {
  requireChanges?: boolean;
  readOnly?: boolean;
}

/**
 * Whether this task's run must change at least one file: an explicit read-only waiver wins, an explicit
 * `requireChanges` wins, otherwise code-writing work defaults to needing changes.
 */
export function requireChangesFor(task: TaskGuardrails): boolean {
  if (task.readOnly === true) return false;
  if (task.requireChanges === true) return true;
  return defaultRequireChanges(task);
}

/** Did this run fail because it changed no files? Such a failure must not fan out into follow-up tasks. */
export function isZeroDiffFailure(report: { status?: unknown; mutatedFiles?: unknown } | undefined): boolean {
  if (!report || report.status !== 'FAILED_EXECUTION') return false;
  return Array.isArray(report.mutatedFiles) && report.mutatedFiles.length === 0;
}
