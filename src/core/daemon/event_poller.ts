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
    }
  >();
  private running = false;

  constructor(initialSources: PollerSource[] = []) {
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
      results[sourceId] = await this.executePoll(source);
    } else {
      const promises = Array.from(this.sources.values()).map(async (source) => {
        if (source.enabled) {
          const res = await this.executePoll(source);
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

  private async executePoll(source: PollerSource): Promise<PollerResult> {
    const state = this.states.get(source.id) || { isPolling: false, errorCount: 0 };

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

    state.isPolling = true;
    const startTime = Date.now();

    try {
      const result = await source.runPoll();
      state.lastPollAt = Date.now();
      state.lastResult = result;
      state.errorCount = 0;
      return result;
    } catch (err: any) {
      state.errorCount++;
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
      state.isPolling = false;
    }
  }
}
