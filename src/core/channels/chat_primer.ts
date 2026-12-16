/**
 * Has the chat model read the start of its prompt before anyone asks it anything.
 *
 * A local model reads about 60-100 tokens a second, so the first words of an answer wait for the whole prompt (half a minute for the
 * persona, the rules and a snapshot of the system), unless the start of the prompt is the same as the last one's, in which case the
 * model server already has it (see `chat_prompt.ts`). This sends that start, the system message and nothing else, whenever the
 * system has changed since the last time and nobody is talking, and asks for one token back, so the server reads it and says nothing.
 *
 * It keeps out of the way of everything else:
 *   - never while a pipeline run or a chat reply holds the primary model, and only once the channels have been quiet for a few seconds;
 *   - the moment anyone speaks the request is cancelled (what the server had read by then stays in its cache);
 *   - at most once a minute, and not at all after the owner has been away for hours (`PIPELINE_CHAT_PRIME_WINDOW_MS`), so an unattended
 *     server does not spend its CPU keeping a conversation warm that nobody is having;
 *   - a server that does not answer is left alone for longer each time.
 * `PIPELINE_CHAT_PRIME=0` turns it off.
 */
import { createHash } from 'node:crypto';
import { PRIMARY_SLM_BASE_URL, PRIMARY_SLM_MODEL } from '../config/env.js';
import { SlmPreemptedError, SlmRefusedError, engineForBaseUrl, getSlmScheduler } from '../models/slm_lanes.js';
import type { PresenceBus } from '../presence/bus.js';
import type { ActivitySource } from './activity.js';
import { recordChatStage } from './chat_metrics.js';
import { buildBaseSnapshot, debugPromptsEnabled, primarySystem, primarySystemAsSent, promptFingerprint } from './chat_prompt.js';
import { getAssistantProfileContext } from './sensory_responder.js';
import { isPrimarySlmBusy } from './slm_dispatcher.js';

export type PrimeMessages = Array<{ role: string; content: string }>;

/** Sends the messages to the primary model and waits for it to have read them. Rejects when it could not. */
export type PrimeCall = (messages: PrimeMessages, signal: AbortSignal) => Promise<void>;

export type TickResult = 'primed' | 'busy' | 'not-quiet' | 'cooldown' | 'unchanged' | 'inactive' | 'in-flight' | 'cancelled' | 'failed';

export interface PrimerOptions {
  activity: ActivitySource;
  /** Hears when something in the system changes, so a change is read soon after instead of at the next poll. */
  bus?: Pick<PresenceBus, 'subscribe'>;
  /** The system message as the model server will read it. Default: the persona, the rules and the base snapshot. */
  system?: () => string;
  call?: PrimeCall;
  busy?: () => boolean;
  /** How long the channels must have been quiet. Default 4 s. */
  quietMs?: number;
  /** How often it looks. Default 20 s. */
  pollMs?: number;
  /** The least time between two primes. Default 60 s. */
  minIntervalMs?: number;
  /** Stops after the owner has been away this long (once it has primed at least once). Default 2 h. */
  activeWindowMs?: number;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

export interface PrimerStatus {
  enabled: boolean;
  primes: number;
  lastPrimedAt: number | null;
  lastError?: string;
  inFlight: boolean;
}

const hashOf = (text: string): string => createHash('sha1').update(text).digest('hex');

/** The default call: one chat completion with the system message, one token asked for. Gives up after five minutes (a cold prompt can take most of that). */
export function lmStudioPrime(env: NodeJS.ProcessEnv = process.env): PrimeCall {
  return async (messages, signal) => {
    const baseUrl = (env.PRIMARY_SLM_BASE_URL || PRIMARY_SLM_BASE_URL).replace(/\/+$/, '');
    const model = env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL || 'gemma-4-e2b-it-qat';
    const engine = engineForBaseUrl(baseUrl, env);
    const admission = await getSlmScheduler().acquire(engine, 'background', { signal, maxWaitMs: 500 });
    if (!admission.ok) {
      if (admission.reason === 'aborted') throw signal.reason ?? new Error('aborted');
      throw new SlmRefusedError(engine, 'background', admission.reason);
    }
    const { lease } = admission;
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
        // Same switches as a real chat request, so the server treats it as the same kind of prompt
        body: JSON.stringify({ model, messages, max_tokens: 1, temperature: 0, reasoning_effort: 'none' }),
        signal: AbortSignal.any([signal, lease.signal, AbortSignal.timeout(300_000)]),
      });
      if (!res.ok) throw new Error(`LM Studio returned HTTP ${res.status}`);
      await res.arrayBuffer();
    } finally {
      lease.release();
    }
  };
}

export class ChatPrimer {
  private readonly activity: ActivitySource;
  private readonly system: () => string;
  private readonly call: PrimeCall;
  private readonly busy: () => boolean;
  private readonly quietMs: number;
  private readonly pollMs: number;
  private readonly minIntervalMs: number;
  private readonly activeWindowMs: number;
  private readonly clock: () => number;
  private readonly log: NonNullable<PrimerOptions['log']>;
  private readonly bus?: PrimerOptions['bus'];
  private timer?: ReturnType<typeof setInterval>;
  private soon?: ReturnType<typeof setTimeout>;
  private unsubscribers: Array<() => void> = [];
  private lastHash?: string;
  private lastPrimedAt: number | null = null;
  private lastAttemptAt = 0;
  private failures = 0;
  private lastError?: string;
  private primes = 0;
  private running?: { abort: AbortController; done: Promise<TickResult> };

