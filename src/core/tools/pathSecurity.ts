/**
 * The workspace sandbox: what a path an agent (or the profile editor) hands in may point at.
 *
 * Two checks live here because they guard the same boundary, and share what makes it hold:
 * - `validateWorkspacePath` (sync) is the strict one, for a path that is supposed to be relative: it refuses anything that
 *   even looks like an escape (encoded traversal, drive letters, alternate data streams) and then follows links.
 * - `resolveWorkspacePath` and `assertNoSymlinkEscape` (the second is async) are the agent tools' pair: the first judges the
 *   text of a path, the second what it resolves to on disk. They accept absolute paths (a tool's working directory is one) and
 *   report with `Security Violation` errors that callers and tests match by text.
 * They are kept as separate checks on purpose: they differ in what they accept and in what they throw.
 */
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';

/**
 * Custom typed error thrown whenever a path traversal, null byte,
 * or symbolic link escape attempt is detected.
 */
export class WorkspaceSandboxViolation extends Error {
  public readonly code = 'WORKSPACE_SANDBOX_VIOLATION' as const;
  public readonly attemptedPath: string;
  public readonly workspaceRoot: string;

  constructor(message: string, attemptedPath: string, workspaceRoot: string) {
    super(`[Security Sandbox Violation] ${message} (Path: "${attemptedPath}", Root: "${workspaceRoot}")`);
    this.name = 'WorkspaceSandboxViolation';
    this.attemptedPath = attemptedPath;
    this.workspaceRoot = workspaceRoot;
    Object.setPrototypeOf(this, WorkspaceSandboxViolation.prototype);
  }
}

export interface PathValidationOptions {
  /** If true, asserts that the target exists on the filesystem. Default: false */
  readonly mustExist?: boolean;
  /** If true, checks the realpath of all ancestor directories if target does not yet exist. Default: true */
  readonly checkAncestors?: boolean;
}

export interface IWorkspaceSandboxValidator {
  validateWorkspacePath(
    workspaceRoot: string,
    relativeOrTargetPath: string,
    options?: PathValidationOptions
  ): string;
}

// ---- what both checks share

/** True when `candidate` is not inside `root`: it starts with `..` relative to it, or cannot be written relative to it at all. */
function leavesRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.startsWith('..') || path.isAbsolute(relative);
}

/** Where a link points. A relative link is relative to the folder that holds the link. */
function resolveLinkTarget(linkPath: string, rawLink: string): string {
  return path.isAbsolute(rawLink) ? path.resolve(rawLink) : path.resolve(path.dirname(linkPath), rawLink);
}

// ---- validateWorkspacePath (sync, strict)

type Fail = (message: string) => WorkspaceSandboxViolation;

/**
 * Resolves a target relative path against workspace root and verifies that
 * the canonical real path strictly resides within the workspace boundary.
 * Enforces zero symlink escapes, rejects absolute/drive paths, null bytes,
 * empty paths, NTFS alternate data streams, and URL-encoded directory traversal attempts.
 */
export function validateWorkspacePath(
  workspaceRoot: string,
  relativeOrTargetPath: string,
  options: PathValidationOptions = {}
): string {
  const fail: Fail = (message) => new WorkspaceSandboxViolation(message, relativeOrTargetPath, workspaceRoot);
  assertCleanPathText(relativeOrTargetPath, fail);

  const canonicalRoot = canonicalRootOf(workspaceRoot);
  const resolvedTarget = path.resolve(canonicalRoot, relativeOrTargetPath);
  if (leavesRoot(canonicalRoot, resolvedTarget)) throw fail('Relative traversal escapes workspace boundary');

  // The target may itself be a link, including a dangling one: where it points is checked even though nothing is there
  const linkedTo = escapingLinkTarget(resolvedTarget, canonicalRoot);
  if (linkedTo !== undefined) throw fail(`Symlink escape attempt blocked pointing to: ${linkedTo}`);

  // If path exists on disk, verify its real canonical path to defeat symlinks
  if (fs.existsSync(resolvedTarget)) {
    const canonicalTarget = fs.realpathSync(resolvedTarget);
    if (leavesRoot(canonicalRoot, canonicalTarget)) throw fail(`Symlink escape attempt blocked pointing to: ${canonicalTarget}`);
    return canonicalTarget;
  }

  if (options.mustExist) throw fail('Target path does not exist in workspace');

  // If target doesn't exist yet (e.g. for write operations), check ancestor lineage for symlinks
  if (options.checkAncestors !== false) assertAncestorsStayInside(resolvedTarget, canonicalRoot, fail);

  return resolvedTarget;
}

