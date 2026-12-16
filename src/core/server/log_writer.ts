/**
 * Server-side log file, one per UTC day: `<dir>/agent-pipeline-YYYY-MM-DD.log`.
 *
 * Lines use the same sanitized format as the UI's exported log (`formatLogLine`), so a copied
 * console and the server file read alike. The date is UTC to match the ISO timestamps inside
 * the file. Logging is best effort: a full disk or a locked file must never fail a request.
 *
 * Hardware optimization (NVMe + 32 GB RAM): bursts of entries queued in the same turn are coalesced
 * in memory and flushed in a single sequential `fs.appendFile` per target daily file, while caching
 * directory creation so verbose runs do not repeat `mkdir` + `open` syscalls per line.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { formatLogLine, type LogFileEntry } from '../telemetry/log_file.js';
import type { ServerEvent } from './context.js';

/**
 * How much the server file records:
 * - `quiet`: warnings, errors and security events only.
 * - `standard`: lifecycle, node and tool summaries (the default).
 * - `verbose`: everything in `standard` plus full agent prompts and outputs, untruncated tool
 *   arguments and results, and the entity's thoughts, at `DEBUG` level.
 */
export type LogMode = 'quiet' | 'standard' | 'verbose';

export const DEFAULT_LOG_MODE: LogMode = 'standard';
const LOG_MODES: readonly LogMode[] = ['quiet', 'standard', 'verbose'];

export interface DailyLogWriterOptions {
  /** Directory for the log files. Created on first write. */
  dir: string;
  /** What to record. Defaults to `standard`. */
  mode?: LogMode;
  /** Days of history kept; older daily files are deleted. 0 keeps everything. Defaults to 30. */
  retentionDays?: number;
  /** Local hour (0-23) of the nightly prune. Defaults to 3. */
  pruneHour?: number;
  /** Clock override for tests. */
  now?: () => number;
}

export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_PRUNE_HOUR = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The same line written twice inside this window (an event and the console echo of it) is recorded once. */
const DUPLICATE_WINDOW_MS = 2000;
const MAX_RECENT_KEYS = 256;
/** Start of the writer's own failure notice, so mirroring the console can never feed it back into the file. */
export const LOG_WRITE_FAILED_PREFIX = 'Log file write failed';
/** Exactly the names this writer creates, so pruning can never touch anything else in the folder. */
const DAILY_LOG_PATTERN = /^agent-pipeline-(\d{4}-\d{2}-\d{2})\.log$/;

/** Milliseconds from `now` to the next local `hour`:00, always in the future. */
export function msUntilNextPrune(now: number, hour: number): number {
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now;
}

const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

export const dailyLogName = (at: number): string => `agent-pipeline-${utcDay(at)}.log`;

export class DailyLogWriter {
  readonly dir: string;
  readonly mode: LogMode;
  private readonly now: () => number;
  private readonly retentionDays: number;
  private readonly pruneHour: number;
  private pruneTimer: NodeJS.Timeout | null = null;
  /** Appends are batched in memory and drained sequentially so lines land in order with minimal NVMe syscalls. */
  private queue: Promise<void> = Promise.resolve();
  private draining = false;
  private dirReady = false;
  private readonly pending: Array<{ file: string; text: string }> = [];
  private warned = false;
  /** `component` + `message` of recent entries and when they were written, for `wasRecentlyWritten`. */
  private readonly recent = new Map<string, number>();

  constructor(options: DailyLogWriterOptions) {
    this.dir = path.resolve(options.dir);
    this.mode = options.mode ?? DEFAULT_LOG_MODE;
    this.now = options.now ?? Date.now;
    this.retentionDays = Math.max(0, Math.floor(options.retentionDays ?? DEFAULT_RETENTION_DAYS));
    const hour = Math.floor(options.pruneHour ?? DEFAULT_PRUNE_HOUR);
    this.pruneHour = hour >= 0 && hour <= 23 ? hour : DEFAULT_PRUNE_HOUR;
  }

  /** Path of the file an entry written now would go to. */
  currentFile(at: number = this.now()): string {
    return path.join(this.dir, dailyLogName(at));
  }

