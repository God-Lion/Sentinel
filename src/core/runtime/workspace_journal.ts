/**
 * Workspace change journal: remembers the original state of every file an initiative touches so
 * a failed run can be rolled back completely.
 *
 * Two sources feed it:
 *  - `recordFile`  - called by the sandboxed write path before each write, which covers the
 *                    engineer's mutations and the LLM agents' own write tools;
 *  - `watchTree`   - brackets an external process (Claude Code) by snapshotting a directory tree
 *                    before and diffing it afterwards, which covers edits nothing else can see.
 *
 * The journal only deals in absolute paths that callers have already validated against the
 * sandbox. It deliberately imports nothing from tools.ts to avoid a dependency cycle.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { getRunScope } from './run_scope.js';
import type { FileChange } from './diff.js';

/** Directories that are never tracked (dependencies and build output). */
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache', 'graphify-out']);

/**
 * Folders an application writes while it runs (uploads, benchmark reports, logs, generated types). A tree snapshot around an external
 * process (Claude Code) would count whatever the live app wrote meanwhile as that process's change: it would count toward the
 * file limit, be restored to stale contents or deleted by a rollback, and fill the snapshot. Skipped at the top of the watched
 * tree only: a folder of that name inside the source (`app/services/storage/`) is code. `PIPELINE_JOURNAL_IGNORE_DIRS`
 * (comma separated) adds more. A file the agent writes itself is journaled by `recordFile` wherever it is, so this never
 * hides a deliberate write from rollback.
 */
const RUNTIME_DIRS = ['storage', 'tmp', 'logs', '.adonisjs'];

function runtimeDirs(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const extra = (env.PIPELINE_JOURNAL_IGNORE_DIRS ?? '').split(',').map((d) => d.trim()).filter(Boolean);
  return new Set([...RUNTIME_DIRS, ...extra]);
}

export const MAX_JOURNAL_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TREE_FILES = 5000;
export const MAX_TREE_BYTES = 100 * 1024 * 1024;

interface JournalEntry {
  existed: boolean;
  content?: Buffer | string;
}

interface TreeFile {
  size: number;
  mtimeMs: number;
  tooLarge?: boolean;
  content?: Buffer;
}

export interface TreeWatch {
  /** Diffs the tree against the initial snapshot, journals every change and returns the changed paths. */
  finish(): Promise<string[]>;
}

const isMissing = (err: any) => err?.code === 'ENOENT' || err?.code === 'ENOTDIR';

async function readEntry(absPath: string): Promise<JournalEntry> {
  try {
    const stats = await fs.stat(absPath);
    if (stats.size > MAX_JOURNAL_FILE_BYTES) {
      throw new Error(
        `Cannot journal '${absPath}': ${stats.size} bytes exceeds the ${MAX_JOURNAL_FILE_BYTES} byte rollback limit`
      );
    }
    return { existed: true, content: await fs.readFile(absPath) };
  } catch (err: any) {
    if (isMissing(err)) return { existed: false };
    throw err;
  }
}

export class WorkspaceJournal {
  /** First-seen (i.e. original) state per absolute path. */
  private entries = new Map<string, JournalEntry>();
  /** Files skipped by a tree snapshot because they were too large to restore. */
  public readonly untracked: string[] = [];
  private scanBytes = 0;
  /** Journal that was active when this one began; restored by `endWorkspaceJournal`. */
  public previous: WorkspaceJournal | null = null;

  get size(): number {
    return this.entries.size;
  }

