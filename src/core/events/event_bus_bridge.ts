/**
 * Write-First / Publish-After Outbox Bridge.
 *
 * Strictly enforces:
 *   1. Pre-bus filter runs ahead of `event_outbox`.
 *      - Pass -> atomically commits to `event_log` + `event_outbox` in one SQLite transaction.
 *      - Defer/reject/timeout/error -> persists sanitized record to `event_deferred_backlog`
 *        (never hits `event_outbox` or the pub/sub sink).
 *   2. Async outbox drainer publishes committed events in `ORDER BY seq ASC` with
 *      at-least-once delivery, exponential backoff retries, and dead-lettering.
 *   3. Restart-safe: un-drained pending outbox rows are picked up automatically on resume.
 */
import { telemetryPipeline } from '../telemetry/event_stream.js';
import type { EventStore } from './event_store.js';
import { PreBusFilter } from './pre_bus_filter.js';
import type {
  DeferredEventRecord,
  EventAppendInput,
  PreBusRejectCode,
  SentinelAggregateType,
  SentinelEventRecord,
} from './types.js';

export interface PublishedEventEnvelope {
  readonly seq: number;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly aggregateType: SentinelAggregateType;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly version: number;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly untrusted: boolean;
  readonly payload: Record<string, unknown>;
  readonly hash: string;
  readonly createdAtMs: number;
}

export type EventPublishSink = (
  channel: string,
  envelope: PublishedEventEnvelope
) => Promise<void> | void;

export interface EventBusBridgeOptions {
  store: EventStore;
  filter?: PreBusFilter;
  sink?: EventPublishSink;
  defaultChannel?: string;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
}

export type BridgePublishResult =
  | {
      status: 'committed';
      record: SentinelEventRecord;
      deduplicated: boolean;
      intent?: string;
      entities?: string[];
    }
  | {
      status: 'deferred';
      deferred: DeferredEventRecord;
      code: PreBusRejectCode;
      reason: string;
    };

export interface DrainOutboxResult {
  attempted: number;
  published: number;
  retried: number;
  deadLettered: number;
}

export interface ReevaluateDeferredResult {
  evaluated: number;
  promoted: number;
  stillDeferred: number;
}

function toEnvelope(record: SentinelEventRecord): PublishedEventEnvelope {
  return {
    seq: record.seq,
    eventId: record.eventId,
    idempotencyKey: record.idempotencyKey,
    aggregateType: record.aggregateType,
    aggregateId: record.aggregateId,
    eventType: record.eventType,
    version: record.version,
    correlationId: record.correlationId,
    causationId: record.causationId,
    untrusted: record.untrusted,
    payload: JSON.parse(record.payloadJson) as Record<string, unknown>,
    hash: record.hash,
    createdAtMs: record.createdAtMs,
  };
}

export class EventBusBridge {
  private readonly store: EventStore;
  private readonly filter: PreBusFilter;
  private readonly sink: EventPublishSink;
  private readonly defaultChannel: string;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;

  private timer: NodeJS.Timeout | undefined;
  private draining = false;