  constructor(options: PrimerOptions) {
    this.activity = options.activity;
    this.bus = options.bus;
    this.system = options.system ?? (() => primarySystem({ persona: getAssistantProfileContext(), base: buildBaseSnapshot() }));
    this.call = options.call ?? lmStudioPrime();
    this.busy = options.busy ?? (() => isPrimarySlmBusy() || getSlmScheduler().snapshot().engines.primary.inFlight.length > 0);
    this.quietMs = options.quietMs ?? 4000;
    this.pollMs = options.pollMs ?? 20_000;
    this.minIntervalMs = options.minIntervalMs ?? 60_000;
    this.activeWindowMs = options.activeWindowMs ?? 2 * 3_600_000;
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[ChatPrimer] ${message}`));
  }

  start(): this {
    if (this.timer) return this;
    this.unsubscribers.push(this.activity.onActivity(() => this.running?.abort.abort(new Error('someone spoke'))));
    // A change in the system is read soon after it happens (and a burst of them once), not at the next poll
    if (this.bus) {
      this.unsubscribers.push(
        this.bus.subscribe((event) => {
          if (event.kind === 'run.event' || event.kind === 'workspace.changed' || this.soon) return;
          this.soon = setTimeout(() => {
            this.soon = undefined;
            void this.tick();
          }, 5000);
          this.soon.unref?.();
        })
      );
    }
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    this.timer.unref?.();
    // The first one shortly after the server is up
    const first = setTimeout(() => void this.tick(), 3000);
    first.unref?.();
    return this;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    this.timer = this.soon = undefined;
    for (const off of this.unsubscribers) off();
    this.unsubscribers = [];
    const running = this.running;
    running?.abort.abort(new Error('stopped'));
    await running?.done.catch(() => undefined);
  }

  status(): PrimerStatus {
    return { enabled: this.timer !== undefined, primes: this.primes, lastPrimedAt: this.lastPrimedAt, ...(this.lastError && { lastError: this.lastError }), inFlight: this.running !== undefined };
  }

  /** One look: primes the model if the system changed since the last time and nothing else needs it. Says what it decided. */
  async tick(): Promise<TickResult> {
    if (this.running) return 'in-flight';
    const now = this.clock();
    // The owner has been away for hours: nobody is waiting for this (the first prime, at startup, is exempt)
    if (this.lastPrimedAt !== null && this.activity.idleForMs() > this.activeWindowMs) return 'inactive';
    if (this.busy()) return 'busy';
    if (this.activity.idleForMs() < this.quietMs) return 'not-quiet';
    // A server that did not answer is tried again after twice as long each time, up to half an hour
    const wait = Math.min(this.minIntervalMs * 2 ** this.failures, 30 * 60_000);
    if (now - this.lastAttemptAt < wait) return 'cooldown';

    let system: string;
    try {
      system = this.system();
    } catch (err) {
      this.lastError = (err as Error)?.message ?? String(err);
      return 'failed';
    }
    const hash = hashOf(system);
    if (hash === this.lastHash) return 'unchanged';

    this.lastAttemptAt = now;
    const abort = new AbortController();
    const done = this.prime(system, hash, abort);
    this.running = { abort, done };
    try {
      return await done;
    } finally {
      this.running = undefined;
    }
  }

  private async prime(system: string, hash: string, abort: AbortController): Promise<TickResult> {
    const startedAt = performance.now();
    const messages = [{ role: 'system', content: primarySystemAsSent(system) }, { role: 'user', content: 'ok' }];
    if (debugPromptsEnabled()) this.log('info', `prime: ${promptFingerprint(messages)}`);
    try {
      await this.call(messages, abort.signal);
      this.lastHash = hash;
      this.lastPrimedAt = this.clock();
      this.primes++;
      this.failures = 0;
      delete this.lastError;
      recordChatStage('prime', performance.now() - startedAt);
      return 'primed';
    } catch (err) {
      // Cancelled because someone spoke, preempted for a higher lane, or refused while saturated: not a failure
      if (abort.signal.aborted || err instanceof SlmPreemptedError || (err as { cause?: unknown })?.cause instanceof SlmPreemptedError) {
        return 'cancelled';
      }
      if (err instanceof SlmRefusedError) return 'busy';
      this.failures++;
      this.lastError = (err as Error)?.message ?? String(err);
      this.log('warn', `could not prime the chat model (${this.failures} in a row): ${this.lastError}`);
      return 'failed';
    }
  }
}

/** Whether the environment asks for priming: on unless `PIPELINE_CHAT_PRIME=0`, and only with a local chat model set up (never in the tests). */
export function primingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VITEST) return false;
  if (/^(0|off|false|no|disabled?)$/i.test(env.PIPELINE_CHAT_PRIME?.trim() ?? '')) return false;
  const model = (env.PRIMARY_SLM_MODEL || env.WORKER_SLM_MODEL || env.LOCAL_LLM_MODEL)?.trim();
  return Boolean(model) && !/^(off|false|0|none)$/i.test(model!);
}

/** Starts the primer for a server: `undefined` when it is off or there is no chat to keep warm. */
export function startChatPrimer(options: Pick<PrimerOptions, 'bus' | 'busy' | 'log'> & { activity?: ActivitySource }, env: NodeJS.ProcessEnv = process.env): ChatPrimer | undefined {
  if (!options.activity || !primingEnabled(env)) return undefined;
  const window = Number(env.PIPELINE_CHAT_PRIME_WINDOW_MS);
  const interval = Number(env.PIPELINE_CHAT_PRIME_MIN_INTERVAL_MS);
  return new ChatPrimer({
    activity: options.activity,
    bus: options.bus,
    ...(options.busy && { busy: options.busy }),
    log: options.log,
    ...(Number.isFinite(window) && window > 0 && { activeWindowMs: window }),
    ...(Number.isFinite(interval) && interval >= 1000 && { minIntervalMs: interval }),
  }).start();
}
