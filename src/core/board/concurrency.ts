/**
 * Controlled concurrency checks for running multiple board tasks in parallel across isolated git worktrees.
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import type { TaskRecord } from './store_types.js';

export const MAX_CONCURRENT_TASKS_LIMIT = 8;

/** Synchronous check for whether a directory is backed by a git repository (and therefore gets isolated per-run worktrees). */
export function isGitRepoDir(dir: string): boolean {
  try {
    return existsSync(path.join(path.resolve(dir), '.git'));
  } catch {
    return false;
  }
}

export function clampMaxConcurrent(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 1;
  return Math.max(1, Math.min(MAX_CONCURRENT_TASKS_LIMIT, Math.floor(raw)));
}

/**
 * Verifies whether `candidate` may start alongside `running` under `maxConcurrent`.
 * Non-git workspaces serialize with any other task targeting the same folder to prevent concurrent file clobbering.
 */
export function canRunConcurrently(
  running: readonly TaskRecord[],
  candidate: TaskRecord,
  maxConcurrent: number,
  fallbackRoot: string,
  isGit: (dir: string) => boolean = isGitRepoDir
): { ok: true } | { ok: false; reason: string } {
  const max = clampMaxConcurrent(maxConcurrent);
  if (running.length === 0) return { ok: true };
  if (running.length >= max) {
    return {
      ok: false,
      reason: max === 1 ? 'Another task is running; the team does one at a time' : `${running.length} tasks are already running (limit is ${max})`,
    };
  }
  const candidateRoot = path.resolve(candidate.workspaceRoot ?? fallbackRoot);
  for (const active of running) {
    if (active.id === candidate.id) continue;
    const activeRoot = path.resolve(active.workspaceRoot ?? fallbackRoot);
    if (activeRoot === candidateRoot && !isGit(candidateRoot)) {
      return {
        ok: false,
        reason: `Workspace '${candidateRoot}' is not a git repo, so two tasks cannot run in it at the same time`,
      };
    }
  }
  return { ok: true };
}