/** Refuses what is wrong with the text of a path alone, before the disk is looked at. */
function assertCleanPathText(input: string, fail: Fail): void {
  if (!input || !input.trim() || input.includes('\0')) throw fail('Null byte or empty path detected');

  // URL-decode check to block %2e%2e traversal, encoded null bytes, and path tricks
  if (input.includes('%')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(input);
    } catch {
      throw fail('Malformed URL-encoded path sequence detected');
    }
    if (decoded.includes('\0') || decoded.includes('..') || decoded.startsWith('/') || decoded.startsWith('\\')) {
      throw fail('Encoded path traversal or null byte detected');
    }
  }

  // Reject absolute paths, UNC paths, and Windows drive letters across all OS platforms
  const normalizedSlashes = input.replace(/\\/g, '/');
  if (path.isAbsolute(input) || normalizedSlashes.startsWith('/') || input.startsWith('\\') || /^[a-zA-Z]:/.test(input)) {
    throw fail('Absolute paths are strictly forbidden in sandbox');
  }

  // Block Windows NTFS alternate data streams and colon injection
  if (input.includes(':')) throw fail('Colons and alternate data streams are strictly forbidden');
}

/** The real path of the workspace root, or the root as given when it does not exist yet. */
function canonicalRootOf(workspaceRoot: string): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  try {
    return fs.realpathSync(resolvedRoot);
  } catch {
    return resolvedRoot;
  }
}

/** Where a link ends up: its real path, or, when that is gone (a dangling link), what it points at. */
function canonicalOrLinkTarget(linkPath: string): string {
  try {
    return fs.realpathSync(linkPath);
  } catch {
    return resolveLinkTarget(linkPath, fs.readlinkSync(linkPath));
  }
}

/** Where `candidate` points when it is a link (even a dangling one) that leaves the root; undefined when it is not, or does not exist. */
function escapingLinkTarget(candidate: string, canonicalRoot: string): string | undefined {
  try {
    if (!fs.lstatSync(candidate).isSymbolicLink()) return undefined;
    const canonical = canonicalOrLinkTarget(candidate);
    return leavesRoot(canonicalRoot, canonical) ? canonical : undefined;
  } catch {
    // Nothing there, or it cannot be read: there is no link to follow
    return undefined;
  }
}

/** For a target that does not exist yet: every folder above it, up to the first one that exists, must resolve inside the root. */
function assertAncestorsStayInside(resolvedTarget: string, canonicalRoot: string, fail: Fail): void {
  let parent = path.dirname(resolvedTarget);
  while (parent && parent !== canonicalRoot && parent !== path.dirname(parent)) {
    const linkedTo = escapingLinkTarget(parent, canonicalRoot);
    if (linkedTo !== undefined) throw fail(`Ancestor symlink resolves outside workspace root: ${linkedTo}`);

    if (fs.existsSync(parent)) {
      const canonicalParent = fs.realpathSync(parent);
      if (leavesRoot(canonicalRoot, canonicalParent)) throw fail(`Ancestor directory resolves outside workspace root: ${canonicalParent}`);
      return;
    }
    parent = path.dirname(parent);
  }
}

export class WorkspaceSandboxValidator implements IWorkspaceSandboxValidator {
  public validateWorkspacePath(
    workspaceRoot: string,
    relativeOrTargetPath: string,
    options?: PathValidationOptions
  ): string {
    return validateWorkspacePath(workspaceRoot, relativeOrTargetPath, options);
  }
}

export const workspaceSandboxValidator = new WorkspaceSandboxValidator();

// ---- resolveWorkspacePath and assertNoSymlinkEscape (the agent tools' pair)