  constructor(options: EventBusBridgeOptions) {
    this.store = options.store;
    this.filter = options.filter ?? new PreBusFilter();
    this.sink =
      options.sink ??
      ((channel, envelope) => {
        telemetryPipeline.redis.publish(channel, envelope);
      });
    this.defaultChannel = options.defaultChannel ?? 'sentinel_events';
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 500);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 30_000);
    this.now = options.now ?? Date.now;
  }

  /**
   * Filters and persists an event. Committed events enter `event_log` + `event_outbox` atomically;
   * rejected/errored/timed-out events enter `event_deferred_backlog` and never reach the bus.
   */
  async publish(
    input: EventAppendInput,
    options: { channel?: string } = {}
  ): Promise<BridgePublishResult> {
    const verdict = await this.filter.evaluate(input);
    if (verdict.status === 'defer') {
      const deferred = this.store.enqueueDeferred({
        idempotencyKey: String(input?.idempotencyKey || 'missing'),
        aggregateType: String(input?.aggregateType || 'unknown'),
        aggregateId: String(input?.aggregateId || 'unknown'),
        eventType: String(input?.eventType || 'unknown'),
        correlationId: String(input?.correlationId || 'unknown'),
        causationId: input?.causationId,
        untrusted: input?.untrusted,
        payload: verdict.scrubbedPayload,
        reasonCode: verdict.code,
        reasonDetail: verdict.reason,
      });
      return {
        status: 'deferred',
        deferred,
        code: verdict.code,
        reason: verdict.reason,
      };
    }

    const { record, deduplicated } = this.store.append(verdict.scrubbedInput, {
      enqueueOutbox: true,
      channel: options.channel ?? this.defaultChannel,
    });
    return {
      status: 'committed',
      record,
      deduplicated,
      intent: verdict.intent,
      entities: verdict.entities,
    };
  }

  /**
   * Drains ready outbox entries in strict `seq ASC` order.
   * Marks delivered rows `published`, retries failures with exponential backoff,
   * and transitions to `dead_letter` once `attempts >= maxAttempts`.
   */
  async drainOutbox(options: { limit?: number; nowMs?: number } = {}): Promise<DrainOutboxResult> {
    const result: DrainOutboxResult = { attempted: 0, published: 0, retried: 0, deadLettered: 0 };
    if (this.draining) return result;
    this.draining = true;

    try {
      const nowMs = options.nowMs ?? this.now();
      const pending = this.store.listPendingOutbox(nowMs, options.limit ?? 100);
      for (const row of pending) {
        result.attempted += 1;
        const record = this.store.getBySeq(row.seq);
        if (!record) {
          this.store.markOutboxRetry(
            row.id,
            `Event log row missing for seq=${row.seq}`,
            nowMs + this.maxBackoffMs,
            this.maxAttempts
          );
          result.deadLettered += 1;
          continue;
        }
        try {
          await this.sink(row.channel, toEnvelope(record));
          this.store.markOutboxPublished(row.id, nowMs);
          result.published += 1;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** row.attempts);
          const nextStatus = this.store.markOutboxRetry(
            row.id,
            message,
            nowMs + delay,
            this.maxAttempts
          );
          if (nextStatus === 'dead_letter') result.deadLettered += 1;
          else result.retried += 1;
        }
      }
      return result;
    } finally {
      this.draining = false;
    }
  }

  /**
   * Attempts to re-filter and promote a deferred backlog item into `event_log` + `event_outbox`.
   * Evaluates directly via `this.filter.evaluate` so still-deferred items are never duplicated.
   */
  async replayDeferred(
    deferredId: number,
    options: { channel?: string } = {}
  ): Promise<BridgePublishResult | { status: 'not_found' | 'not_deferred'; deferredId: number }> {
    const deferred = this.store.getDeferred(deferredId);
    if (!deferred) return { status: 'not_found', deferredId };
    if (deferred.status !== 'deferred') return { status: 'not_deferred', deferredId };

    const reconstructed: EventAppendInput = {
      idempotencyKey: deferred.idempotencyKey,
      aggregateType: deferred.aggregateType as SentinelAggregateType,
      aggregateId: deferred.aggregateId,
      eventType: deferred.eventType,
      correlationId: deferred.correlationId,
      ...(deferred.causationId ? { causationId: deferred.causationId } : {}),
      untrusted: deferred.untrusted,
      payload: JSON.parse(deferred.payloadJson) as Record<string, unknown>,
    };

    const verdict = await this.filter.evaluate(reconstructed);
    if (verdict.status === 'defer') {
      return { status: 'deferred', deferred, code: verdict.code, reason: verdict.reason };
    }
    const { record, deduplicated } = this.store.append(verdict.scrubbedInput, {
      enqueueOutbox: true,
      channel: options.channel ?? this.defaultChannel,
    });
    this.store.markDeferredStatus(deferredId, 'requeued');
    return { status: 'committed', record, deduplicated, intent: verdict.intent, entities: verdict.entities };
  }

  /**
   * Re-evaluates pending deferred backlog items against the current closed-loop state.
   * Items that pass are promoted to `event_log` + `event_outbox` and marked `requeued`;
   * items that still defer remain in place without duplicating backlog rows.
   */
  async reevaluateDeferred(options: { limit?: number; channel?: string } = {}): Promise<ReevaluateDeferredResult> {
    const items = this.store.listDeferred('deferred', options.limit ?? 100);
    const result: ReevaluateDeferredResult = { evaluated: 0, promoted: 0, stillDeferred: 0 };
    for (const item of items) {
      result.evaluated += 1;
      const outcome = await this.replayDeferred(item.id, { channel: options.channel });
      if (outcome.status === 'committed') result.promoted += 1;
      else result.stillDeferred += 1;
    }
    return result;
  }

  /** Starts periodic background outbox draining (unref'd so it never blocks process exit). */
  start(intervalMs = 250): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.drainOutbox();
    }, Math.max(10, intervalMs));
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  metrics(): {
    outboxPending: number;
    outboxPublished: number;
    outboxDeadLetter: number;
    deferredCount: number;
    latestSeq: number;
  } {
    const outbox = this.store.outboxStats();
    return {
      outboxPending: outbox.pending,
      outboxPublished: outbox.published,
      outboxDeadLetter: outbox.deadLetter,
      deferredCount: this.store.deferredCount('deferred'),
      latestSeq: this.store.latestSeq(),
    };
  }
}
