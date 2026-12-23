/**
 * Disposable Git worktree validation and fast-forward merge gate for self-modification proposals.
 *
 * All proposed writes are applied and verified inside `.pipeline/worktrees/improve-<id>-<stamp>`
 * on a temporary branch. The main checkout is never written directly, and changes are merged only
 * via `git merge --ff-only` when the base commit has not moved and the working tree is clean.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { evaluatePath } from '../runtime/change_policy.js';
import {
  commitStaged,
  createWorktree,
  hasStagedChanges,
  removeWorktree,
  stageChanges,
  type Worktree,
} from '../runtime/worktree.js';
import { matchLineEndings, pnpm } from './service_helpers.js';

const execFileAsync = promisify(execFile);

const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });

export interface WorktreeFileWrite {
  path: string;
  content: string;
}

export interface WorktreeValidationOptions {
  repoRoot: string;
  proposalId: number | string;
  writes: readonly WorktreeFileWrite[];
  commitMessage: string;
  testFiles?: readonly string[];
  skipQualityGate?: boolean;
  mergeFastForward?: boolean;
  keepBranchOnFailure?: boolean;
  verifyCommand?: (worktreePath: string) => Promise<{ ok: boolean; detail?: string }>;
}

export interface WorktreeGateResult {
  ok: boolean;
  merged: boolean;
  branch: string;
  baseCommit: string;
  candidateCommit?: string;
  headAfter?: string;
  worktreeRemoved: boolean;
  errors: string[];
  cleanupProblems: string[];
}

function normalizeWritePath(raw: string): string {
  return path.posix.normalize(raw.replace(/\\/g, '/')).replace(/^\/+/, '');
}

function validateWrites(writes: readonly WorktreeFileWrite[]): string[] {
  const errors: string[] = [];
  if (!writes || writes.length === 0) {
    errors.push('No file writes provided for worktree validation.');
    return errors;
  }
  for (const write of writes) {
    const raw = (write.path ?? '').trim();
    if (!raw) {
      errors.push('Write target path cannot be empty.');
      continue;
    }
    const normRaw = raw.replace(/\\/g, '/');
    if (normRaw.startsWith('/') || /^[A-Za-z]:/.test(normRaw) || normRaw.includes('..')) {
      errors.push(`Refused unsafe target path "${write.path}".`);
      continue;
    }
    const norm = normalizeWritePath(normRaw);
    if (norm.startsWith('src/core/improvement/profiles/improver/')) {
      errors.push(`The improver profile cannot modify "${norm}".`);
      continue;
    }
    const verdict = evaluatePath(norm);
    if (verdict.decision === 'DENY') {
      errors.push(`Policy denied writing to "${norm}": ${verdict.reason}`);
    }
  }
  return errors;
}

async function runDefaultGate(worktreePath: string, testFiles?: readonly string[]): Promise<{ ok: boolean; detail?: string }> {
  const typecheck = await pnpm(['exec', 'tsc', '--noEmit'], worktreePath);
  if (typecheck.status !== 0) {
    return { ok: false, detail: `Typecheck failed: ${(typecheck.stderr || typecheck.stdout).trim().slice(0, 400)}` };
  }
  if (testFiles && testFiles.length > 0) {
    const tests = await pnpm(['exec', 'vitest', 'run', ...testFiles], worktreePath);
    if (tests.status !== 0) {
      return { ok: false, detail: `Tests failed: ${(tests.stderr || tests.stdout).trim().slice(0, 400)}` };
    }
  }
  const boundaries = await pnpm(['boundaries'], worktreePath);
  if (boundaries.status !== 0) {
    return { ok: false, detail: `Boundary check failed: ${(boundaries.stderr || boundaries.stdout).trim().slice(0, 400)}` };
  }
  return { ok: true };
}

async function deleteBranchQuiet(repoRoot: string, branch: string, force: boolean): Promise<string[]> {
  try {
    await git(repoRoot, 'branch', force ? '-D' : '-d', branch);
    return [];
  } catch (err) {
    const msg = String((err as { stderr?: string })?.stderr ?? err);
    if (/not found/i.test(msg)) return [];
    return [`branch ${branch}: ${msg.trim()}`];
  }
}

async function writeFilesIntoWorktree(worktreePath: string, writes: readonly WorktreeFileWrite[]): Promise<void> {
  const resolvedBase = path.resolve(worktreePath);
  for (const write of writes) {
    const norm = normalizeWritePath(write.path);
    const full = path.resolve(resolvedBase, norm);
    if (!full.startsWith(resolvedBase + path.sep)) {
      throw new Error(`Resolved path escapes worktree: ${write.path}`);
    }
    await fs.mkdir(path.dirname(full), { recursive: true });
    const content = existsSync(full) ? matchLineEndings(readFileSync(full, 'utf8'), write.content) : write.content;
    await fs.writeFile(full, content, 'utf8');
  }
}

async function tryFastForwardMerge(repoRoot: string, branch: string, baseCommit: string): Promise<{ ok: boolean; headAfter?: string; error?: string }> {
  const currentHead = (await git(repoRoot, 'rev-parse', 'HEAD')).stdout.trim();
  if (currentHead !== baseCommit) {
    return { ok: false, error: `non-fast-forward: base HEAD moved from ${baseCommit} to ${currentHead}` };
  }
  await git(repoRoot, 'merge', '--ff-only', branch);
  const headAfter = (await git(repoRoot, 'rev-parse', 'HEAD')).stdout.trim();
  return { ok: true, headAfter };
}

async function preflightRepo(repoRoot: string, mergeFastForward: boolean): Promise<{ ok: boolean; baseCommit: string; error?: string }> {
  try {
    const inside = (await git(repoRoot, 'rev-parse', '--is-inside-work-tree')).stdout.trim();
    if (inside !== 'true') return { ok: false, baseCommit: '', error: `Not a git work tree: ${repoRoot}` };
  } catch (err) {
    return { ok: false, baseCommit: '', error: `Not a git repository: ${(err as Error).message}` };
  }
  const baseCommit = (await git(repoRoot, 'rev-parse', 'HEAD')).stdout.trim();
  if (mergeFastForward) {
    const status = (await git(repoRoot, 'status', '--porcelain')).stdout.trim();
    if (status.length > 0) {
      return { ok: false, baseCommit, error: 'Main checkout has uncommitted changes; refusing fast-forward merge.' };
    }
  }
  return { ok: true, baseCommit };
}

async function verifyStageAndCommit(
  worktree: Worktree,
  options: WorktreeValidationOptions
): Promise<{ candidateCommit?: string; error?: string }> {
  await writeFilesIntoWorktree(worktree.path, options.writes);
  if (options.verifyCommand) {
    const check = await options.verifyCommand(worktree.path);
    if (!check.ok) return { error: check.detail ?? 'Custom worktree verification failed.' };
  } else if (!options.skipQualityGate) {
    const check = await runDefaultGate(worktree.path, options.testFiles);
    if (!check.ok) return { error: check.detail ?? 'Default worktree quality gate failed.' };
  }
  await stageChanges(worktree);
  if (!(await hasStagedChanges(worktree))) {
    return { error: 'No changes staged in disposable worktree.' };
  }
  await commitStaged(worktree, options.commitMessage);
  const candidateCommit = (await git(worktree.path, 'rev-parse', 'HEAD')).stdout.trim();
  return { candidateCommit };
}

function failResult(branch: string, baseCommit: string, errors: string[]): WorktreeGateResult {
  return { ok: false, merged: false, branch, baseCommit, worktreeRemoved: true, errors, cleanupProblems: [] };
}

export async function validateAndMergeInWorktree(options: WorktreeValidationOptions): Promise<WorktreeGateResult> {
  const mergeFastForward = options.mergeFastForward !== false;
  const safeId = String(options.proposalId).replace(/[^a-zA-Z0-9_-]/g, '-');
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
  const branch = `agent/improve-${safeId}-${stamp}`;
  const worktreePath = path.join(options.repoRoot, '.pipeline', 'worktrees', `improve-${safeId}-${stamp}`);

  const writeErrors = validateWrites(options.writes);
  if (writeErrors.length > 0) return failResult(branch, '', writeErrors);

  const preflight = await preflightRepo(options.repoRoot, mergeFastForward);
  if (!preflight.ok) return failResult(branch, preflight.baseCommit, [preflight.error!]);

  let worktree: Worktree | undefined;
  let worktreeRemoved = false;
  let candidateCommit: string | undefined;
  let merged = false;
  let headAfter: string | undefined;
  const errors: string[] = [];
  const cleanupProblems: string[] = [];

  try {
    worktree = await createWorktree(options.repoRoot, worktreePath, branch);
    const step = await verifyStageAndCommit(worktree, options);
    if (step.error) errors.push(step.error);
    candidateCommit = step.candidateCommit;

    cleanupProblems.push(...(await removeWorktree(worktree, { keepBranch: Boolean(candidateCommit) })));
    worktreeRemoved = true;

    if (errors.length === 0 && candidateCommit && mergeFastForward) {
      const ff = await tryFastForwardMerge(options.repoRoot, branch, preflight.baseCommit);
      if (!ff.ok) errors.push(ff.error ?? 'Fast-forward merge failed.');
      else {
        merged = true;
        headAfter = ff.headAfter;
        cleanupProblems.push(...(await deleteBranchQuiet(options.repoRoot, branch, false)));
      }
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    if (worktree && !worktreeRemoved) {
      cleanupProblems.push(...(await removeWorktree(worktree, { keepBranch: Boolean(options.keepBranchOnFailure && candidateCommit) })));
      worktreeRemoved = true;
    } else if (worktreeRemoved && !merged && mergeFastForward && candidateCommit && !options.keepBranchOnFailure) {
      cleanupProblems.push(...(await deleteBranchQuiet(options.repoRoot, branch, true)));
    }
  }

  return {
    ok: errors.length === 0,
    merged,
    branch,
    baseCommit: preflight.baseCommit,
    ...(candidateCommit ? { candidateCommit } : {}),
    ...(headAfter ? { headAfter } : {}),
    worktreeRemoved,
    errors,
    cleanupProblems,
  };
}