  touchedPaths(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Paths whose current content differs from their original. A file an agent wrote and later
   * removed, or rewrote with identical bytes, is touched but not changed, and is not reported.
   */
  async changedPaths(): Promise<string[]> {
    const changed: string[] = [];
    for (const [file, original] of this.entries) {
      let stats: import('fs').Stats | null = null;
      try {
        stats = await fs.stat(file);
      } catch (err: any) {
        if (isMissing(err)) {
          if (original.existed) changed.push(file);
          continue;
        }
        throw err;
      }

      if (!original.existed) {
        // File did not exist initially, but exists on disk now -> changed (added)
        changed.push(file);
        continue;
      }

      const origBuf = original.content ? Buffer.from(original.content as Buffer) : Buffer.alloc(0);
      if (stats.size !== origBuf.length) {
        changed.push(file);
        continue;
      }

      if (stats.size > MAX_JOURNAL_FILE_BYTES) {
        changed.push(file);
        continue;
      }

      let currentBuf: Buffer;
      try {
        currentBuf = await fs.readFile(file);
      } catch {
        changed.push(file);
        continue;
      }

      if (!currentBuf.equals(origBuf)) {
        changed.push(file);
      }
    }
    return changed;
  }

  /**
   * What the run changed, file by file, with the original and the current text. Paths are relative to `root` (with `/`).
   * A file too large to read now, or one that is not text, is reported without content: it still counts as changed.
   */
  async changes(root: string): Promise<FileChange[]> {
    const out: FileChange[] = [];
    for (const [file, original] of this.entries) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      let stats: import('fs').Stats | null = null;
      try {
        stats = await fs.stat(file);
      } catch (err: any) {
        if (!isMissing(err)) throw err;
      }

      const nowExisted = stats !== null;
      if (!original.existed && !nowExisted) continue;

      if (!original.existed && nowExisted) {
        let after: Buffer | undefined;
        let binary = false;
        if (stats && stats.size <= MAX_JOURNAL_FILE_BYTES) {
          try {
            after = await fs.readFile(file);
            binary = after.subarray(0, 8000).includes(0);
          } catch {
            binary = true;
          }
        } else {
          binary = true;
        }
        out.push(binary ? { path: relative, status: 'added', binary: true } : { path: relative, status: 'added', binary: false, after: after?.toString('utf8') });
        continue;
      }

      if (original.existed && !nowExisted) {
        const before = Buffer.from(original.content as Buffer);
        const binary = before.subarray(0, 8000).includes(0);
        out.push(binary ? { path: relative, status: 'deleted', binary: true } : { path: relative, status: 'deleted', binary: false, before: before.toString('utf8') });
        continue;
      }

      // Both existed: compare
      const before = Buffer.from(original.content as Buffer);
      if (stats && stats.size !== before.length) {
        let after: Buffer | undefined;
        let binary = before.subarray(0, 8000).includes(0);
        if (stats.size <= MAX_JOURNAL_FILE_BYTES) {
          try {
            after = await fs.readFile(file);
            if (!binary && after.subarray(0, 8000).includes(0)) binary = true;
          } catch {
            binary = true;
          }
        } else {
          binary = true;
        }
        out.push(binary ? { path: relative, status: 'modified', binary: true } : { path: relative, status: 'modified', binary: false, before: before.toString('utf8'), after: after?.toString('utf8') });
        continue;
      }

      // Same size: read and compare
      let after: Buffer;
      try {
        after = await fs.readFile(file);
      } catch {
        out.push({ path: relative, status: 'modified', binary: true });
        continue;
      }
      if (after.equals(before)) continue;

      const binary = [before, after].some((buf) => buf.subarray(0, 8000).includes(0));
      out.push(binary ? { path: relative, status: 'modified', binary: true } : { path: relative, status: 'modified', binary: false, before: before.toString('utf8'), after: after.toString('utf8') });
    }
    return out;
  }

  /** Records the pre-write state of a file. Only the first call per path has any effect. */
  async recordFile(absPath: string): Promise<void> {
    if (this.entries.has(absPath)) return;
    const entry = await readEntry(absPath);
    // Re-check after the await: a concurrent caller may have journaled the original first
    if (!this.entries.has(absPath)) this.entries.set(absPath, entry);
  }

  /**
   * Snapshots `absDir` so changes made by an external process can be journaled. Fails closed when
   * the tree is too large to snapshot, because a rollback promise we cannot keep is worse than
   * refusing to run.
   */
  async watchTree(absDir: string): Promise<TreeWatch> {
    const before = new Map<string, TreeFile>();
    this.scanBytes = 0;
    await this.scanTree(absDir, before, true);

    return {
      finish: async () => {
        const after = new Map<string, TreeFile>();
        await this.scanTree(absDir, after, false);
        const changed: string[] = [];

        for (const [file, prior] of before) {
          const current = after.get(file);
          if (!current) {
            if (prior.content !== undefined) {
              this.journalOriginal(file, { existed: true, content: prior.content });
            }
            changed.push(file);
          } else if (prior.tooLarge || current.tooLarge) {
            if (prior.size !== current.size || prior.mtimeMs !== current.mtimeMs) {
              changed.push(file);
            }
          } else if (await this.hasChanged(file, prior, current)) {
            this.journalOriginal(file, { existed: true, content: prior.content });
            changed.push(file);
          }
        }
        for (const [file, current] of after) {
          if (!before.has(file)) {
            if (!current.tooLarge) {
              this.journalOriginal(file, { existed: false });
            }
            changed.push(file);
          }
        }
        return changed;
      },
    };
  }

