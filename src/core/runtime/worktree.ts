
/**
 * The ephemeral git worktree a run works in: created before the run, gone after it.
 *
 * Three things went wrong with the inline version, and each has a rule here:
 *   - the worktree had no `node_modules`, so the build and tests it ran failed for that reason alone: the folder is linked in
 *     from the main checkout (a directory junction on Windows, which needs no administrator rights);
 *   - the branch of a run that did not finish stayed behind (`agent/task-*` piled up), and a retry of the same id then failed
 *     to create its own: a branch is deleted unless a commit was made on it, because that commit may be the only copy of the work;
 *   - removing a worktree that holds a link must never reach through the link: the link is removed on its own first, so the
 *     main checkout's `node_modules` is not touched whatever git does with links.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import * as path from 'path';
import { SANDBOX_INTEGRATION_BRANCH, SANDBOX_NAMESPACE, extractTaskIdFromBranch, isProbeBranch } from '../execution/git_attribution.js';

const execFileAsync = promisify(execFile);

const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

export interface Worktree {
  /** The main checkout the worktree belongs to. */
  repoRoot: string;
  path: string;
  branch: string;
  /** Whether `node_modules` was linked in. */
  dependenciesLinked: boolean;
}

/** Whatever an earlier run of the same id left: a worktree folder git no longer knows, or its branch. */
async function clearLeftovers(repoRoot: string, worktreePath: string, branch: string): Promise<void> {
  await git(repoRoot, 'worktree', 'prune').catch(() => undefined);
  if (await exists(worktreePath)) await removeWorktreeFolder(repoRoot, worktreePath);
  await git(repoRoot, 'branch', '-D', branch).catch(() => undefined);
}

/** Links `node_modules` from the main checkout so the worktree can build and test. Returns whether a link was made. */
async function linkDependencies(repoRoot: string, worktreePath: string): Promise<boolean> {
  const source = path.join(repoRoot, 'node_modules');
  const target = path.join(worktreePath, 'node_modules');
  if (!(await exists(source)) || (await exists(target))) return false;
  try {
    // 'junction' is the Windows directory link that needs no privilege; other systems ignore the argument and make a symlink
    await fs.symlink(source, target, 'junction');
    return true;
  } catch {
    return false;
  }
}

/** Removes the link (never what it points to), then the worktree. */
async function removeWorktreeFolder(repoRoot: string, worktreePath: string): Promise<void> {
  const link = path.join(worktreePath, 'node_modules');
  try {
    if ((await fs.lstat(link)).isSymbolicLink()) await fs.unlink(link).catch(() => fs.rmdir(link));
  } catch {
    // No link
  }
  await git(repoRoot, 'worktree', 'remove', '--force', worktreePath).catch(async () => {
    // Git no longer lists it (or the folder is half gone): drop the folder itself
    await fs.rm(worktreePath, { recursive: true, force: true });
    await git(repoRoot, 'worktree', 'prune').catch(() => undefined);
  });
}

/** Creates the worktree on a new branch from the current commit (or `baseRef`), with the dependencies linked. */
export async function createWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  options: { baseRef?: string } = {}
): Promise<Worktree> {
  await clearLeftovers(repoRoot, worktreePath, branch);
  const args = ['worktree', 'add', '-b', branch, worktreePath];
  if (options.baseRef) args.push(options.baseRef);
  await git(repoRoot, ...args);
  return { repoRoot, path: worktreePath, branch, dependenciesLinked: await linkDependencies(repoRoot, worktreePath) };
}

/**
 * The sandbox integration branch a run can start from, if it exists: the local one first, then `origin`'s.
 * It never fetches: a stale sandbox is the caller's decision (an explicit sync), not a silent network call.
 */
export async function resolveSandboxBase(repoRoot: string): Promise<string | undefined> {
  const candidates: Array<[string, string]> = [
    [`refs/heads/${SANDBOX_INTEGRATION_BRANCH}`, SANDBOX_INTEGRATION_BRANCH],
    [`refs/remotes/origin/${SANDBOX_INTEGRATION_BRANCH}`, `origin/${SANDBOX_INTEGRATION_BRANCH}`],
  ];
  for (const [ref, name] of candidates) {
    try {
      await git(repoRoot, 'rev-parse', '--verify', '--quiet', ref);
      return name;
    } catch {
      // try the next ref
    }
  }
  return undefined;
}

/**
 * Stages everything the run changed, but never the linked `node_modules`. A `.gitignore` that lists `node_modules/` already
 * covers the link; the unstage afterwards is for a repository that does not list it, where the link would otherwise be
 * committed (and pushed) as a file.
 */
export async function stageChanges(worktree: Worktree): Promise<void> {
  await git(worktree.path, 'add', '-A');
  if (worktree.dependenciesLinked) await git(worktree.path, 'rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', 'node_modules');
}

/** Whether anything is staged. Untracked leftovers (such as the `node_modules` link) do not count, unlike `git status --porcelain`. */
export async function hasStagedChanges(worktree: Pick<Worktree, 'path'>): Promise<boolean> {
  return (await git(worktree.path, 'diff', '--cached', '--name-only')).stdout.trim().length > 0;
}

