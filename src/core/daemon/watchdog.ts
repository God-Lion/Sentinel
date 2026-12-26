/**
 * Process Watchdog & Self-Healing Monitor.
 *
 * Provides heartbeat health checks, unhandled crash interception,
 * automatic recovery hooks, and process uptime monitoring.
 */
import type {
  ProgressProofKind,
  WatchdogOptions,
  WatchdogSnapshot,
  WatchdogState,
} from './types.js';

export interface ProgressProofInput {
  kind: ProgressProofKind;
  fingerprint?: string;
  activeToolSpan?: string;
  at?: number;
}

export class ProcessWatchdog {
  private readonly options: Required<WatchdogOptions>;
  private heartbeatTimer?: NodeJS.Timeout;
  private lastHeartbeat: number = Date.now();
  private lastProgressAt: number = Date.now();
  private progressSeq: number = 0;
  private lastProgressKind?: ProgressProofKind;
  private activeToolSpan?: string;
  private lastFingerprint?: string;
  private repeatedFingerprintCount: number = 0;
  private loopDetected: boolean = false;
  private draining: boolean = false;
  private drainReason?: string;
  private drainingSince?: number;
  private restarts: number = 0;
  private consecutiveErrors: number = 0;
  private status: WatchdogState = 'ok';
  private running: boolean = false;

  private boundUncaughtHandler?: (err: Error) => void;
  private boundRejectionHandler?: (reason: unknown) => void;

  constructor(options: WatchdogOptions = {}) {
    this.options = {
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 5000,
      progressStallMs: options.progressStallMs ?? 120_000,
      maxRepeatedFingerprint: Math.max(2, options.maxRepeatedFingerprint ?? 3),
      maxConsecutiveErrors: options.maxConsecutiveErrors ?? 5,
      autoRecover: options.autoRecover ?? true,
      onCrash: options.onCrash ?? (() => {}),
      onRecover: options.onRecover ?? (() => {}),
      onDrain: options.onDrain ?? (() => {}),
      exitOnUncaught: options.exitOnUncaught ?? (!process.env.VITEST && process.env.NODE_ENV !== 'test'),
      onFatalExit: options.onFatalExit ?? ((code) => process.exit(code)),
    };
  }

  /**
   * Starts the watchdog heartbeat and attaches crash interceptors.
   */
  start(): void {
    if (this.running) return;
    const now = Date.now();
    this.running = true;
    this.lastHeartbeat = now;
    this.lastProgressAt = now;
    this.draining = false;
    this.drainReason = undefined;
    this.drainingSince = undefined;
    this.loopDetected = false;
    this.repeatedFingerprintCount = 0;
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
   * Records an execution/inference-plane progress proof.
   *
   * Repeating the same `fingerprint` consecutively does NOT advance `progressSeq` or
   * refresh `lastProgressAt`; once `maxRepeatedFingerprint` is hit, `loopDetected`
   * flips true and the watchdog enters `degraded` so lease renewals stop masking loops.
   */
  recordProgress(input: ProgressProofInput): {
    accepted: boolean;
    loopDetected: boolean;
    seq: number;
  } {
    const now = input.at ?? Date.now();
    this.activeToolSpan = input.activeToolSpan;

    if (input.fingerprint && input.fingerprint === this.lastFingerprint) {
      this.repeatedFingerprintCount++;
      if (this.repeatedFingerprintCount >= this.options.maxRepeatedFingerprint) {
        this.loopDetected = true;
        if (this.status === 'ok') {
          this.status = 'degraded';
        }
      }
      return {
        accepted: false,
        loopDetected: this.loopDetected,
        seq: this.progressSeq,
      };
    }

    this.lastFingerprint = input.fingerprint;
    this.repeatedFingerprintCount = input.fingerprint ? 1 : 0;
    this.loopDetected = false;
    this.progressSeq++;
    this.lastProgressAt = now;
    this.lastProgressKind = input.kind;

    if (this.status === 'degraded') {
      this.status = 'ok';
    }

    return {
      accepted: true,
      loopDetected: false,
      seq: this.progressSeq,
    };
  }

  /**
   * Transitions to `draining` and awaits `onDrain` so persistent state
   * (e.g. `server.lease.json`) is updated BEFORE SIGTERM / process exit.
   */
  async enterDrain(reason?: string): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    this.drainReason = reason;
    this.drainingSince = Date.now();
    this.status = 'draining';
    try {
      await this.options.onDrain(reason);
    } catch {
      // Best effort persistence hook; caller still inspects lease state on exit.
    }
  }

  /**
   * Gates SQLite/Redis lease renewal on honest forward progress rather than
   * control-plane `setInterval` ticks.
   */
  canRenewLease(now: number = Date.now()): { renewable: boolean; reason?: string } {
    if (this.draining) return { renewable: false, reason: 'draining' };
    if (this.status === 'recovering') return { renewable: false, reason: 'recovering' };
    if (this.loopDetected) return { renewable: false, reason: 'loop_detected' };
    if (now - this.lastProgressAt >= this.options.progressStallMs) {
      return { renewable: false, reason: 'progress_stalled' };
    }
    return { renewable: true };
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

    if (this.draining) {
      return { recovered: false, restarts: this.restarts };
    }

    if (this.options.autoRecover && this.consecutiveErrors <= this.options.maxConsecutiveErrors) {
      this.status = 'recovering';
      this.restarts++;

      try {
        await this.options.onRecover();
      } catch {
        // Recovery failed
      }

      this.status = this.draining ? 'draining' : this.loopDetected ? 'degraded' : 'ok';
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
   * Returns the full two-plane heartbeat snapshot (control plane + progress plane + drain state).
   */
  getSnapshot(now: number = Date.now()): WatchdogSnapshot {
    const progressStalled = this.loopDetected || now - this.lastProgressAt >= this.options.progressStallMs;
    const effectiveStatus: WatchdogState =
      this.status === 'ok' && progressStalled ? 'degraded' : this.status;

    return {
      status: effectiveStatus,
      processAlive: this.running,
      lastHeartbeat: this.lastHeartbeat,
      lastProgressAt: this.lastProgressAt,
      progressSeq: this.progressSeq,
      progressStalled,
      loopDetected: this.loopDetected,
      ...(this.lastProgressKind ? { lastProgressKind: this.lastProgressKind } : {}),
      ...(this.activeToolSpan ? { activeToolSpan: this.activeToolSpan } : {}),
      draining: this.draining,
      ...(this.drainReason ? { drainReason: this.drainReason } : {}),
      ...(this.drainingSince !== undefined ? { drainingSince: this.drainingSince } : {}),
      restarts: this.restarts,
      consecutiveErrors: this.consecutiveErrors,
      running: this.running,
    };
  }

  /**
   * Returns current watchdog status telemetry (alias preserving the existing contract).
   */
  getStatus(): WatchdogSnapshot {
    return this.getSnapshot();
  }

  private attachProcessListeners(): void {
    if (this.boundUncaughtHandler) return;

    this.boundUncaughtHandler = (err: Error) => {
      console.error('[ProcessWatchdog] Uncaught exception intercepted:', err?.message || err);
      const run = this.handleFailure(err);
      if (this.options.exitOnUncaught) {
        const timer = setTimeout(() => this.options.onFatalExit(1), 250);
        timer.unref?.();
        void run.finally(() => {
          clearTimeout(timer);
          this.options.onFatalExit(1);
        });
      } else {
        void run;
      }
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