  write(entry: Omit<LogFileEntry, 'at'> & { at?: number }): void {
    const level = entry.level.toLowerCase();
    if (this.mode === 'quiet' && (level === 'info' || level === 'debug')) return;
    const at = entry.at ?? this.now();
    const text = `${formatLogLine({ ...entry, at })}\n`;
    const file = this.currentFile(at);
    this.remember(entry.component, entry.message);
    this.pending.push({ file, text });

    if (!this.draining) {
      this.draining = true;
      this.queue = this.queue.then(() => this.drainPending());
    }
  }

  private async drainPending(): Promise<void> {
    try {
      // Yield a microtask so synchronous bursts of log lines coalesce into a single NVMe write
      await Promise.resolve();
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, this.pending.length);
        let i = 0;
        while (i < batch.length) {
          const targetFile = batch[i].file;
          let combined = batch[i].text;
          i++;
          while (i < batch.length && batch[i].file === targetFile) {
            combined += batch[i].text;
            i++;
          }
          await this.appendBatch(targetFile, combined);
        }
      }
    } finally {
      this.draining = false;
      if (this.pending.length > 0) {
        this.draining = true;
        this.queue = this.queue.then(() => this.drainPending());
      }
    }
  }

  private async appendBatch(file: string, text: string): Promise<void> {
    try {
      if (!this.dirReady) {
        await fs.mkdir(this.dir, { recursive: true });
        this.dirReady = true;
      }
      await fs.appendFile(file, text, 'utf-8');
    } catch (err: any) {
      if (err?.code === 'ENOENT' && this.dirReady) {
        this.dirReady = false;
        try {
          await fs.mkdir(this.dir, { recursive: true });
          this.dirReady = true;
          await fs.appendFile(file, text, 'utf-8');
          return;
        } catch (retryErr: any) {
          err = retryErr;
        }
      }
      if (this.warned) return;
      this.warned = true;
      console.error(`${LOG_WRITE_FAILED_PREFIX} (${file}): ${err?.message ?? err}. Further failures are not reported.`);
    }
  }

  /** True when this exact component and message went into the file in the last couple of seconds. */
  wasRecentlyWritten(component: string, message: string): boolean {
    const at = this.recent.get(`${component}\u0000${message}`);
    return at !== undefined && this.now() - at <= DUPLICATE_WINDOW_MS;
  }

  private remember(component: string, message: string): void {
    const now = this.now();
    this.recent.set(`${component}\u0000${message}`, now);
    if (this.recent.size <= MAX_RECENT_KEYS) return;
    for (const [key, at] of this.recent) {
      if (now - at > DUPLICATE_WINDOW_MS) this.recent.delete(key);
    }
  }

  /**
   * Records one entry of the entity's internal monologue (its cognitive stream) at `DEBUG` level. Thoughts are
   * debugging detail, so only `verbose` keeps them. A thought can arrive twice, as the run event that produced it and
   * again from the monologue it was spoken into; the second copy is dropped.
   */
  writeThought(thought: { state: string; tone?: string; text: string; at?: number }, runId?: string): void {
    if (this.mode !== 'verbose') return;
    const text = thought.text.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const message = `${thought.state}${thought.tone ? `/${thought.tone}` : ''} ${text}`;
    if (this.wasRecentlyWritten('Thought', message)) return;
    this.write({ level: 'debug', component: 'Thought', message, runId, at: thought.at });
  }

  /**
   * Records a pipeline event in the daily file. In `standard` mode bulky agent output is left to
   * the UI stream; `verbose` writes it too, with the full prompt, tool arguments and results.
   */
  writeEvent(event: ServerEvent, runId?: string): void {
    const verbose = this.mode === 'verbose';
    /** Multi-line payloads go on their own indented lines under the entry that owns them. */
    const block = (label: string, text: string | undefined): string =>
      verbose && text ? `\n--- ${label} ---\n${text}\n--- end ${label} ---` : '';

    switch (event.type) {
      case 'log':
        return this.write({ level: event.level, component: event.component, message: event.message, runId });
      case 'node': {
        const detail = event.summary ? `: ${event.summary}` : '';
        const cached = event.cached ? ' (cached)' : '';
        return this.write({
          level: event.status === 'failed' ? 'error' : 'info',
          component: event.name,
          message: `${event.kind} ${event.status}${cached}${detail}${block('prompt', event.prompt)}${block('output', event.output)}`,
          runId,
        });
      }
      case 'tool': {
        const args = verbose && event.fullArgs ? event.fullArgs : event.args;
        return this.write({ level: 'info', component: event.agent, message: `tool ${event.tool} ${args}`, runId });
      }
      case 'tool_result': {
        const detail = verbose && event.fullDetail ? event.fullDetail : event.detail;
        const trivial = event.ok && /^(ok|success)$/i.test(detail) && !verbose;
        return this.write({
          level: event.ok ? 'info' : 'warn',
          component: event.agent,
          message: `tool ${event.tool} ${event.ok ? 'ok' : 'FAILED'} in ${event.ms}ms${trivial ? '' : `: ${detail}`}`,
          runId,
        });
      }
      case 'thought':
        return this.writeThought(event, runId);
    }
  }

  /**
   * Deletes daily files dated more than `retentionDays` days before `at`, and returns their names.
   * The current day is never deleted. `startPruning()` calls it at startup and every night.
   */
  async prune(at: number = this.now()): Promise<string[]> {
    if (this.retentionDays <= 0) return [];
    const cutoff = utcDay(at - this.retentionDays * DAY_MS);
    const today = utcDay(at);
    const removed: string[] = [];

    let entries;
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return removed; // nothing written yet
    }

    for (const entry of entries) {
      const day = DAILY_LOG_PATTERN.exec(entry.name)?.[1];
      // ISO dates sort lexically, so a string compare is a date compare
      if (!day || !entry.isFile() || day >= cutoff || day === today) continue;
      try {
        await fs.unlink(path.join(this.dir, entry.name));
        removed.push(entry.name);
      } catch {
        // locked or already gone: retried on the next day's prune
      }
    }
    return removed;
  }

  /**
   * Prunes now (catching up if the server was down overnight), then again every night at
   * `pruneHour` local time. The timer is unref'd, so it never keeps the process alive.
   */
  startPruning(): void {
    if (this.retentionDays <= 0 || this.pruneTimer) return;

    const run = () => void this.prune().catch(() => {});
    const arm = () => {
      this.pruneTimer = setTimeout(() => {
        run();
        arm();
      }, msUntilNextPrune(this.now(), this.pruneHour));
      this.pruneTimer.unref?.();
    };
    run();
    arm();
  }

  stopPruning(): void {
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = null;
  }

  /** Resolves once everything written so far is on disk. */
  async flush(): Promise<void> {
    while (this.draining || this.pending.length > 0) {
      await this.queue;
    }
  }
}

