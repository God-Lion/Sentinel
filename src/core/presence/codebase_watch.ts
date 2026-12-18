/**
 * Seraph notices when the repository she lives in changes (a `git pull`, a commit, a checkout, a merged worktree branch, an
 * `update.sh` deploy) instead of waiting to be told to look again.
 *
 * Every poll compares `HEAD` of each watched checkout with the last one seen (kept in the idle store, so a pull done while the
 * server was down is noticed at the next start). A change, or a `workspace.changed` burst, is debounced; then one **change delta
 * digest** is built from `git diff --name-status base..head`, remembered, and announced as `codebase.updated` on the presence bus.
 * The digest is bounded (a few paths and subsystems), so it can sit in a small model's prompt. It never creates a board task.
 *
 * What it does not look at: dependencies, build output, databases, logs, the graph's own output, git internals, and anything that
 * could hold a secret. Index refreshes write to those places, so they cannot feed the watcher or restart the server.
 *
 * Settings: PIPELINE_CODEBASE_WATCH (0 turns it off), PIPELINE_CODEBASE_WATCH_ROOTS, PIPELINE_CODEBASE_WATCH_POLL_MS,
 * PIPELINE_CODEBASE_WATCH_DEBOUNCE_MS, PIPELINE_CODEBASE_WATCH_COOLDOWN_MS (see .env.example).
 */
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PresenceBus } from './bus.js';
import { triageCodebaseDelta, type DeltaRiskBrief, type DeltaTriageOptions } from './delta_triage.js';
import { IGNORED_DIRS } from './workspace_watch.js';

const execFileAsync = promisify(execFile);

/** Folders that only ever hold output or state of this very server, on top of the watcher's own list. */
const NOISE_DIRS: ReadonlySet<string> = new Set([...IGNORED_DIRS, 'logs', '.pipeline', 'colab-logs', 'workspace', 'models', 'screenshots', 'archive']);
const SECRET_FILE = /(^|\/)(\.env(\..*)?|\.env\.mnemory|assistant\.mcp\.json|.*\.(pem|key|p12|pfx|crt)|id_(rsa|ed25519)|credentials(\..*)?)$/i;
const NOISE_FILE = /\.(log|tmp|swp|swx|lock|db|db-wal|db-shm|db-journal)$/i;

/** Whether a path (relative to the repo) is worth telling anyone about. */
export function isCodebasePath(relativePath: string): boolean {
  const path = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.slice(0, -1).some((p) => NOISE_DIRS.has(p))) return false;
  const name = parts[parts.length - 1];
  return (!SECRET_FILE.test(path) || /\.env\.example$/.test(path)) && !NOISE_FILE.test(name);
}

export interface CodebaseDelta {
  root: string;
  branch: string;
  baseSha: string;
  headSha: string;
  commits: number;
  at: number;
  added: number;
  modified: number;
  deleted: number;
  /** Total files after filtering; `changedFiles` holds only the first few. */
  files: number;
  changedFiles: string[];
  subsystems: string[];
  /** Read-only blast-radius and policy risk brief for this delta. */
  triage?: DeltaRiskBrief;
}

export type GitRunner = (root: string, args: string[]) => Promise<string>;

const defaultGit: GitRunner = async (root, args) => (await execFileAsync('git', args, { cwd: root, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })).stdout;

const MAX_LISTED = 8;
const MAX_SUBSYSTEMS = 5;

/** Which part of the system a path belongs to: `src/core/<module>`, `profiles/<id>`, else its first folder. */
export function subsystemOf(path: string): string {
  const p = path.split('/').filter(Boolean);
  if (p.length <= 1) return '.';
  if (p[0] === 'src' && p[1] === 'core' && p.length > 3) return `src/core/${p[2]}`;
  if (p[0] === 'src' && p[1] === 'profiles' && p.length > 3) return `profiles/${p[2]}`;
  return p[0];
}

const short = (sha: string) => sha.slice(0, 7);

