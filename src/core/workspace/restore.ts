/**
 * Which folder a run works in when its task names none. A connected folder is only remembered by the process, so a restart (a
 * crash, a code reload in dev) put it back to `PIPELINE_WORKSPACE` (`./workspace`) until a browser connected again, and a run
 * that began before then wrote its files there. The registry in `db/workspaces` knows the folder that was connected last:
 * the server takes it as its working folder again when it starts.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { setRepoPath, setWorkspaceRoot } from '../runtime/tools.js';
import type { WorkspaceStore } from './store.js';

const isWithin = (root: string, candidate: string): boolean => {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

const isFolder = (folder: string): boolean => {
  try {
    return existsSync(folder) && statSync(folder).isDirectory();
  } catch {
    return false;
  }
};

function isEmptyLegacyDefaultWorkspace(
  candidate: string,
  env: NodeJS.ProcessEnv = process.env,
  legacyDefaultDir = './workspace',
): boolean {
  const configuredRaw = (env.PIPELINE_WORKSPACE || env.WORKSPACE || '').trim();
  if (!configuredRaw) return false;
  const legacyDefault = path.resolve(legacyDefaultDir);
  const configured = path.resolve(configuredRaw);
  if (configured === legacyDefault || path.resolve(candidate) !== legacyDefault) return false;
  try {
    return isFolder(configured) && readdirSync(configured).length > 0 && readdirSync(candidate).length === 0;
  } catch {
    return false;
  }
}

/**
 * Points the process at the most recently connected folder that still exists and that at least one hosted application may
 * target (`allowedRoots` is one list per application; an empty list allows any folder). Returns the folder, or undefined when
 * there is none and the default stays. Nothing is created on disk, and nothing is written to a ledger: no one connected.
 */
export function restoreWorkspaceRoot(
  store: WorkspaceStore,
  allowedRoots: string[][],
  options?: { env?: NodeJS.ProcessEnv; legacyDefaultDir?: string },
): string | undefined {
  let known;
  try {
    known = store.list();
  } catch {
    return undefined;
  }
  for (const workspace of known) {
    if (!isFolder(workspace.root) || isEmptyLegacyDefaultWorkspace(workspace.root, options?.env, options?.legacyDefaultDir)) continue;
    if (!allowedRoots.some((roots) => roots.length === 0 || roots.some((allowed) => isWithin(allowed, workspace.root)))) continue;
    const root = path.resolve(workspace.root);
    setWorkspaceRoot(root);
    setRepoPath(root);
    return root;
  }
  return undefined;
}
