/**
 * Read-only git state for chat grounding.
 *
 * Chat replies cannot run git, so a first-person "I pushed it" or a "the tree is clean" claim is either
 * unbacked or stale. This module reads branch, HEAD and dirty files once, so the reply pipeline can correct
 * those claims with facts instead of model prose. It never mutates the repository.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getWorkspaceRoot } from '../runtime/tools.js';

const execFileAsync = promisify(execFile);

export type GitExec = (root: string, args: string[]) => Promise<string>;

export const defaultGit: GitExec = async (root, args) =>
  (await execFileAsync('git', args, { cwd: root, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout;

/** A read-only snapshot of the workspace repo, for grounding chat statements about branch, commit or dirty state. */
export interface GitReceipt {
  /** The checked-out branch; undefined when HEAD is detached. */
  branch: string | undefined;
  headSha: string | undefined;
  dirtyFiles: number;
}

/** Reads the repo receipt; undefined when git or a repository is not readable in `root`. */
export async function readGitReceipt(options: { root?: string; git?: GitExec } = {}): Promise<GitReceipt | undefined> {
  const root = options.root ?? getWorkspaceRoot();
  const git = options.git ?? defaultGit;
  try {
    const headSha = (await git(root, ['rev-parse', '--short', 'HEAD'])).trim() || undefined;
    const branchName = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const status = await git(root, ['status', '--porcelain']);
    return {
      branch: branchName && branchName !== 'HEAD' ? branchName : undefined,
      headSha,
      dirtyFiles: status.split(/\r?\n/).filter((line) => line.trim()).length,
    };
  } catch {
    return undefined;
  }
}

/** One grounded line describing the repo receipt. */
export function renderGitReceipt(receipt: GitReceipt): string {
  const where = receipt.branch ? `branch \`${receipt.branch}\`` : 'a detached HEAD';
  const dirty = receipt.dirtyFiles === 0 ? 'clean tree' : `${receipt.dirtyFiles} uncommitted file(s)`;
  return `Git: ${where} at \`${receipt.headSha ?? 'unknown'}\`, ${dirty}`;
}