/** The digest of what changed between two commits. Undefined when nothing worth telling changed (or the base is unknown). */
export async function computeDelta(
  root: string,
  baseSha: string,
  headSha: string,
  git: GitRunner = defaultGit,
  now = Date.now(),
  triageOptions?: DeltaTriageOptions
): Promise<CodebaseDelta | undefined> {
  const run = (...args: string[]) => git(root, args);
  const branch = (await run('rev-parse', '--abbrev-ref', 'HEAD').catch(() => '')).trim() || 'HEAD';
  let rows: string[];
  try {
    rows = (await run('diff', '--name-status', '--no-renames', '-z', baseSha, headSha)).split('\0').filter(Boolean);
  } catch {
    return undefined;
  }
  let added = 0;
  let modified = 0;
  let deleted = 0;
  const paths: string[] = [];
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const [status, path] = [rows[i], rows[i + 1]];
    if (!isCodebasePath(path)) continue;
    paths.push(path);
    if (status.startsWith('A')) added++;
    else if (status.startsWith('D')) deleted++;
    else modified++;
  }
  if (paths.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const p of paths) counts.set(subsystemOf(p), (counts.get(subsystemOf(p)) ?? 0) + 1);
  const subsystems = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_SUBSYSTEMS).map(([name]) => name);
  const commits = Number((await run('rev-list', '--count', `${baseSha}..${headSha}`).catch(() => '0')).trim()) || 0;
  const triage = await triageCodebaseDelta(root, paths, triageOptions);
  return { root, branch, baseSha, headSha, commits, at: now, added, modified, deleted, files: paths.length, changedFiles: paths.slice(0, MAX_LISTED), subsystems, triage };
}

