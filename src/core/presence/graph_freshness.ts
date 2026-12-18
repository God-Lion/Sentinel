/**
 * The code graph follows the code as it changes, instead of waiting for a quiet hour.
 *
 * The idle job `ast-refresh` (runtime/idle_dream.ts) brings a workspace's graph up to date only after five quiet minutes, and only
 * with `PIPELINE_IDLE_WORK=1`, so for the rest of a busy day the agents read a map of code that no longer exists. `graphify update`
 * is a parser, not a model, so there is no reason to wait for quiet: when a run that kept its changes finishes, the graph of its
 * workspace is refreshed shortly after (a short debounce lets a burst of runs share one refresh).
 *
 * One refresh at a time. A workspace that keeps failing (graphify missing, a broken graph) is left alone after three failures in a
 * row until the server restarts, and said so once. The refresh time is written where the idle job reads it, so it does not redo it.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AST_REFRESHED_NS, runCommand, type RunCommand } from '../runtime/idle_dream.js';
import type { Happening, PresenceBus } from './bus.js';

export interface GraphFreshnessOptions {
  bus: PresenceBus;
  /** Wait after the last change before refreshing. Default 20 s. */
  debounceMs?: number;
  /** Default: the workspace already has a graph (`graphify-out/graph.json`); one that never had one is not started here. */
  hasGraph?: (workspace: string) => boolean;
  exec?: RunCommand;
  /** The graphify executable (`PIPELINE_GRAPHIFY_CMD`, default `graphify`). */
  command?: string;
  timeoutMs?: number;
  /** Where the idle job keeps its refresh times; optional. */
  store?: { put(ns: string, key: string, value: unknown): void };
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

const MAX_FAILURES = 3;

export class GraphFreshness {
  private readonly bus: PresenceBus;
  private readonly debounceMs: number;
  private readonly hasGraph: (workspace: string) => boolean;
  private readonly exec: RunCommand;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly store?: GraphFreshnessOptions['store'];
  private readonly clock: () => number;
  private readonly log: NonNullable<GraphFreshnessOptions['log']>;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Workspaces due for a refresh, in the order they became due. */
  private readonly queue: string[] = [];
  private readonly failures = new Map<string, number>();
  private running?: { workspace: string; abort: AbortController; done: Promise<void> };
  /** A workspace changed again while its refresh was running. */
  private readonly again = new Set<string>();
  private unsubscribe?: () => void;

  constructor(options: GraphFreshnessOptions) {
    this.bus = options.bus;
    this.debounceMs = Math.max(0, options.debounceMs ?? 20_000);
    this.hasGraph = options.hasGraph ?? ((ws) => existsSync(join(ws, 'graphify-out', 'graph.json')));
    this.exec = options.exec ?? runCommand;
    this.command = options.command ?? (process.env.PIPELINE_GRAPHIFY_CMD?.trim() || 'graphify');
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.store = options.store;
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[GraphFreshness] ${message}`));
  }

  start(): this {
    this.unsubscribe ??= this.bus.subscribe((event) => this.observe(event));
    return this;
  }

  /** Stops listening, drops what is waiting and aborts a refresh in progress. Resolves when it has ended. */
  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.queue.length = 0;
    this.again.clear();
    const running = this.running;
    running?.abort.abort(new Error('stopped'));
    await running?.done;
  }

  /**
   * A run that kept changes in a workspace with a graph makes that graph due, after the debounce, and so do files changed by anyone
   * else when the workspace is watched (`workspace.changed`). Every further change moves the refresh back, so a long burst of edits
   * is refreshed once, after it.
   */
  observe(event: Happening): void {
    const changed =
      event.kind === 'workspace.changed' || event.kind === 'codebase.updated'
        ? event.files > 0
        : event.kind === 'run.finished' && event.status === 'EXECUTED_SUCCESSFULLY' && event.filesChanged > 0;
    if (!changed || !('workspace' in event) || !event.workspace) return;
    const workspace = event.workspace;
    if ((this.failures.get(workspace) ?? 0) >= MAX_FAILURES) return;
    let graphed = false;
    try {
      graphed = this.hasGraph(workspace);
    } catch {
      graphed = false;
    }
    if (!graphed) return;
    const pendingTimer = this.timers.get(workspace);
    if (pendingTimer) clearTimeout(pendingTimer);
    const timer = setTimeout(() => {
      this.timers.delete(workspace);
      this.enqueue(workspace);
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(workspace, timer);
  }

  /** Resolves when nothing is waiting or running (tests). */
  async idle(): Promise<void> {
    while (this.running || this.queue.length) await (this.running?.done ?? Promise.resolve());
  }

  private enqueue(workspace: string): void {
    if (this.running?.workspace === workspace) {
      this.again.add(workspace);
      return;
    }
    if (!this.queue.includes(workspace)) this.queue.push(workspace);
    this.next();
  }

  private next(): void {
    if (this.running) return;
    const workspace = this.queue.shift();
    if (!workspace) return;
    const abort = new AbortController();
    const done = this.refresh(workspace, abort.signal).finally(() => {
      this.running = undefined;
      if (this.again.delete(workspace) && !abort.signal.aborted) this.queue.push(workspace);
      if (!abort.signal.aborted) this.next();
    });
    this.running = { workspace, abort, done };
  }

  private async refresh(workspace: string, signal: AbortSignal): Promise<void> {
    // Taken before the parse: a run that finishes while it works makes the workspace due again
    const startedAt = this.clock();
    try {
      const output = await this.exec(this.command, ['update', '.'], { cwd: workspace, signal, timeoutMs: this.timeoutMs });
      if (signal.aborted) return;
      this.failures.delete(workspace);
      try {
        this.store?.put(AST_REFRESHED_NS, workspace, { at: startedAt });
      } catch {
        // the idle job may refresh it once more; nothing is lost
      }
      const summary = String(output ?? '').split('\n').filter(Boolean).pop()?.slice(0, 160) || 'updated';
      this.log('info', `${workspace}: ${summary}`);
      this.bus.publish({ kind: 'graph.refreshed', workspace, summary });
    } catch (err) {
      if (signal.aborted) return;
      const failures = (this.failures.get(workspace) ?? 0) + 1;
      this.failures.set(workspace, failures);
      const error = (err as Error)?.message ?? String(err);
      this.log('warn', `${workspace}: refresh failed (${failures} in a row): ${error}`);
      if (failures >= MAX_FAILURES) {
        this.log('warn', `${workspace}: live graph refresh is off until restart after ${failures} failures; the idle job may still try`);
        this.bus.publish({ kind: 'graph.refresh_failed', workspace, error });
      }
    }
  }
}
