/**
 * Session-Bound Async Handoff & Completion Bus.
 *
 * Enables non-blocking conversational turns:
 * 1. Immediate admission receipt (`jobId`, `status: 'queued'`) + short ack / clarifying question.
 * 2. Background execution fenced by `(runEpoch, AbortSignal, trustTier)`.
 * 3. Targeted WebSocket push back to the exact `conversationId` subscribers on `job.needs_input`,
 *    `job.completed`, or `job.failed`, with `ChatStore` persistence and `pending_delivery` replay
 *    when the client reconnects after a disconnect.
 */
import { randomUUID } from 'node:crypto';
import type { ChannelId } from '../channels/types.js';
import { SILENT_NO_REPLY_TOKEN } from '../channels/outbound_hygiene.js';
import { defaultTrustTierForChannel, resolveProfileSensitivity, type ProfileSensitivity } from '../channels/ingress_admission.js';
import type { TrustTier } from '../security/trust_tiers.js';
import { getPresenceBus } from '../presence/bus.js';
import type { ChatStore } from './store.js';

export type ReplyPolicy = 'immediate_ack_and_push' | 'ask_before_queue' | 'silent_until_done';
export type HandoffJobState = 'queued' | 'needs_input' | 'completed' | 'failed' | 'cancelled';

export interface ReplyTargetBinding {
  conversationId: string;
  channel?: ChannelId;
  threadId?: string;
  originClientId?: string;
  turnId?: string;
  idempotencyKey?: string;
  profile?: string;
  profileSensitivity?: ProfileSensitivity;
  runEpoch: number;
  trustTier: TrustTier;
  replyPolicy: ReplyPolicy;
}

export interface HandoffJobUpdateFrame {
  type: 'job_update';
  event: 'job.queued' | 'job.needs_input' | 'job.completed' | 'job.failed';
  jobId: string;
  conversationId: string;
  runEpoch: number;
  status: HandoffJobState;
  title: string;
  message: string;
  question?: string;
  assistantMessageId?: string;
  voiceDeferred?: boolean;
  replayed?: boolean;
  at: number;
}

export interface HandoffAdmissionReceipt {
  jobId: string;
  status: 'queued';
  deduplicated: boolean;
  binding: ReplyTargetBinding;
  ackMessage: string;
  signal: AbortSignal;
}

export interface HandoffEnqueueInput {
  title: string;
  conversationId: string;
  channel?: ChannelId;
  threadId?: string;
  originClientId?: string;
  turnId?: string;
  profile?: string;
  profileSensitivity?: ProfileSensitivity;
  trustTier?: TrustTier;
  replyPolicy?: ReplyPolicy;
  idempotencyKey?: string;
  clarifyingQuestion?: string;
}

export interface HandoffSubscriber {
  clientId: string;
  send(frame: HandoffJobUpdateFrame): void;
}

export interface AsyncHandoffBusOptions {
  chatStore?: () => ChatStore | undefined;
  isVoiceActive?: (conversationId: string) => boolean;
  now?: () => number;
  maxPendingPerConversation?: number;
}

interface TrackedJob {
  jobId: string;
  title: string;
  state: HandoffJobState;
  binding: ReplyTargetBinding;
  abort: AbortController;
  idempotencyKey?: string;
  createdAt: number;
  resolveDone: () => void;
  done: Promise<void>;
}

/**
 * Formats the immediate 2-part conversational acknowledgement when work is handed off asynchronously.
 */
export function formatHandoffAck(opts: {
  jobId: string;
  title: string;
  replyPolicy: ReplyPolicy;
  clarifyingQuestion?: string;
}): string {
  if (opts.replyPolicy === 'silent_until_done') return SILENT_NO_REPLY_TOKEN;
  const label = opts.title.trim() || 'your request';
  if (opts.clarifyingQuestion?.trim()) {
    return `Queued "${label}" (\`${opts.jobId}\`) in the background. Quick question first: ${opts.clarifyingQuestion.trim()}`;
  }
  return `Queued "${label}" (\`${opts.jobId}\`) in the background — I'll report back here as soon as it finishes. Anything else you'd like to add?`;
}

export class AsyncHandoffBus {
  private readonly subscribers = new Map<string, Set<HandoffSubscriber>>();
  private readonly pendingDelivery = new Map<string, HandoffJobUpdateFrame[]>();
  private readonly jobs = new Map<string, TrackedJob>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly epochs = new Map<string, number>();
  private readonly maxPending: number;
  private readonly now: () => number;
  private readonly chatStore?: () => ChatStore | undefined;
  private readonly isVoiceActive?: (conversationId: string) => boolean;

