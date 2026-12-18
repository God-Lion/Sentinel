/**
 * Controlled concurrency checks for running multiple board tasks in parallel across isolated git worktrees.
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import type { TaskRecord } from './store_types.js';

export const MAX_CONCURRENT_TASKS_LIMIT = 8;

/** Normalizes a task's target directory to a clean POSIX relative scope path; `.` acts as a full-repo barrier. */
export function normalizeScopePath(raw: string | undefined | null): string {
  if (!raw) return '.';
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return '.';
  const posix = path.posix.normalize(cleaned).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!posix || posix === '.' || posix === '..' || posix.startsWith('../')) return '.';
  return posix;
}

/** True when two POSIX scope paths are equal, ancestor/descendant of each other, or either is the full-repo barrier `.`. */
export function pathsOverlap(a: string | undefined | null, b: string | undefined | null): boolean {
  const na = normalizeScopePath(a);
  const nb = normalizeScopePath(b);
  if (na === '.' || nb === '.') return true;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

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
  const candidateScope = normalizeScopePath(candidate.targetDirectory);
  for (const active of running) {
    if (active.id === candidate.id) continue;
    const activeRoot = path.resolve(active.workspaceRoot ?? fallbackRoot);
    if (activeRoot !== candidateRoot) continue;
    if (!isGit(candidateRoot)) {
      return {
        ok: false,
        reason: `Workspace '${candidateRoot}' is not a git repo, so two tasks cannot run in it at the same time`,
      };
    }
    const activeScope = normalizeScopePath(active.targetDirectory);
    if (pathsOverlap(activeScope, candidateScope)) {
      return {
        ok: false,
        reason: `Scope '${candidateScope}' overlaps active task '${active.id}' ('${activeScope}')`,
      };
    }
  }
  return { ok: true };
}