  /**
   * Restores every journaled file (deleting ones that did not exist before) and returns the paths
   * reverted. Every file is attempted; if any fail, an error listing them is thrown afterwards.
   */
  async rollback(): Promise<string[]> {
    const restored: string[] = [];
    const failures: string[] = [];

    for (const [file, entry] of [...this.entries].reverse()) {
      try {
        if (entry.existed) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, entry.content ?? '');
        } else {
          await fs.rm(file, { force: true });
        }
        restored.push(file);
      } catch (err: any) {
        failures.push(`${file}: ${err.message}`);
      }
    }

    if (failures.length > 0) {
      throw new Error(`Rollback incomplete (${restored.length} restored): ${failures.join('; ')}`);
    }
    return restored;
  }

  private journalOriginal(file: string, entry: JournalEntry): void {
    if (!this.entries.has(file)) this.entries.set(file, entry);
  }

  private async hasChanged(file: string, prior: TreeFile, current: TreeFile): Promise<boolean> {
    if (prior.size !== current.size) return true;
    if (prior.mtimeMs === current.mtimeMs) return false;
    // Same size but newer mtime: compare bytes to ignore no-op rewrites
    const now = await fs.readFile(file);
    return !prior.content || !Buffer.from(now).equals(prior.content);
  }

  private async scanTree(dir: string, out: Map<string, TreeFile>, withContent: boolean, skipRuntime: Set<string> | null = runtimeDirs()): Promise<void> {
    let entries: Array<{ name: string; isDirectory(): boolean; isSymbolicLink?(): boolean }>;
    try {
      entries = (await fs.readdir(dir, { withFileTypes: true })) as any;
    } catch (err: any) {
      if (isMissing(err)) return;
      throw err;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !skipRuntime?.has(entry.name)) await this.scanTree(full, out, withContent, null);
        continue;
      }

      const stats = await fs.stat(full);
      const tooLarge = stats.size > MAX_JOURNAL_FILE_BYTES;
      if (tooLarge && !this.untracked.includes(full)) {
        this.untracked.push(full);
      }

      const file: TreeFile = {
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        tooLarge,
      };
      if (withContent && !tooLarge) {
        file.content = Buffer.from(await fs.readFile(full));
      }
      out.set(full, file);

      if (withContent && !tooLarge) {
        this.scanBytes += stats.size;
        if (out.size > MAX_TREE_FILES || this.scanBytes > MAX_TREE_BYTES) {
          throw new Error(
            `Workspace too large to snapshot for rollback (limit ${MAX_TREE_FILES} files / ${MAX_TREE_BYTES} bytes); ` +
              `narrow the working directory`
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Active-journal registry (module-level, like the workspace root it protects)
// ---------------------------------------------------------------------------

let defaultJournal: WorkspaceJournal | null = null;

export function beginWorkspaceJournal(): WorkspaceJournal {
  const journal = new WorkspaceJournal();
  const scope = getRunScope();
  if (scope) {
    journal.previous = scope.journal ?? null;
    scope.journal = journal;
  } else {
    journal.previous = defaultJournal;
    defaultJournal = journal;
  }
  return journal;
}

export function endWorkspaceJournal(journal: WorkspaceJournal): void {
  const scope = getRunScope();
  if (scope) {
    if (journal.size > 0) (scope as { lastJournal?: WorkspaceJournal }).lastJournal = journal;
    if (scope.journal === journal) scope.journal = journal.previous;
  } else if (defaultJournal === journal) {
    defaultJournal = journal.previous;
  }
}

export function getActiveJournal(): WorkspaceJournal | null {
  const scope = getRunScope();
  return scope ? (scope.journal ?? null) : defaultJournal;
}