/** One bounded paragraph about a delta, for a chat prompt or an intake packet. */
export function formatCodebaseDelta(delta: CodebaseDelta, maxChars = 360): string {
  const counts = [delta.added && `+${delta.added}`, delta.modified && `~${delta.modified}`, delta.deleted && `-${delta.deleted}`].filter(Boolean).join(' ');
  const head = `${delta.branch} ${short(delta.baseSha)}..${short(delta.headSha)}: ${delta.commits} commit(s), ${delta.files} file(s) (${counts})`;
  const where = delta.subsystems.length ? ` in ${delta.subsystems.join(', ')}` : '';
  const more = delta.files > delta.changedFiles.length ? ', …' : '';
  const risk = delta.triage && delta.triage.riskTier !== 'low' ? ` | risk ${delta.triage.summary}` : '';
  const text = `${head}${where}; e.g. ${delta.changedFiles.slice(0, 4).join(', ')}${more}${risk}`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

const latest = new Map<string, CodebaseDelta>();
const DIGEST_TTL_MS = 24 * 60 * 60 * 1000;

/** Remembers a digest where chat and intake can read it. */
export function recordCodebaseDelta(delta: CodebaseDelta): void {
  latest.set(resolve(delta.root), delta);
}

export function resetCodebaseDeltas(): void {
  latest.clear();
}

/** The newest digest for a checkout (or the newest of all), if it is recent enough to still be news. */
export function getLatestCodebaseDelta(root?: string, now = Date.now()): CodebaseDelta | undefined {
  const pool = root ? [latest.get(resolve(root))] : [...latest.values()];
  const newest = pool.filter((d): d is CodebaseDelta => Boolean(d)).sort((a, b) => b.at - a.at)[0];
  return newest && now - newest.at <= DIGEST_TTL_MS ? newest : undefined;
}

/** The "Recent codebase changes" line for a prompt, or undefined when there is nothing recent. */
export function recentCodebaseChanges(root?: string, maxChars = 360): string | undefined {
  const delta = getLatestCodebaseDelta(root) ?? (root ? getLatestCodebaseDelta() : undefined);
  return delta ? formatCodebaseDelta(delta, maxChars) : undefined;
}

export interface CodebaseStore {
  put(ns: string, key: string, value: unknown): void;
  get?<T = unknown>(ns: string, key: string): T | undefined;
}

export interface CodebaseWatcherOptions {
  bus: PresenceBus;
  roots: () => string[];
  store?: CodebaseStore;
  pollMs?: number;
  debounceMs?: number;
  /** At least this long between two announcements for one checkout; changes in between are announced together. */
  cooldownMs?: number;
  git?: GitRunner;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

const NS = 'codebase';

interface Slot {
  seen?: string;
  /** Where the not-yet-announced changes start. */
  base?: string;
  timer?: ReturnType<typeof setTimeout>;
  lastPublishAt: number;
}

export class CodebaseWatcher {
  private readonly bus: PresenceBus;
  private readonly roots: () => string[];
  private readonly store?: CodebaseStore;
  private readonly pollMs: number;
  private readonly debounceMs: number;
  private readonly cooldownMs: number;
  private readonly git: GitRunner;
  private readonly now: () => number;
  private readonly log: NonNullable<CodebaseWatcherOptions['log']>;
  private readonly slots = new Map<string, Slot>();
  private poller?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private stopped = false;

  constructor(options: CodebaseWatcherOptions) {
    this.bus = options.bus;
    this.roots = options.roots;
    this.store = options.store;
    this.pollMs = Math.max(1000, options.pollMs ?? 15_000);
    this.debounceMs = Math.max(0, options.debounceMs ?? 3000);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 60_000);
    this.git = options.git ?? defaultGit;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[CodebaseWatch] ${message}`));
  }

  /** Starts watching every root that is a git checkout. Returns how many are. */
  async start(): Promise<number> {
    for (const raw of this.roots()) {
      const root = resolve(raw);
      if (this.slots.has(root)) continue;
      const head = await this.head(root);
      if (this.stopped) return 0;
      if (!head) {
        this.log('info', `${root}: not a git checkout, not watching its commits`);
        continue;
      }
      const persisted = this.store?.get?.<string>(NS, `seen:${root}`);
      const delta = this.store?.get?.<CodebaseDelta>(NS, `delta:${root}`);
      if (delta) recordCodebaseDelta(delta);
      this.slots.set(root, { seen: persisted ?? head, lastPublishAt: 0 });
      this.log('info', `watching commits of ${root} at ${short(head)}`);
      // A pull done while the server was down (update.sh stops it) is announced now
      if (persisted && persisted !== head) this.schedule(root, persisted);
      else this.persistSeen(root, head);
    }
    if (this.slots.size > 0) {
      this.poller = setInterval(() => void this.pollAll(), this.pollMs);
      this.poller.unref?.();
      // Files changing under the workspace watcher are a hint that a checkout or a pull may be under way
      this.unsubscribe = this.bus.subscribe((event) => {
        if (event.kind === 'workspace.changed') void this.poll(resolve(event.workspace));
      });
    }
    return this.slots.size;
  }

  stop(): void {
    this.stopped = true;
    if (this.poller) clearInterval(this.poller);
    this.poller = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const slot of this.slots.values()) if (slot.timer) clearTimeout(slot.timer);
    this.slots.clear();
  }

  get watching(): string[] {
    return [...this.slots.keys()];
  }

  async pollAll(): Promise<void> {
    for (const root of this.slots.keys()) await this.poll(root);
  }

  /** Looks at HEAD once; a change starts the debounce. */
  async poll(root: string): Promise<void> {
    const slot = this.slots.get(root);
    if (!slot) return;
    const head = await this.head(root);
    if (head && head !== slot.seen) this.schedule(root, slot.base ?? slot.seen);
  }

  private schedule(root: string, base: string | undefined): void {
    const slot = this.slots.get(root);
    if (!slot) return;
    slot.base ??= base;
    if (slot.timer) clearTimeout(slot.timer);
    // A rebase or a checkout is many HEAD moves: wait until it is quiet, and not sooner than the cooldown after the last notice
    const sinceLast = this.now() - slot.lastPublishAt;
    const wait = Math.max(this.debounceMs, slot.lastPublishAt ? this.cooldownMs - sinceLast : 0);
    slot.timer = setTimeout(() => void this.flush(root), wait);
    slot.timer.unref?.();
  }

  /** Builds and announces the digest of everything since the last announcement. Public for tests. */
  async flush(root: string): Promise<CodebaseDelta | undefined> {
    const slot = this.slots.get(root);
    if (!slot) return undefined;
    slot.timer = undefined;
    const head = await this.head(root);
    const base = slot.base ?? slot.seen;
    slot.base = undefined;
    if (!head || !base || head === slot.seen) return undefined;
    slot.seen = head;
    this.persistSeen(root, head);
    const delta = await computeDelta(root, base, head, this.git, this.now());
    if (!delta) return undefined;
    slot.lastPublishAt = this.now();
    recordCodebaseDelta(delta);
    try {
      this.store?.put(NS, `delta:${root}`, delta);
    } catch {
      // Best effort: the digest is still in memory
    }
    this.bus.publish({
      kind: 'codebase.updated',
      workspace: root,
      branch: delta.branch,
      baseSha: delta.baseSha,
      headSha: delta.headSha,
      commits: delta.commits,
      files: delta.files,
      sample: delta.changedFiles.slice(0, 5),
      subsystems: delta.subsystems,
      ...(delta.triage && {
        riskTier: delta.triage.riskTier,
        riskDomains: delta.triage.riskDomains,
        affectedNodes: delta.triage.affectedNodeCount,
        sensitiveProfiles: delta.triage.sensitiveProfiles,
      }),
    });
    return delta;
  }

  private persistSeen(root: string, sha: string): void {
    try {
      this.store?.put(NS, `seen:${root}`, sha);
    } catch (err) {
      this.log('warn', `${root}: could not remember ${short(sha)}: ${(err as Error)?.message ?? err}`);
    }
  }

  private async head(root: string): Promise<string | undefined> {
    try {
      return (await this.git(root, ['rev-parse', 'HEAD'])).trim() || undefined;
    } catch {
      return undefined;
    }
  }
}
