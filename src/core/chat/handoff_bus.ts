/**
 * Session-Bound Async Handoff & Completion Bus ("Side-Queue + Keep Talking").
 *
 * Enables non-blocking conversational turns:
 * 1. Immediate admission receipt (`jobId`, `status: 'queued'`) + short ack / clarifying question.
 * 2. Background execution fenced by `(runEpoch, AbortSignal, trustTier)` and bound to the
 *    originating authenticated principal (`principalSubject`, `tenantId`, `userId`, `connectionId`).
 * 3. Principal-verified WebSocket push back to `conversationId` subscribers on `job.progress`,
 *    `job.needs_input`, `job.approval_needed`, `job.completed`, or `job.failed`:
 *    - Buffers non-intrusively while a turn is actively streaming (`beginStream` / `endStream`),
 *      flushing cleanly once the active reply settles.
 *    - Deduplicates completion receipts by `(jobId, attempt, event)` so reconnects/replays
 *      never emit duplicate "I finished X" messages.
 *    - Persists to `ChatStore` and buffers in `pendingDelivery` for reconnect replay.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';
import type { ChannelId } from '../channels/types.js';
import { SILENT_NO_REPLY_TOKEN } from '../channels/outbound_hygiene.js';
import { defaultTrustTierForChannel, resolveProfileSensitivity, type ProfileSensitivity } from '../channels/ingress_admission.js';
import type { TrustTier } from '../security/trust_tiers.js';
import {
  PAYLOAD_BOUNDS,
  assertPayloadWithinBounds,
  normalizeProvenance,
  type WriteProvenance,
} from '../security/provenance.js';
import { getPresenceBus } from '../presence/bus.js';
import type { ChatStore } from './store.js';

export type ReplyPolicy = 'immediate_ack_and_push' | 'ask_before_queue' | 'silent_until_done';
export type HandoffJobState = 'queued' | 'needs_input' | 'approval_needed' | 'completed' | 'failed' | 'cancelled';
export type HandoffEventKind = 'job.queued' | 'job.progress' | 'job.needs_input' | 'job.approval_needed' | 'job.completed' | 'job.failed';

export interface ReplyTargetBinding {
  conversationId: string;
  channel?: ChannelId;
  threadId?: string;
  originClientId?: string;
  connectionId?: string;
  userId?: string;
  principalSubject?: string;
  tenantId?: string;
  turnId?: string;
  idempotencyKey?: string;
  profile?: string;
  profileSensitivity?: ProfileSensitivity;
  runEpoch: number;
  trustTier: TrustTier;
  replyPolicy: ReplyPolicy;
  provenance: WriteProvenance;
}

export interface HandoffJobUpdateFrame {
  type: 'job_update';
  event: HandoffEventKind;
  jobId: string;
  conversationId: string;
  runEpoch: number;
  status: HandoffJobState;
  title: string;
  message: string;
  question?: string;
  attempt: number;
  receiptKey: string;
  assistantMessageId?: string;
  voiceDeferred?: boolean;
  deferredAfterStream?: boolean;
  replayed?: boolean;
  provenance?: WriteProvenance;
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
  connectionId?: string;
  userId?: string;
  principalSubject?: string;
  tenantId?: string;
  turnId?: string;
  profile?: string;
  profileSensitivity?: ProfileSensitivity;
  trustTier?: TrustTier;
  replyPolicy?: ReplyPolicy;
  idempotencyKey?: string;
  clarifyingQuestion?: string;
  provenance?: Partial<WriteProvenance>;
}

export interface HandoffSubscriber {
  clientId: string;
  principalSubject?: string;
  tenantId?: string;
  userId?: string;
  send(frame: HandoffJobUpdateFrame): void;
}

export interface AsyncHandoffBusOptions {
  chatStore?: () => ChatStore | undefined;
  isVoiceActive?: (conversationId: string) => boolean;
  isStreaming?: (conversationId: string) => boolean;
  now?: () => number;
  maxPendingPerConversation?: number;
  /** Optional SQLite path to persist pending deliveries, receipts, and conversation epochs across restarts. */
  dbPath?: string;
}

