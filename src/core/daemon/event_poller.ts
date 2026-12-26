/**
 * Event Poller Coordinator.
 *
 * Manages recurring event sources (GitHub, Email, Webhooks, custom pollers),
 * preventing overlapping poll cycles, handling backoff, and tracking status.
 */
import type {
  PollerSource,
  PollerResult,
  PollerStatus,
} from './types.js';

export interface EventPollerOptions {
  /** Per-poll timeout in milliseconds (default 30s). */
  timeoutMs?: number;
  /** Maximum exponential backoff delay in milliseconds (default 5m). */
  maxBackoffMs?: number;
}

export class EventPoller {
  private readonly sources = new Map<string, PollerSource>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly states = new Map<
    string,
    {
      isPolling: boolean;
      lastPollAt?: number;
      lastResult?: PollerResult;
      errorCount: number;
      nextEligibleAt?: number;
    }
  >();
  private readonly defaultTimeoutMs: number;
  private readonly maxBackoffMs: number;
  private running = false;

  constructor(initialSources: PollerSource[] = [], options: EventPollerOptions = {}) {
    this.defaultTimeoutMs = Math.max(50, options.timeoutMs ?? 30_000);
    this.maxBackoffMs = Math.max(100, options.maxBackoffMs ?? 300_000);
    for (const source of initialSources) {
      this.registerSource(source);
    }
  }

  /**
   * Registers a new polling source.
   */
  registerSource(source: PollerSource): void {
    this.sources.set(source.id, source);
    if (!this.states.has(source.id)) {
      this.states.set(source.id, {
        isPolling: false,
        errorCount: 0,
      });
    }

    // If poller is currently running and source is enabled, schedule it
    if (this.running && source.enabled) {
      this.scheduleSource(source);
    }
  }

  /**
   * Unregisters a polling source and clears its timer.
   */
  unregisterSource(sourceId: string): boolean {
    const timer = this.timers.get(sourceId);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(sourceId);
    }
    this.states.delete(sourceId);
    return this.sources.delete(sourceId);
  }

  /**
   * Starts all registered enabled polling sources.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    for (const source of this.sources.values()) {
      if (source.enabled) {
        this.scheduleSource(source);
      }
    }
  }

  /**
   * Stops all active polling timers.
   */
  async stop(): Promise<void> {
    this.running = false;
    for (const [id, timer] of this.timers.entries()) {
      clearInterval(timer);
      this.timers.delete(id);
    }
  }

  /**
   * Manually executes a poll cycle for one or all sources.
   */
  async triggerPoll(sourceId?: string): Promise<Record<string, PollerResult>> {
    const results: Record<string, PollerResult> = {};

    if (sourceId) {
      const source = this.sources.get(sourceId);
      if (!source) {
        throw new Error(`Poller source "${sourceId}" not found`);
      }
      results[sourceId] = await this.executePoll(source, true);
    } else {
      const promises = Array.from(this.sources.values()).map(async (source) => {
        if (source.enabled) {
          const res = await this.executePoll(source, true);
          results[source.id] = res;
        }
      });
      await Promise.all(promises);
    }

    return results;
  }

  /**
   * Retrieves the current operational status of all registered sources.
   */
  getStatus(): Record<string, PollerStatus> {
    const statusMap: Record<string, PollerStatus> = {};

    for (const [id, source] of this.sources.entries()) {
      const state = this.states.get(id) || { isPolling: false, errorCount: 0 };
      statusMap[id] = {
        id: source.id,
        name: source.name,
        enabled: source.enabled,
        intervalMs: source.intervalMs,
        isPolling: state.isPolling,
        lastPollAt: state.lastPollAt,
        lastResult: state.lastResult,
        errorCount: state.errorCount,
      };
    }

    return statusMap;
  }

  /**
   * Checks whether the coordinator is currently active.
   */
  isRunning(): boolean {
    return this.running;
  }

  private scheduleSource(source: PollerSource): void {
    if (this.timers.has(source.id)) {
      clearInterval(this.timers.get(source.id)!);
    }

    const timer = setInterval(async () => {
      if (!this.running) return;
      await this.executePoll(source);
    }, Math.max(100, source.intervalMs));

    // Do not hold Node process open solely for poll interval
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    this.timers.set(source.id, timer);
  }

  private async executePoll(source: PollerSource, force = false): Promise<PollerResult> {
    const state = this.states.get(source.id) || { isPolling: false, errorCount: 0 };
    if (!this.states.has(source.id)) this.states.set(source.id, state);

    // Prevent concurrent/overlapping runs of the same source
    if (state.isPolling) {
      return (
        state.lastResult || {
          sourceId: source.id,
          itemsFound: 0,
          tasksCreated: 0,
          errors: ['Poll skipped: previous cycle still in-flight'],
          durationMs: 0,
          timestamp: Date.now(),
        }
      );
    }

    const now = Date.now();
    if (!force && state.nextEligibleAt && now < state.nextEligibleAt) {
      return {
        sourceId: source.id,
        itemsFound: 0,
        tasksCreated: 0,
        errors: [`Poll skipped: backing off for ${state.nextEligibleAt - now}ms`],
        durationMs: 0,
        timestamp: now,
      };
    }

    state.isPolling = true;
    const startTime = Date.now();
    const timeoutMs = Math.max(50, source.timeoutMs ?? this.defaultTimeoutMs);
    let timer: NodeJS.Timeout | undefined;

    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Poll timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([source.runPoll(), timeoutPromise]);
      state.lastPollAt = Date.now();
      state.lastResult = result;
      state.errorCount = 0;
      state.nextEligibleAt = undefined;
      return result;
    } catch (err: any) {
      state.errorCount++;
      const backoffMs = Math.min(this.maxBackoffMs, Math.max(1000, source.intervalMs) * 2 ** Math.min(state.errorCount - 1, 6));
      state.nextEligibleAt = Date.now() + backoffMs;
      const errorResult: PollerResult = {
        sourceId: source.id,
        itemsFound: 0,
        tasksCreated: 0,
        errors: [err?.message || String(err)],
        durationMs: Date.now() - startTime,
        timestamp: Date.now(),
      };
      state.lastPollAt = Date.now();
      state.lastResult = errorResult;
      return errorResult;
    } finally {
      if (timer) clearTimeout(timer);
      state.isPolling = false;
    }
  }
}