/**
 * Resolves userPath within workspaceRoot and prevents path traversal attacks,
 * null byte injection, and directory escaping.
 */
export function resolveWorkspacePath(
  workspaceRoot: string,
  userPath: string
): string {
  if (!userPath || userPath.includes('\0')) {
    throw new Error('Invalid path: null bytes or empty path');
  }

  // Reject absolute paths and leading slashes/drive letters
  if (path.isAbsolute(userPath) || userPath.startsWith('/') || userPath.startsWith('\\')) {
    // An agent that was handed (or guessed) an absolute path needs to know what to send instead
    const inside = path.isAbsolute(userPath) ? path.relative(path.resolve(workspaceRoot), path.resolve(userPath)) : '';
    const hint =
      inside && !inside.startsWith('..') && !path.isAbsolute(inside)
        ? `use the workspace-relative path '${inside.split(path.sep).join('/')}'`
        : `pass a path relative to the workspace root (${path.resolve(workspaceRoot)}), such as 'src/index.ts'`;
    throw new Error(`Path traversal detected: absolute paths are not permitted; ${hint}`);
  }

  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, userPath);
  if (leavesRoot(root, target)) throw new Error('Path traversal detected: path escapes workspace root');

  return target;
}

/** An error that says a link led out of the workspace. Its text is what callers and tests match on. */
const securityViolation = (message: string) => new Error(`Security Violation: ${message}`);
const isSecurityViolation = (err: unknown): boolean => typeof (err as Error)?.message === 'string' && (err as Error).message.includes('Security Violation');

/**
 * Validates that resolving target does not escape the workspace via symlink traversal.
 * A path that is not there yet is judged by what is there: a link it would be written through, and the folders above it.
 */
export async function assertNoSymlinkEscape(
  workspaceRoot: string,
  target: string
): Promise<void> {
  if (target.includes('\0') || workspaceRoot.includes('\0')) {
    throw new Error('Security Violation: Null byte detected in path');
  }
  try {
    await fsp.mkdir(workspaceRoot, { recursive: true });
  } catch {
    // Directory already exists or is root
  }
  const realRoot = await fsp.realpath(workspaceRoot);

  let realTarget: string;
  try {
    realTarget = await fsp.realpath(target);
  } catch (err: any) {
    if (err.code !== 'ENOENT') throw err;
    await assertDanglingLinkStaysInside(realRoot, target);
    await assertLineageStaysInside(realRoot, target);
    return;
  }

  if (leavesRoot(realRoot, realTarget)) throw securityViolation(`Symlink escape detected targeting '${realTarget}'`);
}

/** A target that is not there may still be a link pointing nowhere (or outside): where it points must be inside the root. */
async function assertDanglingLinkStaysInside(realRoot: string, target: string): Promise<void> {
  try {
    if (!(await fsp.lstat(target)).isSymbolicLink()) return;
    const resolvedLink = resolveLinkTarget(target, await fsp.readlink(target));
    if (leavesRoot(realRoot, resolvedLink)) throw securityViolation(`Symlink escape detected targeting '${resolvedLink}'`);
  } catch (err) {
    if (isSecurityViolation(err)) throw err;
  }
}

/** Each folder above the target, up to the first one that exists, must resolve inside the root. */
async function assertLineageStaysInside(realRoot: string, target: string): Promise<void> {
  const lineageViolation = (folder: string) => securityViolation(`Symlink escape detected in path lineage targeting '${folder}'`);
  let current = path.dirname(target);
  while (current && current !== path.dirname(current)) {
    try {
      if ((await fsp.lstat(current)).isSymbolicLink()) {
        const realParent = await fsp.realpath(current);
        if (leavesRoot(realRoot, realParent)) throw lineageViolation(current);
      }
    } catch (err) {
      if (isSecurityViolation(err)) throw err;
    }

    let realCurrent: string;
    try {
      realCurrent = await fsp.realpath(current);
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err;
      current = path.dirname(current);
      continue;
    }
    if (leavesRoot(realRoot, realCurrent)) throw lineageViolation(current);
    return;
  }
}