/** Where the server writes logs: `PIPELINE_LOG_DIR`, or `./logs` under the working directory. */
export function resolveLogDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIPELINE_LOG_DIR?.trim() || path.join(process.cwd(), 'logs');
}

/**
 * `PIPELINE_LOG_MODE`: `quiet`, `standard` or `verbose` (case-insensitive). `PIPELINE_LOG_VERBOSE=1`
 * is a shortcut for `verbose` when no mode is set. Anything else means `standard`.
 */
export function resolveLogMode(env: NodeJS.ProcessEnv = process.env): LogMode {
  const raw = env.PIPELINE_LOG_MODE?.trim().toLowerCase();
  if (raw) return LOG_MODES.find((mode) => mode === raw) ?? DEFAULT_LOG_MODE;
  return /^(1|true|yes|on)$/i.test(env.PIPELINE_LOG_VERBOSE?.trim() ?? '') ? 'verbose' : DEFAULT_LOG_MODE;
}

/** `PIPELINE_LOG_RETENTION_DAYS`: whole days to keep (0 keeps everything); anything else means 30. */
export function resolveLogRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PIPELINE_LOG_RETENTION_DAYS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_RETENTION_DAYS;
  return Number(raw);
}

/** `PIPELINE_LOG_PRUNE_HOUR`: local hour 0-23 of the nightly prune; anything else means 3. */
export function resolveLogPruneHour(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PIPELINE_LOG_PRUNE_HOUR?.trim();
  if (!raw || !/^\d{1,2}$/.test(raw) || Number(raw) > 23) return DEFAULT_PRUNE_HOUR;
  return Number(raw);
}
