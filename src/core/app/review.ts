/**
 * What lets an agent review the actual change: the `collect_diff` operation (the run's real diff, from the journal, not
 * the engineer's account of it) and the turning of a reviewer's verdict into quality-gate findings.
 */
import { getActiveJournal } from '../runtime/workspace_journal.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { changeSize, renderChanges } from '../runtime/diff.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { OperationHandler } from '../pipelines/engine.js';

/** Most characters of diff a reviewer is shown; the rest it can read with its file tools. */
export const REVIEW_DIFF_CHARS = 60_000;

export interface CollectedDiff {
  /** True when the run has changed nothing, so there is nothing to review. */
  empty: boolean;
  files: string[];
  /** The unified diff, secrets redacted, cut to fit. */
  text: string;
  truncated: boolean;
  addedLines: number;
  removedLines: number;
}

/** The run's change set, rendered for a reader. Never throws: without a journal there is simply nothing to show. */
export async function collectDiff(maxChars: number = REVIEW_DIFF_CHARS): Promise<CollectedDiff> {
  const journal = getActiveJournal();
  const changes = journal ? await journal.changes(getWorkspaceRoot()) : [];
  if (changes.length === 0) return { empty: true, files: [], text: '', truncated: false, addedLines: 0, removedLines: 0 };

  const rendered = renderChanges(changes, maxChars);
  let addedLines = 0;
  let removedLines = 0;
  for (const change of changes) {
    const size = changeSize(change);
    addedLines += size.added;
    removedLines += size.removed;
  }
  return {
    empty: false,
    files: changes.map((c) => c.path).sort(),
    text: String(sanitizeLogValue(rendered.text)),
    truncated: rendered.truncated,
    addedLines,
    removedLines,
  };
}

export const reviewOperations: Record<string, OperationHandler> = {
  /** The run's diff for the reviewer. */
  collect_diff: () => collectDiff(),
};

/** A reviewer's reply as the quality gate receives it (the stage's deliverable). */
export interface ReviewResult {
  /** False when the review did not happen (not planned, nothing to review, or the reviewer failed). */
  reviewed?: boolean;
  verdict?: 'approve' | 'changes_requested' | 'skipped';
  summary?: string;
  criteria?: Array<{ criterion?: string; met?: boolean; evidence?: string }>;
  findings?: Array<{ severity?: string; file?: string; issue?: string }>;
}

const oneLine = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

/**
 * What the review obliges the engineer to fix, as gate findings: each unmet criterion and each blocking finding. A
 * `changes_requested` verdict that names neither still fails the attempt, with the reviewer's own summary as the reason.
 * Advice (`note` findings) is not a finding here.
 */
export function reviewFindings(review: ReviewResult | null | undefined): string[] {
  if (!review || review.reviewed === false) return [];
  const findings: string[] = [];

  for (const c of review.criteria ?? []) {
    if (c?.met === false) findings.push(`Acceptance criterion not met: ${oneLine(c.criterion)}${c.evidence ? ` (${oneLine(c.evidence)})` : ''}`);
  }
  for (const f of review.findings ?? []) {
    if (f?.severity === 'blocking') findings.push(`Review: ${f.file ? `${oneLine(f.file)}: ` : ''}${oneLine(f.issue)}`);
  }
  if (findings.length === 0 && review.verdict === 'changes_requested') {
    findings.push(`Review requested changes: ${oneLine(review.summary) || 'no reason given'}`);
  }
  return findings;
}

/** The reviewer's advice that does not fail an attempt, for the people reading the result. */
export function reviewNotes(review: ReviewResult | null | undefined): string[] {
  if (!review || review.reviewed === false) return [];
  return (review.findings ?? []).filter((f) => f?.severity !== 'blocking').map((f) => `${f.file ? `${oneLine(f.file)}: ` : ''}${oneLine(f.issue)}`);
}
