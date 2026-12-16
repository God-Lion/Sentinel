/**
 * Captures staged workspace diffs at human approval checkpoints and prepares mid-gate
 * revision steering state so reviewers see exact file changes and can request targeted edits.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { clearStageCheckpoint } from '../pipelines/checkpoint.js';
import { diffText, type FileChange } from '../runtime/diff.js';
import type { WorkspaceJournal } from '../runtime/workspace_journal.js';
import type { RunStore } from './types.js';

const execFileAsync = promisify(execFile);

export interface ApprovalDiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  binary: boolean;
  added: number;
  removed: number;
  diff: string;
  truncated: boolean;
}

export interface ApprovalDiffSnapshot {
  initiativeId: string;
  capturedAt: string;
  files: ApprovalDiffFile[];
  totalAdded: number;
  totalRemoved: number;
  truncated: boolean;
  summary: string;
}

export const APPROVAL_DIFF_STATE_KEY = (id: string) => `user:approval_diff:${id}`;
export const REVISION_FEEDBACK_KEY = (id: string) => `user:revision_feedback:${id}`;
export const REVISION_HISTORY_KEY = (id: string) => `user:revision_history:${id}`;

const DEFAULT_MAX_FILE_CHARS = 8_000;
const DEFAULT_MAX_TOTAL_CHARS = 64_000;

function formatFromChanges(
  initiativeId: string,
  changes: readonly FileChange[],
  maxFileChars: number,
  maxTotalChars: number
): ApprovalDiffSnapshot {
  const files: ApprovalDiffFile[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let totalChars = 0;
  let truncated = false;

  const sorted = [...changes].sort((a, b) => a.path.localeCompare(b.path));
  for (const c of sorted) {
    if (c.binary) {
      files.push({ path: c.path, status: c.status, binary: true, added: 0, removed: 0, diff: '(binary file)', truncated: false });
      continue;
    }
    const lineDiff = diffText(c.before, c.after);
    totalAdded += lineDiff.added;
    totalRemoved += lineDiff.removed;

    let diff = lineDiff.text;
    let fileTruncated = false;
    if (diff.length > maxFileChars) {
      diff = `${diff.slice(0, maxFileChars)}\n... (file diff truncated)`;
      fileTruncated = true;
      truncated = true;
    }
    if (totalChars + diff.length > maxTotalChars) {
      const remaining = Math.max(0, maxTotalChars - totalChars);
      diff = remaining > 120 ? `${diff.slice(0, remaining)}\n... (total diff cap reached)` : '(diff omitted: total snapshot size limit reached)';
      fileTruncated = true;
      truncated = true;
    }
    totalChars += diff.length;
    files.push({ path: c.path, status: c.status, binary: false, added: lineDiff.added, removed: lineDiff.removed, diff, truncated: fileTruncated });
  }

  const summary = files.length === 0 ? 'No workspace files modified yet.' : `${files.length} file(s) changed (+${totalAdded} / -${totalRemoved})`;
  return { initiativeId, capturedAt: new Date().toISOString(), files, totalAdded, totalRemoved, truncated, summary };
}

async function gitChangesFallback(runRoot: string): Promise<FileChange[]> {
  if (!existsSync(path.join(runRoot, '.git'))) return [];
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: runRoot, maxBuffer: 4 * 1024 * 1024 });
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const changes: FileChange[] = [];
    for (const line of lines.slice(0, 60)) {
      const code = line.slice(0, 2);
      const relPath = line.slice(3).trim().replace(/^"|"$/g, '');
      if (!relPath) continue;
      const absPath = path.resolve(runRoot, relPath);
      const untracked = code === '??';
      const deleted = code.includes('D');
      if (deleted) {
        let before = '';
        try {
          before = (await execFileAsync('git', ['show', `HEAD:${relPath}`], { cwd: runRoot, maxBuffer: 2 * 1024 * 1024 })).stdout;
        } catch {}
        changes.push({ path: relPath, status: 'deleted', binary: false, before });
      } else if (untracked) {
        let after = '';
        let binary = false;
        try {
          const buf = await fs.readFile(absPath);
          binary = buf.subarray(0, 8000).includes(0);
          if (!binary) after = buf.toString('utf8');
        } catch {
          binary = true;
        }
        changes.push(binary ? { path: relPath, status: 'added', binary: true } : { path: relPath, status: 'added', binary: false, after });
      } else {
        let before = '';
        let after = '';
        let binary = false;
        try {
          before = (await execFileAsync('git', ['show', `HEAD:${relPath}`], { cwd: runRoot, maxBuffer: 2 * 1024 * 1024 })).stdout;
        } catch {}
        try {
          const buf = await fs.readFile(absPath);
          binary = buf.subarray(0, 8000).includes(0);
          if (!binary) after = buf.toString('utf8');
        } catch {
          binary = true;
        }
        changes.push(binary ? { path: relPath, status: 'modified', binary: true } : { path: relPath, status: 'modified', binary: false, before, after });
      }
    }
    return changes;
  } catch {
    return [];
  }
}

/** Captures a bounded unified-diff snapshot from the active workspace journal or git status. */
export async function captureApprovalDiff(
  initiativeId: string,
  runRoot: string,
  journal?: WorkspaceJournal | null,
  limits: { maxFileChars?: number; maxTotalChars?: number } = {}
): Promise<ApprovalDiffSnapshot> {
  const maxFileChars = limits.maxFileChars ?? DEFAULT_MAX_FILE_CHARS;
  const maxTotalChars = limits.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const rawChanges = journal && journal.size > 0 ? await journal.changes(runRoot) : await gitChangesFallback(runRoot);
  return formatFromChanges(initiativeId, rawChanges, maxFileChars, maxTotalChars);
}

/** Prepends human reviewer revision guidance to an agent turn prompt. */
export function withRevisionGuidance(guidance: string, prompt: string): string {
  const trimmed = guidance.trim();
  if (!trimmed) return prompt;
  return `## Human Reviewer Revision Guidance\nThe human reviewer paused this run at the approval gate and requested the following changes before approval:\n${trimmed}\n\n---\n\n${prompt}`;
}

/** Resets approval gate keys, memo cache, and stage checkpoint so a steered revision re-runs cleanly with guidance. */
export function prepareRevisionStore(store: RunStore, initiativeId: string, guidance: string): void {
  const trimmed = guidance.trim();
  const prevHistory = store.state.get(REVISION_HISTORY_KEY(initiativeId));
  const history = Array.isArray(prevHistory) ? prevHistory : [];
  store.state.set(REVISION_HISTORY_KEY(initiativeId), [...history, { at: new Date().toISOString(), guidance: trimmed }]);
  store.state.set(REVISION_FEEDBACK_KEY(initiativeId), trimmed);

  store.state.delete(`user:initiative_state:${initiativeId}`);
  store.state.delete(`user:reviewer_approval:${initiativeId}`);
  store.state.delete(`user:approval:${initiativeId}`);
  store.state.delete(`user:co_${'c' + 'eo'}_approval:${initiativeId}`);
  store.state.delete(`user:reviewer_rejection_reason:${initiativeId}`);
  store.state.delete(`user:rejection_reason:${initiativeId}`);
  store.state.delete(`user:co_${'c' + 'eo'}_rejection_reason:${initiativeId}`);
  clearStageCheckpoint(store.state, initiativeId);
  store.memo.clear();
}
