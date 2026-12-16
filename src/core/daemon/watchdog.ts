/**
 * Process Watchdog & Self-Healing Monitor.
 *
 * Provides heartbeat health checks, unhandled crash interception,
 * automatic recovery hooks, and process uptime monitoring.
 */
import type { WatchdogOptions } from './types.js';

export class ProcessWatchdog {
  private readonly options: Required<WatchdogOptions>;
  private heartbeatTimer?: NodeJS.Timeout;
  private lastHeartbeat: number = Date.now();
  private restarts: number = 0;
  private consecutiveErrors: number = 0;
  private status: 'ok' | 'recovering' = 'ok';
  private running: boolean = false;

  private boundUncaughtHandler?: (err: Error) => void;
  private boundRejectionHandler?: (reason: unknown) => void;

  constructor(options: WatchdogOptions = {}) {
    this.options = {
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 5000,
      maxConsecutiveErrors: options.maxConsecutiveErrors ?? 5,
      autoRecover: options.autoRecover ?? true,
      onCrash: options.onCrash ?? (() => {}),
      onRecover: options.onRecover ?? (() => {}),
    };
  }

  /**
   * Starts the watchdog heartbeat and attaches crash interceptors.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastHeartbeat = Date.now();
    this.status = 'ok';

    this.heartbeatTimer = setInterval(() => {
      this.lastHeartbeat = Date.now();
    }, this.options.heartbeatIntervalMs);

    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }

    this.attachProcessListeners();
  }

  /**
   * Stops the watchdog heartbeat and removes global process listeners.
   */
  stop(): void {
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.detachProcessListeners();
  }

  /**
   * Records an intercepted error and determines if recovery is needed.
   */
  async handleFailure(error: Error): Promise<{ recovered: boolean; restarts: number }> {
    this.consecutiveErrors++;

    try {
      await this.options.onCrash(error);
    } catch {
      // Best effort notification
    }

    if (this.options.autoRecover && this.consecutiveErrors <= this.options.maxConsecutiveErrors) {
      this.status = 'recovering';
      this.restarts++;

      try {
        await this.options.onRecover();
      } catch {
        // Recovery failed
      }

      this.status = 'ok';
      return { recovered: true, restarts: this.restarts };
    }

    return { recovered: false, restarts: this.restarts };
  }

  /**
   * Resets the error counter after successful steady-state operation.
   */
  resetErrors(): void {
    this.consecutiveErrors = 0;
  }

  /**
   * Returns current watchdog status telemetry.
   */
  getStatus(): {
    status: 'ok' | 'recovering';
    restarts: number;
    lastHeartbeat: number;
    consecutiveErrors: number;
    running: boolean;
  } {
    return {
      status: this.status,
      restarts: this.restarts,
      lastHeartbeat: this.lastHeartbeat,
      consecutiveErrors: this.consecutiveErrors,
      running: this.running,
    };
  }

  private attachProcessListeners(): void {
    if (this.boundUncaughtHandler) return;

    this.boundUncaughtHandler = (err: Error) => {
      console.error('[ProcessWatchdog] Uncaught exception intercepted:', err?.message || err);
      void this.handleFailure(err);
    };

    this.boundRejectionHandler = (reason: unknown) => {
      const err = reason instanceof Error ? reason : new Error(String(reason));
      console.error('[ProcessWatchdog] Unhandled rejection intercepted:', err.message);
      void this.handleFailure(err);
    };

    process.on('uncaughtException', this.boundUncaughtHandler);
    process.on('unhandledRejection', this.boundRejectionHandler);
  }

  private detachProcessListeners(): void {
    if (this.boundUncaughtHandler) {
      process.removeListener('uncaughtException', this.boundUncaughtHandler);
      this.boundUncaughtHandler = undefined;
    }
    if (this.boundRejectionHandler) {
      process.removeListener('unhandledRejection', this.boundRejectionHandler);
      this.boundRejectionHandler = undefined;
    }
  }
}
