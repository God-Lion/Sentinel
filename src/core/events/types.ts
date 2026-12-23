/**
 * Core Event Sourcing Contracts, Schemas, Canonical JSON, UUIDv7 & Hash Chaining.
 *
 * Imports ONLY `node:crypto` and `zod`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

export const EVENT_GENESIS_HASH = '0'.repeat(64);

export const SentinelAggregateTypeSchema = z.enum([
  'session',
  'task',
  'pipeline_run',
  'approval_gate',
  'vad_turn',
]);
export type SentinelAggregateType = z.infer<typeof SentinelAggregateTypeSchema>;

export const EventTypeSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/,
    'eventType must be dot-separated snake_case (e.g. task.status_changed)'
  );

export const EventAppendInputSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(256),
  aggregateType: SentinelAggregateTypeSchema,
  aggregateId: z.string().trim().min(1).max(256),
  eventType: EventTypeSchema,
  expectedVersion: z.number().int().nonnegative().optional(),
  correlationId: z.string().trim().min(1).max(256),
  causationId: z.string().trim().min(1).max(256).optional(),
  untrusted: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()),
});
export type EventAppendInput = z.infer<typeof EventAppendInputSchema>;

export interface SentinelEventRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly aggregateType: SentinelAggregateType;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly version: number;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly payloadJson: string;
  readonly untrusted: boolean;
  readonly prevHash: string;
  readonly hash: string;
  readonly createdAtMs: number;
}

export interface SnapshotRecord {
  readonly aggregateType: SentinelAggregateType;
  readonly aggregateId: string;
  readonly lastSeq: number;
  readonly version: number;
  readonly stateJson: string;
  readonly createdAtMs: number;
}

export type OutboxStatus = 'pending' | 'published' | 'dead_letter';

export interface OutboxRecord {
  readonly id: number;
  readonly seq: number;
  readonly eventId: string;
  readonly channel: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextAttemptAtMs: number;
  readonly lastError?: string;
  readonly publishedAtMs?: number;
  readonly createdAtMs: number;
}

export type DeferredStatus = 'deferred' | 'requeued' | 'discarded';

export type PreBusRejectCode =
  | 'schema_invalid'
  | 'payload_too_large'
  | 'secret_residual'
  | 'semantic_rejected'
  | 'semantic_error'
  | 'semantic_timeout';

export interface DeferredEventRecord {
  readonly id: number;
  readonly idempotencyKey: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly untrusted: boolean;
  readonly payloadJson: string;
  readonly reasonCode: PreBusRejectCode;
  readonly reasonDetail: string;
  readonly status: DeferredStatus;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export class OptimisticConcurrencyError extends Error {
  constructor(
    readonly aggregateType: SentinelAggregateType,
    readonly aggregateId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number
  ) {
    super(
      `Optimistic concurrency conflict on ${aggregateType}:${aggregateId} ` +
        `(expected version ${expectedVersion}, actual ${actualVersion})`
    );
    this.name = 'OptimisticConcurrencyError';
  }
}

/**
 * Generates an RFC 9562 UUIDv7 identifier (48-bit Unix ms timestamp + version 7 + variant 10xx).
 */
export function newEventId(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  // Version 7 (0111) in high nibble of byte 6
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // Variant 10xx in high bits of byte 8
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Recursive key-sorted canonical JSON serializer.
 * - Object properties with value `undefined` are omitted.
 * - Array elements with value `undefined` are normalized to `null`.
 */
export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      return v.map((item) => (item === undefined ? null : normalize(item)));
    }
    if (v && typeof v === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[key];
        if (val !== undefined) {
          sorted[key] = normalize(val);
        }
      }
      return sorted;
    }
    return v === undefined ? null : v;
  };
  return JSON.stringify(normalize(value));
}

/** Computes raw lowercase 64-char SHA-256 chain digest over `${seq}\n${eventId}\n${payloadJson}\n${prevHash}`. */
export function computeEventHash(params: {
  seq: number;
  eventId: string;
  payloadJson: string;
  prevHash: string;
}): string {
  return createHash('sha256')
    .update(`${params.seq}\n${params.eventId}\n${params.payloadJson}\n${params.prevHash}`, 'utf8')
    .digest('hex');
}
