/**
 * Background work for the quiet hours: when nobody has spoken to the system on any channel for a while, the local models are
 * put to work on maintenance, and the moment someone does speak they are handed back.
 *
 * Two engines share the machine and are not interchangeable, so work is assigned to one, not spread over both:
 *   - `scout`: the small, fast model (Ollama), which may run several jobs at once (its parallel slots).
 *   - `architect`: the larger model (LM Studio), which thinks one thing at a time.
 *
 * Preemption is not polite: a message aborts every running job at once through its `AbortSignal`, which closes the model
 * connection, so the server stops generating and the person's reply does not queue behind maintenance. A job that was cut off is
 * not penalised (no cooldown), so it starts again the next time it is quiet. Jobs therefore have to be safe to interrupt and
 * redo: each does a small unit, and keeps no state that a half-finished run could corrupt.
 *
 * Opt-in (`PIPELINE_IDLE_WORK=1`): the jobs spend the user's local compute.
 */
import type { ActivitySource } from '../channels/activity.js';
import { SlmPreemptedError, SlmRefusedError, runInLane } from '../models/slm_lanes.js';
import type { IdleOutcome, JobStateStore } from './idle_store.js';

export type { IdleOutcome };

export type IdleEngine = 'scout' | 'architect';

export interface IdleJobContext {
  /** Aborted when someone speaks (or the controller stops). A job passes it to its model calls and checks it between steps. */
  signal: AbortSignal;
  log(message: string): void;
}

export interface IdleJob {
  id: string;
  engine: IdleEngine;
  /** The least time between the end of one completed run and the start of the next. */
  cooldownMs: number;
  /** Whether there is anything to do now. Cheap: a job with nothing to do costs no model call. */
  due?(): boolean | Promise<boolean>;
  /** Does one unit of work. Returns a one-line account of it. */
  run(ctx: IdleJobContext): Promise<string | void>;
}

export interface IdleJobStatus {
  id: string;
  engine: IdleEngine;
  state: 'idle' | 'running' | 'cooling';
  lastFinishedAt: number | null;
  lastOutcome: IdleOutcome | null;
  lastSummary?: string;
  lastError?: string;
  completed: number;
  interrupted: number;
  failed: number;
}

export interface IdleWorkStatus {
  enabled: boolean;
  /** How long it has been quiet, and how long it has to be before work starts. */
  idleForMs: number;
  idleAfterMs: number;
  running: string[];
  lastPreemptedAt: number | null;
  jobs: IdleJobStatus[];
}

export interface IdleWorkOptions {
  activity: ActivitySource;
  /** Quiet time before work starts. Default 5 minutes. */
  idleAfterMs?: number;
  /** How often it looks. Default 15 seconds. */
  pollMs?: number;
  /** Jobs that may run at once per engine. Defaults: scout 2 (matching `OLLAMA_NUM_PARALLEL=2`), architect 1. */
  slots?: Partial<Record<IdleEngine, number>>;
  /** True while something else needs the models (a pipeline run in progress): no work starts then. */
  busy?: () => boolean;
  /** The wait after a job's second cut-off in a row; each further one doubles it. Default 1 minute. The first cut-off costs nothing. */
  interruptBackoffMs?: number;
  /** Where each job's last outcome is kept, so a restart does not forget cooldowns. Without it they are kept in the process. */
  store?: JobStateStore;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

interface Tracked {
  job: IdleJob;
  lastFinishedAt: number | null;
  lastOutcome: IdleOutcome | null;
  lastSummary?: string;
  lastError?: string;
  counts: Record<IdleOutcome, number>;
  /** Cut-offs in a row since it last finished or broke. Kept in the process only: a restart is a fresh start. */
  interruptedStreak: number;
  running?: { abort: AbortController; done: Promise<void> };
}

export class IdleWorkController {
  private readonly jobs: Tracked[] = [];
  private readonly activity: ActivitySource;
  private readonly idleAfterMs: number;
  private readonly pollMs: number;
  private readonly slots: Record<IdleEngine, number>;
  private readonly busy: () => boolean;
  private readonly store?: JobStateStore;
  private readonly interruptBackoffMs: number;
  private readonly clock: () => number;
  private readonly log: NonNullable<IdleWorkOptions['log']>;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private ticking = false;
  private lastPreemptedAt: number | null = null;

