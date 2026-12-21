/**
 * Canonical Turn Bus — single-owner, contract-driven turn envelope across all channels
 * (`web`, `slack`, `telegram`, `teams`, `discord`, `whatsapp`, `webhook`, `mcp`, `voice`, `a2a`).
 *
 * Enforces Zod schema validation, monotonic turn sequence IDs, bounded backpressure,
 * and explicit AbortSignal / deadline budgets on every dispatched turn.
 */
import { z } from 'zod';
import type { InboundMessage } from './types.js';

export const TurnChannelSchema = z.enum([
  'web',
  'slack',
  'telegram',
  'teams',
  'discord',
  'whatsapp',
  'webhook',
  'mcp',
  'voice',
  'a2a',
]);

export type TurnChannel = z.infer<typeof TurnChannelSchema>;

export const TurnEnvelopeSchema = z.object({
  turnId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  channel: TurnChannelSchema,
  threadId: z.string().min(1),
  userId: z.string().min(1),
  userName: z.string().optional(),
  text: z.string(),
  kind: z.enum(['text', 'command', 'voice', 'event']).default('text'),
  profile: z.string().optional(),
  replyTo: z.string().optional(),
  idempotencyKey: z.string().optional(),
  timestamp: z.number().int().nonnegative(),
  deadlineMs: z.number().int().positive().max(300_000).default(30_000),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type TurnEnvelope = z.infer<typeof TurnEnvelopeSchema>;

export type TurnErrorCode =
  | 'VALIDATION_ERROR'
  | 'BACKPRESSURE'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'NO_HANDLER'
  | 'HANDLER_ERROR';

export interface TurnDispatchResult {
  ok: boolean;
  turnId: string;
  seq: number;
  replyText?: string;
  replyMarkdown?: string;
  errorCode?: TurnErrorCode;
  error?: string;
  durationMs: number;
}

export type TurnHandler = (
  envelope: TurnEnvelope,
  signal: AbortSignal
) => Promise<{ replyText?: string; replyMarkdown?: string } | void>;

export interface TurnBusOptions {
  maxInflight?: number;
  defaultDeadlineMs?: number;
  clock?: () => number;
}

export class TurnBus {
  private seqCounter = 0;
  private inflight = 0;
  private handler: TurnHandler | null = null;
  private readonly maxInflight: number;
  private readonly defaultDeadlineMs: number;
  private readonly clock: () => number;

  constructor(options: TurnBusOptions = {}) {
    this.maxInflight = Math.max(1, options.maxInflight ?? 64);
    this.defaultDeadlineMs = Math.max(100, options.defaultDeadlineMs ?? 30_000);
    this.clock = options.clock ?? (() => Date.now());
  }

  registerHandler(handler: TurnHandler): void {
    this.handler = handler;
  }

  get stats(): { seq: number; inflight: number; maxInflight: number } {
    return { seq: this.seqCounter, inflight: this.inflight, maxInflight: this.maxInflight };
  }

  /** Converts a channel adapter `InboundMessage` into a validated canonical `TurnEnvelope`. */
  toEnvelope(
    msg: InboundMessage,
    overrides?: { deadlineMs?: number; voice?: boolean; metadata?: Record<string, unknown> }
  ): TurnEnvelope {
    const seq = ++this.seqCounter;
    const channel: TurnChannel = TurnChannelSchema.safeParse(msg.channel).success
      ? (msg.channel as TurnChannel)
      : 'webhook';
    const kind = overrides?.voice ? 'voice' : msg.kind === 'command' ? 'command' : 'text';
    return TurnEnvelopeSchema.parse({
      turnId: `turn_${seq}_${this.clock()}`,
      seq,
      channel,
      threadId: msg.threadId || 'default',
      userId: msg.userId || 'anonymous',
      userName: msg.userName,
      text: msg.text ?? '',
      kind,
      profile: msg.profile,
      replyTo: msg.replyTo,
      idempotencyKey: msg.idempotencyKey,
      timestamp: msg.timestamp || this.clock(),
      deadlineMs: overrides?.deadlineMs ?? this.defaultDeadlineMs,
      metadata: overrides?.metadata,
    });
  }

  async dispatch(rawEnvelope: TurnEnvelope, externalSignal?: AbortSignal): Promise<TurnDispatchResult> {
    const startedAt = this.clock();
    const parsed = TurnEnvelopeSchema.safeParse(rawEnvelope);
    if (!parsed.success) {
      return {
        ok: false,
        turnId: String((rawEnvelope as any)?.turnId ?? 'invalid'),
        seq: Number((rawEnvelope as any)?.seq ?? 0),
        errorCode: 'VALIDATION_ERROR',
        error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        durationMs: this.clock() - startedAt,
      };
    }

    const envelope = parsed.data;
    if (!this.handler) {
      return {
        ok: false,
        turnId: envelope.turnId,
        seq: envelope.seq,
        errorCode: 'NO_HANDLER',
        error: 'TurnBus has no registered handler',
        durationMs: this.clock() - startedAt,
      };
    }

    if (externalSignal?.aborted) {
      return {
        ok: false,
        turnId: envelope.turnId,
        seq: envelope.seq,
        errorCode: 'ABORTED',
        error: 'Turn aborted before dispatch',
        durationMs: this.clock() - startedAt,
      };
    }

    if (this.inflight >= this.maxInflight) {
      return {
        ok: false,
        turnId: envelope.turnId,
        seq: envelope.seq,
        errorCode: 'BACKPRESSURE',
        error: `TurnBus backpressure limit reached (${this.maxInflight} inflight)`,
        durationMs: this.clock() - startedAt,
      };
    }

    this.inflight++;
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Turn timed out after ${envelope.deadlineMs}ms`));
    }, envelope.deadlineMs);

    try {
      const outcome = await Promise.race([
        this.handler(envelope, controller.signal),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => reject(new Error(timedOut ? `Turn timed out after ${envelope.deadlineMs}ms` : 'Turn aborted')),
            { once: true }
          );
        }),
      ]);
      return {
        ok: true,
        turnId: envelope.turnId,
        seq: envelope.seq,
        replyText: outcome?.replyText,
        replyMarkdown: outcome?.replyMarkdown,
        durationMs: this.clock() - startedAt,
      };
    } catch (err: any) {
      return {
        ok: false,
        turnId: envelope.turnId,
        seq: envelope.seq,
        errorCode: timedOut ? 'TIMEOUT' : controller.signal.aborted ? 'ABORTED' : 'HANDLER_ERROR',
        error: err?.message ?? String(err),
        durationMs: this.clock() - startedAt,
      };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      this.inflight--;
    }
  }
}