interface PendingEnvelope {
  frame: HandoffJobUpdateFrame;
  binding: ReplyTargetBinding;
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

const MAX_DELIVERED_RECEIPTS = 2_000;

/**
 * Verifies that a WS subscriber belongs to the same authenticated principal/tenant/user
 * that queued the job. Never broadcasts a principal-bound job to another user's socket.
 */
export function subscriberMatchesBinding(binding: ReplyTargetBinding, subscriber: HandoffSubscriber): boolean {
  if (binding.principalSubject && subscriber.principalSubject !== binding.principalSubject) return false;
  if (binding.tenantId && subscriber.tenantId && subscriber.tenantId !== binding.tenantId) return false;
  if (binding.tenantId && binding.principalSubject && !subscriber.tenantId) return false;
  if (binding.userId && subscriber.userId && subscriber.userId !== binding.userId) return false;
  return true;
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
  private readonly pendingDelivery = new Map<string, PendingEnvelope[]>();
  private readonly streamingCounts = new Map<string, number>();
  private readonly jobs = new Map<string, TrackedJob>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly deliveredReceipts = new Set<string>();
  private readonly epochs = new Map<string, number>();
  private readonly maxPending: number;
  private readonly now: () => number;
  private readonly chatStore?: () => ChatStore | undefined;
  private readonly isVoiceActive?: (conversationId: string) => boolean;
  private readonly isStreamingFn?: (conversationId: string) => boolean;
  private db: Database.Database | null = null;

  constructor(options: AsyncHandoffBusOptions = {}) {
    this.chatStore = options.chatStore;
    this.isVoiceActive = options.isVoiceActive;
    this.isStreamingFn = options.isStreaming;
    this.now = options.now ?? Date.now;
    this.maxPending = Math.max(1, options.maxPendingPerConversation ?? 25);
    if (options.dbPath) this.initDb(options.dbPath);
  }

  private initDb(dbPath: string): void {
    this.db = openDatabase(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS handoff_pending (
        conversation_id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS handoff_receipts (
        receipt_key TEXT PRIMARY KEY,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS handoff_epochs (
        conversation_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL
      );
    `);
    for (const r of this.db.prepare('SELECT conversation_id, data FROM handoff_pending').all() as Array<{ conversation_id: string; data: string }>) {
      try {
        const parsed = JSON.parse(r.data) as PendingEnvelope[];
        if (Array.isArray(parsed) && parsed.length > 0) this.pendingDelivery.set(r.conversation_id, parsed);
      } catch {
        // Ignore corrupted row
      }
    }
    for (const r of this.db.prepare('SELECT receipt_key FROM handoff_receipts ORDER BY at ASC').all() as Array<{ receipt_key: string }>) {
      this.deliveredReceipts.add(r.receipt_key);
    }
    for (const r of this.db.prepare('SELECT conversation_id, epoch FROM handoff_epochs').all() as Array<{ conversation_id: string; epoch: number }>) {
      this.epochs.set(r.conversation_id, r.epoch);
    }
  }

  private persistPending(convId: string): void {
    if (!this.db) return;
    const list = this.pendingDelivery.get(convId);
    if (!list || list.length === 0) {
      this.db.prepare('DELETE FROM handoff_pending WHERE conversation_id = ?').run(convId);
    } else {
      this.db.prepare('INSERT OR REPLACE INTO handoff_pending (conversation_id, data) VALUES (?, ?)').run(convId, JSON.stringify(list));
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  currentEpoch(conversationId: string): number {
    return this.epochs.get(conversationId) ?? 0;
  }

  /** Marks an active conversational stream on `conversationId` so completion pushes defer until it settles. */
  beginStream(conversationId: string): void {
    this.streamingCounts.set(conversationId, (this.streamingCounts.get(conversationId) ?? 0) + 1);
  }

  /** Ends an active stream on `conversationId` and flushes any deferred completion frames to authorized sockets. */
  endStream(conversationId: string): number {
    const next = Math.max(0, (this.streamingCounts.get(conversationId) ?? 0) - 1);
    if (next === 0) this.streamingCounts.delete(conversationId);
    else this.streamingCounts.set(conversationId, next);
    if (next > 0) return 0;
    return this.flushPendingToSubscribers(conversationId, { deferredAfterStream: true });
  }

  isConversationStreaming(conversationId: string): boolean {
    return (this.streamingCounts.get(conversationId) ?? 0) > 0 || Boolean(this.isStreamingFn?.(conversationId));
  }

  private flushPendingToSubscribers(
    conversationId: string,
    flags: { replayed?: boolean; deferredAfterStream?: boolean }
  ): number {
    const queued = this.pendingDelivery.get(conversationId);
    const subs = this.subscribers.get(conversationId);
    if (!queued || queued.length === 0 || !subs || subs.size === 0) return 0;

    const remaining: PendingEnvelope[] = [];
    let delivered = 0;
    for (const env of queued) {
      const authorized = [...subs].filter((s) => subscriberMatchesBinding(env.binding, s));
      if (authorized.length === 0) {
        remaining.push(env);
        continue;
      }
      const outFrame: HandoffJobUpdateFrame = { ...env.frame, ...flags };
      for (const sub of authorized) sub.send(outFrame);
      delivered++;
    }
    if (remaining.length > 0) this.pendingDelivery.set(conversationId, remaining);
    else this.pendingDelivery.delete(conversationId);
    this.persistPending(conversationId);
    return delivered;
  }

  /** Subscribes a WS client to `conversationId` and replays any authorized buffered `pending_delivery` updates. */
  subscribe(conversationId: string, subscriber: HandoffSubscriber): () => void {
    let set = this.subscribers.get(conversationId);
    if (!set) {
      set = new Set();
      this.subscribers.set(conversationId, set);
    }
    set.add(subscriber);

    if (!this.isConversationStreaming(conversationId)) {
      this.flushPendingToSubscribers(conversationId, { replayed: true });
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

  authorizedSubscriberCount(conversationId: string, binding: ReplyTargetBinding): number {
    const subs = this.subscribers.get(conversationId);
    if (!subs) return 0;
    let count = 0;
    for (const sub of subs) {
      if (subscriberMatchesBinding(binding, sub)) count++;
    }
    return count;
  }

  private buildBinding(input: HandoffEnqueueInput, idem: string | undefined): ReplyTargetBinding {
    const binding: ReplyTargetBinding = {
      conversationId: input.conversationId,
      ...(input.channel && { channel: input.channel }),
      ...(input.threadId && { threadId: input.threadId }),
      ...(input.originClientId && { originClientId: input.originClientId }),
      ...(input.connectionId && { connectionId: input.connectionId }),
      ...(input.userId && { userId: input.userId }),
      ...(input.principalSubject && { principalSubject: input.principalSubject }),
      ...(input.tenantId && { tenantId: input.tenantId }),
      ...(input.turnId && { turnId: input.turnId }),
      ...(idem && { idempotencyKey: idem }),
      ...(input.profile && { profile: input.profile }),
      profileSensitivity: input.profileSensitivity ?? resolveProfileSensitivity(input.profile),
      runEpoch: this.currentEpoch(input.conversationId),
      trustTier: input.trustTier ?? defaultTrustTierForChannel(input.channel),
      replyPolicy: input.replyPolicy ?? 'immediate_ack_and_push',
      provenance: normalizeProvenance(
        {
          origin: input.provenance?.origin ?? 'external_user',
          verified: input.provenance?.verified ?? Boolean(input.principalSubject || input.userId),
          actor: input.provenance?.actor ?? input.userId,
          sourceSessionId: input.provenance?.sourceSessionId ?? input.conversationId,
          principalSubject: input.provenance?.principalSubject ?? input.principalSubject,
          tenantId: input.provenance?.tenantId ?? input.tenantId,
          recordedAt: input.provenance?.recordedAt,
        },
        'external_user',
        this.now
      ),
    };
    assertPayloadWithinBounds('handoff_provenance', binding.provenance, PAYLOAD_BOUNDS.maxProvenanceBytes);
    return binding;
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
    const binding = this.buildBinding(input, idem);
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
    this.db?.prepare('INSERT OR REPLACE INTO handoff_epochs (conversation_id, epoch) VALUES (?, ?)').run(conversationId, nextEpoch);
    this.chatStore?.()?.bumpEpoch(conversationId);
    this.pendingDelivery.delete(conversationId);
    this.persistPending(conversationId);

    let cancelled = 0;
    for (const job of this.jobs.values()) {
      if (job.binding.conversationId !== conversationId) continue;
      if (job.state === 'queued' || job.state === 'needs_input' || job.state === 'approval_needed') {
        job.state = 'cancelled';
        job.abort.abort(new Error('Conversation job cancelled'));
        job.resolveDone();
        cancelled++;
      }
    }
    return cancelled;
  }

  /** Explicit settlement contract alias for completing a background handoff job. */
  markComplete(jobId: string, summary: string, attempt = 1): boolean {
    return this.notifyCompleted(jobId, summary, attempt);
  }

  /** Bounded drain waiting for active (`queued` / `needs_input` / `approval_needed`) handoff jobs to settle. */
  async waitForIdle(timeoutMs = 5000, conversationId?: string): Promise<{
    idle: boolean;
    timedOut: boolean;
    activeJobs: number;
  }> {
    const isActive = (j: TrackedJob) =>
      (j.state === 'queued' || j.state === 'needs_input' || j.state === 'approval_needed') &&
      (!conversationId || j.binding.conversationId === conversationId);
    const active = [...this.jobs.values()].filter(isActive);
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
    const remaining = [...this.jobs.values()].filter(isActive).length;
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

  notifyProgress(jobId: string, message: string, attempt = 1): boolean {
    return this.deliver(jobId, 'job.progress', 'queued', message, undefined, attempt, false);
  }

  notifyNeedsInput(jobId: string, question: string, attempt = 1): boolean {
    return this.deliver(jobId, 'job.needs_input', 'needs_input', question, question, attempt, true);
  }

  notifyApprovalNeeded(jobId: string, summary: string, attempt = 1): boolean {
    return this.deliver(jobId, 'job.approval_needed', 'approval_needed', summary, undefined, attempt, true);
  }

  notifyCompleted(jobId: string, summary: string, attempt = 1): boolean {
    return this.deliver(jobId, 'job.completed', 'completed', summary, undefined, attempt, true);
  }

  notifyFailed(jobId: string, error: string, attempt = 1): boolean {
    return this.deliver(jobId, 'job.failed', 'failed', error, undefined, attempt, true);
  }

  private recordReceipt(receiptKey: string): boolean {
    if (this.deliveredReceipts.has(receiptKey)) return false;
    this.deliveredReceipts.add(receiptKey);
    this.db?.prepare('INSERT OR REPLACE INTO handoff_receipts (receipt_key, at) VALUES (?, ?)').run(receiptKey, this.now());
    if (this.deliveredReceipts.size > MAX_DELIVERED_RECEIPTS) {
      const oldest = this.deliveredReceipts.values().next().value;
      if (oldest !== undefined) {
        this.deliveredReceipts.delete(oldest);
        this.db?.prepare('DELETE FROM handoff_receipts WHERE receipt_key = ?').run(oldest);
      }
    }
    return true;
  }

  private bufferPending(convId: string, envelope: PendingEnvelope): void {
    const buf = this.pendingDelivery.get(convId) ?? [];
    buf.push(envelope);
    while (buf.length > this.maxPending) buf.shift();
    this.pendingDelivery.set(convId, buf);
    this.persistPending(convId);
  }

  private deliver(
    jobId: string,
    event: Exclude<HandoffEventKind, 'job.queued'>,
    nextState: HandoffJobState,
    message: string,
    question: string | undefined,
    attempt: number,
    persistToChat: boolean
  ): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.state === 'cancelled') return false;
    const convId = job.binding.conversationId;
    if (job.binding.runEpoch < this.currentEpoch(convId)) return false;

    assertPayloadWithinBounds('handoff_message', message, PAYLOAD_BOUNDS.maxContentChars);

    const receiptKey = `${jobId}:${attempt}:${event}`;
    if (event !== 'job.progress' && !this.recordReceipt(receiptKey)) {
      return false;
    }

    job.state = nextState;
    if (nextState === 'completed' || nextState === 'failed') {
      job.resolveDone();
    }

    let assistantMessageId: string | undefined;
    const store = persistToChat ? this.chatStore?.() : undefined;
    const deliveryProvenance: WriteProvenance = {
      origin: job.binding.provenance.origin === 'external_user' ? 'internal_system' : job.binding.provenance.origin,
      verified: job.binding.provenance.verified,
      actor: `handoff:${jobId}`,
      sourceSessionId: convId,
      ...(job.binding.principalSubject && { principalSubject: job.binding.principalSubject }),
      ...(job.binding.tenantId && { tenantId: job.binding.tenantId }),
      recordedAt: this.now(),
    };
    if (store && store.get(convId)) {
      const saved = store.append(convId, {
        role: 'assistant',
        content: message,
        status: nextState === 'failed' ? 'error' : 'complete',
        provenance: deliveryProvenance,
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
      attempt,
      receiptKey,
      ...(assistantMessageId && { assistantMessageId }),
      ...(voiceDeferred && { voiceDeferred }),
      provenance: deliveryProvenance,
      at: this.now(),
    };

    const presenceKind = event === 'job.approval_needed' ? 'job.needs_input' : event;
    if (presenceKind !== 'job.progress') {
      getPresenceBus().publish({
        kind: presenceKind,
        jobId,
        conversationId: convId,
        title: job.title,
        runEpoch: job.binding.runEpoch,
        message,
      });
    }

    const streaming = this.isConversationStreaming(convId);
    const subs = this.subscribers.get(convId);
    const authorized = subs ? [...subs].filter((s) => subscriberMatchesBinding(job.binding, s)) : [];
    if (!streaming && authorized.length > 0) {
      for (const sub of authorized) sub.send(frame);
    } else if (event !== 'job.progress') {
      this.bufferPending(convId, { frame, binding: job.binding });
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