  constructor(options: AsyncHandoffBusOptions = {}) {
    this.chatStore = options.chatStore;
    this.isVoiceActive = options.isVoiceActive;
    this.now = options.now ?? Date.now;
    this.maxPending = Math.max(1, options.maxPendingPerConversation ?? 25);
  }

  currentEpoch(conversationId: string): number {
    return this.epochs.get(conversationId) ?? 0;
  }

  /** Subscribes a WS client to `conversationId` and immediately replays any buffered `pending_delivery` updates. */
  subscribe(conversationId: string, subscriber: HandoffSubscriber): () => void {
    let set = this.subscribers.get(conversationId);
    if (!set) {
      set = new Set();
      this.subscribers.set(conversationId, set);
    }
    set.add(subscriber);

    const queued = this.pendingDelivery.get(conversationId);
    if (queued && queued.length > 0) {
      this.pendingDelivery.delete(conversationId);
      for (const frame of queued) {
        subscriber.send({ ...frame, replayed: true });
      }
    }

    return () => {
      const current = this.subscribers.get(conversationId);
      if (!current) return;
      current.delete(subscriber);
      if (current.size === 0) this.subscribers.delete(conversationId);
    };
  }

  subscriberCount(conversationId: string): number {
    return this.subscribers.get(conversationId)?.size ?? 0;
  }

  /** Enqueues a background job bound to `conversationId` and returns an immediate admission receipt. */
  enqueueJob(input: HandoffEnqueueInput): HandoffAdmissionReceipt {
    const idem = input.idempotencyKey?.trim();
    if (idem) {
      const existingId = this.idempotencyIndex.get(idem);
      const existing = existingId ? this.jobs.get(existingId) : undefined;
      if (existing && existing.state !== 'cancelled') {
        return {
          jobId: existing.jobId,
          status: 'queued',
          deduplicated: true,
          binding: existing.binding,
          ackMessage: formatHandoffAck({
            jobId: existing.jobId,
            title: existing.title,
            replyPolicy: existing.binding.replyPolicy,
            clarifyingQuestion: input.clarifyingQuestion,
          }),
          signal: existing.abort.signal,
        };
      }
    }

    const jobId = `job-${randomUUID().slice(0, 8)}`;
    const binding: ReplyTargetBinding = {
      conversationId: input.conversationId,
      ...(input.channel && { channel: input.channel }),
      ...(input.threadId && { threadId: input.threadId }),
      ...(input.originClientId && { originClientId: input.originClientId }),
      ...(input.turnId && { turnId: input.turnId }),
      ...(idem && { idempotencyKey: idem }),
      ...(input.profile && { profile: input.profile }),
      profileSensitivity: input.profileSensitivity ?? resolveProfileSensitivity(input.profile),
      runEpoch: this.currentEpoch(input.conversationId),
      trustTier: input.trustTier ?? defaultTrustTierForChannel(input.channel),
      replyPolicy: input.replyPolicy ?? 'immediate_ack_and_push',
    };
    const abort = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const tracked: TrackedJob = {
      jobId,
      title: input.title,
      state: 'queued',
      binding,
      abort,
      ...(idem && { idempotencyKey: idem }),
      createdAt: this.now(),
      resolveDone,
      done,
    };
    this.jobs.set(jobId, tracked);
    if (idem) this.idempotencyIndex.set(idem, jobId);

    getPresenceBus().publish({
      kind: 'job.queued',
      jobId,
      conversationId: binding.conversationId,
      title: input.title,
      runEpoch: binding.runEpoch,
    });

    return {
      jobId,
      status: 'queued',
      deduplicated: false,
      binding,
      ackMessage: formatHandoffAck({
        jobId,
        title: input.title,
        replyPolicy: binding.replyPolicy,
        clarifyingQuestion: input.clarifyingQuestion,
      }),
      signal: abort.signal,
    };
  }

  /** Cancels all active jobs for `conversationId`, bumping its epoch so late completions are suppressed. */
  cancelConversationJobs(conversationId: string): number {
    const nextEpoch = this.currentEpoch(conversationId) + 1;
    this.epochs.set(conversationId, nextEpoch);
    this.chatStore?.()?.bumpEpoch(conversationId);
    this.pendingDelivery.delete(conversationId);

    let cancelled = 0;
    for (const job of this.jobs.values()) {
      if (job.binding.conversationId !== conversationId) continue;
      if (job.state === 'queued' || job.state === 'needs_input') {
        job.state = 'cancelled';
        job.abort.abort(new Error('Conversation job cancelled'));
        job.resolveDone();
        cancelled++;
      }
    }
    return cancelled;
  }

