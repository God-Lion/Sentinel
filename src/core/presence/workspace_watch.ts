/**
 * Files changing in the workspace become events, instead of being found by the next batch job.
 *
 * Watches the workspace folder (recursively) and announces one `workspace.changed` per burst: changes are collected until things have
 * been quiet for `debounceMs` (or `maxWaitMs` has passed, so a long burst is still reported). Folders that change constantly and
 * mean nothing (node_modules, .git, the graph's own output, build output, the databases under db/) are ignored, so the watcher
 * cannot feed on its own consumers: refreshing a code graph writes graphify-out, and that is not a change.
 *
 * Opt-in (`PIPELINE_PRESENCE_WATCH=1`): a watcher holds a handle on the folder for as long as the server runs.
 */
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { PresenceBus } from './bus.js';

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'graphify-out',
  'db',
  'dist',
  'build',
  'coverage',
  '.next',
  '.cache',
  '.venv',
  '__pycache__',
  '.pnpm-store',
]);

const IGNORED_FILES = /(\.log|\.tmp|\.swp|\.swx|~|\.lock|\.db|\.db-wal|\.db-shm|\.db-journal)$/i;

/** Whether a path (relative to the watched folder) is a change worth announcing. */
export function isWatchedPath(relativePath: string): boolean {
  if (!relativePath) return false;
  const parts = relativePath.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.slice(0, -1).some((part) => IGNORED_DIRS.has(part)) || IGNORED_DIRS.has(parts[parts.length - 1])) return false;
  return !IGNORED_FILES.test(parts[parts.length - 1]);
}

export interface WorkspaceWatcherOptions {
  bus: PresenceBus;
  /** The folders to watch. Resolved when the watcher starts. */
  roots: () => string[];
  debounceMs?: number;
  maxWaitMs?: number;
  /** Test seam. */
  watch?: typeof fsWatch;
  log?: (level: 'info' | 'warn', message: string) => void;
}

const MAX_PENDING = 2000;

interface Pending {
  files: Set<string>;
  firstAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class WorkspaceWatcher {
  private readonly bus: PresenceBus;
  private readonly roots: () => string[];
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly watch: typeof fsWatch;
  private readonly log: NonNullable<WorkspaceWatcherOptions['log']>;
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly pending = new Map<string, Pending>();

  constructor(options: WorkspaceWatcherOptions) {
    this.bus = options.bus;
    this.roots = options.roots;
    this.debounceMs = Math.max(0, options.debounceMs ?? 2000);
    this.maxWaitMs = Math.max(this.debounceMs, options.maxWaitMs ?? 10_000);
    this.watch = options.watch ?? fsWatch;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[WorkspaceWatch] ${message}`));
  }

  /** Starts watching every root that exists. A root that cannot be watched is reported and left out. Returns how many are watched. */
  start(): number {
    for (const raw of this.roots()) {
      const root = resolve(raw);
      if (this.watchers.has(root)) continue;
      try {
        const watcher = this.watch(root, { recursive: true, persistent: false }, (_event, filename) => {
          if (filename) this.touch(root, String(filename));
        });
        watcher.on('error', (err) => {
          this.log('warn', `${root}: stopped watching: ${err.message}`);
          this.close(root);
        });
        this.watchers.set(root, watcher);
        this.log('info', `watching ${root}`);
      } catch (err) {
        this.log('warn', `${root}: cannot watch: ${(err as Error)?.message ?? err}`);
      }
    }
    return this.watchers.size;
  }

  stop(): void {
    for (const root of [...this.watchers.keys()]) this.close(root);
    for (const { timer } of this.pending.values()) if (timer) clearTimeout(timer);
    this.pending.clear();
  }

  get watching(): string[] {
    return [...this.watchers.keys()];
  }

  private close(root: string): void {
    try {
      this.watchers.get(root)?.close();
    } catch {
      // already closed
    }
    this.watchers.delete(root);
  }

  /** One file event. Public so a caller with its own source of changes (and the tests) can feed the same debounce. */
  touch(root: string, filename: string): void {
    const path = filename.split(sep).join('/');
    if (!isWatchedPath(path)) return;
    const now = Date.now();
    let pending = this.pending.get(root);
    if (!pending) {
      pending = { files: new Set(), firstAt: now };
      this.pending.set(root, pending);
    }
    if (pending.files.size < MAX_PENDING) pending.files.add(path);
    if (pending.timer) clearTimeout(pending.timer);
    // A burst that never goes quiet is still reported after maxWaitMs
    const wait = Math.max(0, Math.min(this.debounceMs, pending.firstAt + this.maxWaitMs - now));
    pending.timer = setTimeout(() => this.flush(root), wait);
    pending.timer.unref?.();
  }

  private flush(root: string): void {
    const pending = this.pending.get(root);
    if (!pending) return;
    this.pending.delete(root);
    const files = [...pending.files];
    if (files.length === 0) return;
    this.bus.publish({ kind: 'workspace.changed', workspace: root, files: files.length, sample: files.slice(0, 5) });
  }
}