  constructor(options: IdleWorkOptions) {
    this.activity = options.activity;
    this.idleAfterMs = options.idleAfterMs ?? 5 * 60_000;
    this.pollMs = options.pollMs ?? 15_000;
    this.slots = { scout: options.slots?.scout ?? 2, architect: options.slots?.architect ?? 1 };
    this.busy = options.busy ?? (() => false);
    this.store = options.store;
    this.interruptBackoffMs = options.interruptBackoffMs ?? 60_000;
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[IdleWork] ${message}`));
  }

  register(job: IdleJob): void {
    if (this.jobs.some((t) => t.job.id === job.id)) throw new Error(`An idle job "${job.id}" is already registered`);
    const tracked: Tracked = { job, lastFinishedAt: null, lastOutcome: null, interruptedStreak: 0, counts: { completed: 0, interrupted: 0, failed: 0 } };
    // What it did before the last restart: its cooldown carries on, and its history is not reset
    try {
      const saved = this.store?.loadJob(job.id);
      if (saved) Object.assign(tracked, { lastFinishedAt: saved.lastFinishedAt, lastOutcome: saved.lastOutcome, lastSummary: saved.lastSummary, lastError: saved.lastError, counts: saved.counts });
    } catch (err) {
      this.log('warn', `could not read what "${job.id}" did before: ${(err as Error)?.message ?? err}`);
    }
    this.jobs.push(tracked);
  }

  /** Starts watching: looks every `pollMs`, and steps aside the moment anyone speaks. */
  start(): void {
    if (this.timer) return;
    this.unsubscribe = this.activity.onActivity(() => this.preempt());
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    this.timer.unref?.();
  }

  /** Stops watching and aborts what is running. Resolves when it has ended. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.abortAll('stopped');
    await this.whenSettled();
  }

  /** Someone spoke: every running job is aborted now. Returns how many there were. */
  preempt(): number {
    const aborted = this.abortAll('someone spoke');
    if (aborted > 0) {
      this.lastPreemptedAt = this.clock();
      this.log('info', `${aborted} background job(s) stopped: someone spoke`);
    }
    return aborted;
  }

  /** Starts every job that is due, if it is quiet enough and a slot is free. One look; `start()` repeats it. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.busy()) {
        const aborted = this.abortAll('busy');
        if (aborted > 0) {
          this.lastPreemptedAt = this.clock();
          this.log('info', `${aborted} background job(s) stopped: models needed for a run`);
        }
        return;
      }
      for (const tracked of this.jobs) {
        if (!this.quiet()) return;
        if (tracked.running || this.coolingDown(tracked) || this.running(tracked.job.engine) >= this.slots[tracked.job.engine]) continue;
        let due = true;
        try {
          due = tracked.job.due ? await tracked.job.due() : true;
        } catch (err) {
          this.log('warn', `"${tracked.job.id}" could not tell whether it is due: ${(err as Error)?.message ?? err}`);
          continue;
        }
        // Someone may have spoken while `due` was being worked out
        if (!due || !this.quiet() || tracked.running) continue;
        this.launch(tracked);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Resolves when no job is running. */
  async whenSettled(): Promise<void> {
    while (this.jobs.some((t) => t.running)) {
      await Promise.all(this.jobs.flatMap((t) => (t.running ? [t.running.done] : [])));
    }
  }

  status(): IdleWorkStatus {
    const now = this.clock();
    return {
      enabled: this.timer !== undefined,
      idleForMs: this.activity.idleForMs(),
      idleAfterMs: this.idleAfterMs,
      running: this.jobs.filter((t) => t.running).map((t) => t.job.id),
      lastPreemptedAt: this.lastPreemptedAt,
      jobs: this.jobs.map((t) => ({
        id: t.job.id,
        engine: t.job.engine,
        state: t.running ? 'running' : this.coolingDown(t, now) ? 'cooling' : 'idle',
        lastFinishedAt: t.lastFinishedAt,
        lastOutcome: t.lastOutcome,
        ...(t.lastSummary && { lastSummary: t.lastSummary }),
        ...(t.lastError && { lastError: t.lastError }),
        completed: t.counts.completed,
        interrupted: t.counts.interrupted,
        failed: t.counts.failed,
      })),
    };
  }

  // ---- internals ----

  private quiet(): boolean {
    return this.activity.idleForMs() >= this.idleAfterMs && !this.busy();
  }

  private running(engine: IdleEngine): number {
    return this.jobs.filter((t) => t.running && t.job.engine === engine).length;
  }

  /**
   * A run that was cut off does not count: it never finished, so it is owed another try, not a rest. A job that keeps being cut
   * off is not owed it at once, though: from the second cut-off in a row it waits 1x, 2x, 4x ... the backoff (never over 30 minutes),
   * so a long call that is always displaced does not burn the models every quiet tick.
   */
  private coolingDown(t: Tracked, now = this.clock()): boolean {
    if (t.lastFinishedAt === null) return false;
    if (t.lastOutcome !== 'interrupted') return now - t.lastFinishedAt < t.job.cooldownMs;
    return t.interruptedStreak >= 2 && now - t.lastFinishedAt < Math.min(30 * 60_000, this.interruptBackoffMs * 2 ** (t.interruptedStreak - 2));
  }

  private abortAll(reason: string): number {
    let n = 0;
    for (const t of this.jobs) {
      if (t.running && !t.running.abort.signal.aborted) {
        t.running.abort.abort(new Error(reason));
        n++;
      }
    }
    return n;
  }

  private launch(t: Tracked): void {
    const abort = new AbortController();
    const done = (async () => {
      let outcome: IdleOutcome = 'completed';
      let summary: string | undefined;
      let error: string | undefined;
      let displaced = false;
      try {
        // Every model call the job makes is background work: a person's request takes the model from it
        summary = (await runInLane('background', () => t.job.run({ signal: abort.signal, log: (m) => this.log('info', `${t.job.id}: ${m}`) }))) || undefined;
      } catch (err) {
        outcome = 'failed';
        error = (err as Error)?.message ?? String(err);
        // Cut off for a person's request, or turned away because the models are saturated: not the job's fault, it is owed another try
        displaced = err instanceof SlmPreemptedError || err instanceof SlmRefusedError || (err as { cause?: unknown })?.cause instanceof SlmPreemptedError;
      }
      // Whatever it threw while being cut off (an aborted fetch is an error), it was interrupted, not broken
      if (abort.signal.aborted || displaced) outcome = 'interrupted';
      t.counts[outcome]++;
      t.interruptedStreak = outcome === 'interrupted' ? t.interruptedStreak + 1 : 0;
      t.lastOutcome = outcome;
      t.lastFinishedAt = this.clock();
      t.lastSummary = outcome === 'completed' ? summary : undefined;
      t.lastError = outcome === 'failed' ? error : undefined;
      if (outcome === 'failed') this.log('warn', `${t.job.id} failed: ${error}`);
      // Kept before the slot is freed, but never allowed to fail the job's bookkeeping: the store is a convenience
      try {
        this.store?.saveJob(t.job.id, { lastFinishedAt: t.lastFinishedAt, lastOutcome: t.lastOutcome, lastSummary: t.lastSummary, lastError: t.lastError, counts: { ...t.counts } });
      } catch (err) {
        this.log('warn', `could not keep what "${t.job.id}" did: ${(err as Error)?.message ?? err}`);
      }
      t.running = undefined;
    })();
    t.running = { abort, done };
    this.log('info', `${t.job.id} started on the ${t.job.engine}`);
  }
}

/** The settings of `PIPELINE_IDLE_WORK`, `PIPELINE_IDLE_AFTER_MS`, `PIPELINE_IDLE_POLL_MS`, `PIPELINE_IDLE_SCOUT_SLOTS`, `PIPELINE_IDLE_ARCHITECT_SLOTS`. */
export function idleWorkSettings(env: NodeJS.ProcessEnv = process.env): {
  enabled: boolean;
  idleAfterMs: number;
  pollMs: number;
  slots: Record<IdleEngine, number>;
} {
  const int = (raw: string | undefined, fallback: number, min = 1): number => {
    const n = Number(raw);
    return raw !== undefined && Number.isInteger(n) && n >= min ? n : fallback;
  };
  return {
    enabled: /^(1|true|on|yes)$/i.test(env.PIPELINE_IDLE_WORK ?? ''),
    idleAfterMs: int(env.PIPELINE_IDLE_AFTER_MS, 5 * 60_000, 1000),
    pollMs: int(env.PIPELINE_IDLE_POLL_MS, 15_000, 100),
    slots: { scout: int(env.PIPELINE_IDLE_SCOUT_SLOTS, 2), architect: int(env.PIPELINE_IDLE_ARCHITECT_SLOTS, 1) },
  };
}