/** Resolves the git identity used for automated agent commits so they stay distinct from the repo owner. */
export function resolveAgentGitIdentity(env: NodeJS.ProcessEnv = process.env): { name: string; email: string } {
  const name = (env.PIPELINE_GIT_AUTHOR_NAME || env.GIT_AUTHOR_NAME || 'synthetic-brain').trim() || 'synthetic-brain';
  const email =
    (env.PIPELINE_GIT_AUTHOR_EMAIL || env.GIT_AUTHOR_EMAIL || 'synthetic-brain@users.noreply.github.com').trim() ||
    'synthetic-brain@users.noreply.github.com';
  return { name, email };
}

/** Commits what is staged under the agent's own git identity (never the human owner's local git config). */
export async function commitStaged(worktree: Pick<Worktree, 'path'>, message: string): Promise<void> {
  const { name, email } = resolveAgentGitIdentity();
  await git(
    worktree.path,
    '-c', `user.name=${name}`,
    '-c', `user.email=${email}`,
    'commit',
    '-m', message
  );
}

/**
 * Removes the worktree and, unless `keepBranch`, its branch. Keep the branch when a commit was made on it: if the push failed
 * it is the only copy of the work. Never throws; returns what it could not clean up.
 */
export async function removeWorktree(worktree: Worktree, options: { keepBranch: boolean }): Promise<string[]> {
  const problems: string[] = [];
  try {
    await removeWorktreeFolder(worktree.repoRoot, worktree.path);
  } catch (err) {
    problems.push(`worktree ${worktree.path}: ${(err as Error)?.message ?? err}`);
  }
  if (!options.keepBranch) {
    try {
      await git(worktree.repoRoot, 'branch', '-D', worktree.branch);
    } catch (err) {
      // Already gone is fine
      if (!/not found/i.test(String((err as { stderr?: string })?.stderr ?? err))) problems.push(`branch ${worktree.branch}: ${(err as Error)?.message ?? err}`);
    }
  }
  return problems;
}

export interface ReapWorktreesResult {
  removedWorktrees: string[];
  removedBranches: string[];
  keptBranchesWithCommits: string[];
  problems: string[];
}

/**
 * Reaps orphaned `.pipeline/worktrees/run-*` directories and empty `agent/task-*`, `agent/<profile>/...` and
 * `dev/agents/sandbox/*` run branches left behind by crashed or killed runs. The sandbox integration branch
 * itself is never touched. Active tasks in `activeTaskIds` are skipped, and any branch with commits ahead of
 * `HEAD` is preserved so unpushed work is never lost.
 */
export async function reapOrphanedWorktrees(
  repoRoot: string,
  options: { activeTaskIds?: ReadonlySet<string> } = {}
): Promise<ReapWorktreesResult> {
  const result: ReapWorktreesResult = {
    removedWorktrees: [],
    removedBranches: [],
    keptBranchesWithCommits: [],
    problems: [],
  };
  const resolvedRoot = path.resolve(repoRoot);
  if (!(await exists(path.join(resolvedRoot, '.git')))) return result;

  const active = options.activeTaskIds ?? new Set<string>();
  await git(resolvedRoot, 'worktree', 'prune').catch(() => undefined);

  const worktreesDir = path.join(resolvedRoot, '.pipeline', 'worktrees');
  try {
    const entries = await fs.readdir(worktreesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
      const taskId = entry.name.slice(4);
      if (active.has(taskId)) continue;
      const fullPath = path.join(worktreesDir, entry.name);
      try {
        await removeWorktreeFolder(resolvedRoot, fullPath);
        result.removedWorktrees.push(entry.name);
      } catch (err) {
        result.problems.push(`worktree ${entry.name}: ${(err as Error)?.message ?? err}`);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      result.problems.push(`scan ${worktreesDir}: ${(err as Error)?.message ?? err}`);
    }
  }

  try {
    const { stdout } = await git(resolvedRoot, 'branch', '--list', 'agent/*', 'probe/*', `${SANDBOX_NAMESPACE}/*`, '--format=%(refname:short)');
    const branches = stdout
      .split(/\r?\n/)
      .map((b) => b.trim())
      .filter(Boolean);
    for (const branch of branches) {
      // The shared integration branch is not a run's leftovers: never reap it.
      if (branch === SANDBOX_INTEGRATION_BRANCH) continue;
      const taskId = extractTaskIdFromBranch(branch);
      if (active.has(taskId)) continue;
      try {
        if (!isProbeBranch(branch)) {
          const { stdout: countOut } = await git(resolvedRoot, 'rev-list', '--count', `HEAD..${branch}`);
          const ahead = Number(countOut.trim()) || 0;
          if (ahead > 0) {
            result.keptBranchesWithCommits.push(branch);
            continue;
          }
        }
        await git(resolvedRoot, 'branch', '-D', branch);
        result.removedBranches.push(branch);
      } catch (err) {
        if (!/not found/i.test(String((err as { stderr?: string })?.stderr ?? err))) {
          result.problems.push(`branch ${branch}: ${(err as Error)?.message ?? err}`);
        }
      }
    }
  } catch (err) {
    result.problems.push(`list branches: ${(err as Error)?.message ?? err}`);
  }

  return result;
}
