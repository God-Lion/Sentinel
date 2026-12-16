/**
 * Paths an agent may read but never change: the profiles that define it. A run can be pointed at any folder, including
 * the one that holds the profiles, so the protection lives on the write path instead of in a ban on folders.
 *
 * Imports nothing from tools.ts, which calls it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { getRunScope } from './run_scope.js';
import { WorkspaceJournal } from './workspace_journal.js';

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const fold = (p: string) => (CASE_INSENSITIVE ? p.toLowerCase() : p);

const within = (folder: string, candidate: string): boolean => {
  const rel = path.relative(fold(folder), fold(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** The path as the filesystem sees it: a symlink or junction in the existing part resolves, what does not exist yet stays. */
function canonical(target: string): string {
  const resolved = path.resolve(target);
  let existing = resolved;
  const tail: string[] = [];
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    tail.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  try {
    return path.join(fs.realpathSync(existing), ...tail);
  } catch {
    return resolved;
  }
}

/** Both spellings of each protected folder (as given, and as the filesystem resolves it), so neither a junction nor a relative path gets around it. */
const spellings = (folders: readonly string[]): string[] => folders.flatMap((f) => [path.resolve(f), canonical(f)]);

/** The protected folder holding `target` (or equal to it), if any. */
export function protectedFolderOf(target: string, folders: readonly string[] | undefined = getRunScope()?.protectedPaths): string | undefined {
  if (!folders || folders.length === 0) return undefined;
  const candidates = [path.resolve(target), canonical(target)];
  return spellings(folders).find((folder) => candidates.some((c) => within(folder, c)));
}

/** Protected folders located under `dir`: what a process started there could reach without this code seeing it. */
export function protectedFoldersUnder(dir: string, folders: readonly string[] | undefined = getRunScope()?.protectedPaths): string[] {
  if (!folders || folders.length === 0) return [];
  const roots = [path.resolve(dir), canonical(dir)];
  return [...new Set(spellings(folders).filter((folder) => roots.some((root) => within(root, folder) && fs.existsSync(folder))))];
}

export class ProtectedPathViolation extends Error {
  public readonly code = 'PROTECTED_PATH_VIOLATION' as const;
  constructor(target: string, folder: string) {
    super(`'${target}' is inside '${folder}', which holds the profiles that define the agents. Agents can read it but not change it. Edit profiles in the Profiles tab.`);
    this.name = 'ProtectedPathViolation';
    Object.setPrototypeOf(this, ProtectedPathViolation.prototype);
  }
}

/** Throws when this run may not change `target`. A no-op outside a run or when nothing is protected. */
export function assertWritable(target: string): void {
  const folder = protectedFolderOf(target);
  if (folder) throw new ProtectedPathViolation(target, folder);
}

/**
 * Runs an external process (one that edits files on its own, like Claude Code) and undoes anything it changed in the
 * protected folders under `cwd`. It cannot be stopped from writing there, only made to leave no trace.
 */
export async function withProtectedTrees<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const trees = protectedFoldersUnder(cwd);
  if (trees.length === 0) return run();

  const guard = new WorkspaceJournal();
  const watches = await Promise.all(trees.map((tree) => guard.watchTree(tree)));
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await run() };
  } catch (error) {
    outcome = { error };
  }
  const changed = (await Promise.all(watches.map((w) => w.finish()))).flat();
  if (changed.length > 0) {
    await guard.rollback();
    const names = changed.map((f) => path.relative(cwd, f) || f).slice(0, 5).join(', ');
    throw new ProtectedPathViolation(names, trees[0]);
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