  /** Explicit settlement contract alias for completing a background handoff job. */
  markComplete(jobId: string, summary: string): boolean {
    return this.notifyCompleted(jobId, summary);
  }

  /** Bounded drain waiting for active (`queued` / `needs_input`) handoff jobs to settle. */
  async waitForIdle(timeoutMs = 5000, conversationId?: string): Promise<{
    idle: boolean;
    timedOut: boolean;
    activeJobs: number;
  }> {
    const active = [...this.jobs.values()].filter(
      (j) =>
        (j.state === 'queued' || j.state === 'needs_input') &&
        (!conversationId || j.binding.conversationId === conversationId)
    );
    if (active.length === 0) {
      return { idle: true, timedOut: false, activeJobs: 0 };
    }
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, Math.max(1, timeoutMs));
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled(active.map((j) => j.done)), timeoutPromise]);
    if (timer) clearTimeout(timer);
    const remaining = [...this.jobs.values()].filter(
      (j) =>
        (j.state === 'queued' || j.state === 'needs_input') &&
        (!conversationId || j.binding.conversationId === conversationId)
    ).length;
    return { idle: remaining === 0 && !timedOut, timedOut, activeJobs: remaining };
  }

  /** Cancels all active jobs for `conversationId` and returns an explicit retirement receipt. */
  async cancelAndDrain(conversationId: string, timeoutMs = 2000): Promise<{
    cancelled: number;
    epoch: number;
    settled: boolean;
    timedOut: boolean;
  }> {
    const cancelled = this.cancelConversationJobs(conversationId);
    const drain = await this.waitForIdle(timeoutMs, conversationId);
    return {
      cancelled,
      epoch: this.currentEpoch(conversationId),
      settled: drain.idle,
      timedOut: drain.timedOut,
    };
  }

  notifyNeedsInput(jobId: string, question: string): boolean {
    return this.deliver(jobId, 'job.needs_input', 'needs_input', question, question);
  }

  notifyCompleted(jobId: string, summary: string): boolean {
    return this.deliver(jobId, 'job.completed', 'completed', summary);
  }

  notifyFailed(jobId: string, error: string): boolean {
    return this.deliver(jobId, 'job.failed', 'failed', error);
  }

  private deliver(
    jobId: string,
    event: 'job.needs_input' | 'job.completed' | 'job.failed',
    nextState: HandoffJobState,
    message: string,
    question?: string
  ): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.state === 'cancelled') return false;
    const convId = job.binding.conversationId;
    if (job.binding.runEpoch < this.currentEpoch(convId)) return false;

    job.state = nextState;
    if (nextState === 'completed' || nextState === 'failed') {
      job.resolveDone();
    }

    // Persist follow-up into ChatStore so refreshes/reconnects always see the completion in history
    let assistantMessageId: string | undefined;
    const store = this.chatStore?.();
    if (store && store.get(convId)) {
      const saved = store.append(convId, {
        role: 'assistant',
        content: message,
        status: nextState === 'failed' ? 'error' : 'complete',
      });
      assistantMessageId = saved.id;
    }

    const voiceDeferred = Boolean(this.isVoiceActive?.(convId));
    const frame: HandoffJobUpdateFrame = {
      type: 'job_update',
      event,
      jobId,
      conversationId: convId,
      runEpoch: job.binding.runEpoch,
      status: nextState,
      title: job.title,
      message,
      ...(question && { question }),
      ...(assistantMessageId && { assistantMessageId }),
      ...(voiceDeferred && { voiceDeferred }),
      at: this.now(),
    };

    getPresenceBus().publish({
      kind: event,
      jobId,
      conversationId: convId,
      title: job.title,
      runEpoch: job.binding.runEpoch,
      message,
    });

    const subs = this.subscribers.get(convId);
    if (subs && subs.size > 0) {
      for (const sub of subs) sub.send(frame);
    } else {
      const buf = this.pendingDelivery.get(convId) ?? [];
      buf.push(frame);
      while (buf.length > this.maxPending) buf.shift();
      this.pendingDelivery.set(convId, buf);
    }
    return true;
  }
}

let sharedHandoffBus: AsyncHandoffBus | undefined;

export function getSharedHandoffBus(options?: AsyncHandoffBusOptions): AsyncHandoffBus {
  if (!sharedHandoffBus) {
    sharedHandoffBus = new AsyncHandoffBus(options);
  }
  return sharedHandoffBus;
}
