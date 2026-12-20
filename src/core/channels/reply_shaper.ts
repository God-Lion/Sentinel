/**
 * Transport-aware reply shaping (`ReplyPlan` -> `DeliveryReceipt`).
 *
 * Separates `progress`, `notice`, `tool_error`, `final`, and `media_failure` payloads so:
 * - External channels strip `<think>`/`<reasoning>` blocks and suppress `progress` / `NO_REPLY` noise.
 * - `tool_error` and `media_failure` receipts are never swallowed.
 * - Length-limited external channels receive fence-aware chunks with attachments only on the final chunk.
 * - Media upload failures downgrade cleanly to a `media_failure` text receipt with an explicit `DeliveryReceipt`.
 */
import { CHANNEL_MAX_CHARS, chunkMarkdownFenceAware, isRenderablePayload } from './outbound_hygiene.js';
import type { ChannelAdapter, ChannelId, OutboundMessage, ReplyPayloadKind } from './types.js';

export interface ReplyPlan {
  readonly channel: ChannelId;
  readonly threadId: string;
  readonly kind: ReplyPayloadKind;
  readonly turnId?: string;
  readonly runId?: string;
  readonly idempotencyKey?: string;
  readonly chunks: OutboundMessage[];
  readonly suppressed: boolean;
  readonly suppressionReason?: string;
  readonly reasoningStripped: boolean;
}

export type ReplyDispatchOutcome = 'queued' | 'delivered' | 'suppressed' | 'failed';

export interface DeliveryReceipt {
  readonly outcome: ReplyDispatchOutcome;
  readonly delivered: boolean;
  readonly suppressed: boolean;
  readonly suppressionReason?: string;
  readonly channel: ChannelId;
  readonly threadId: string;
  readonly kind: ReplyPayloadKind;
  readonly turnId?: string;
  readonly runId?: string;
  readonly idempotencyKey?: string;
  readonly chunksSent: number;
  readonly mediaFailed: boolean;
  readonly error?: string;
  readonly deliveredAt: number;
}

export type ReplyDispatchReceipt = DeliveryReceipt;

/** Constructs an explicit `failed` receipt when adapter delivery throws before completion. */
export function buildFailedDeliveryReceipt(
  channel: ChannelId,
  threadId: string,
  message: OutboundMessage,
  error: unknown,
  now: () => number = Date.now
): DeliveryReceipt {
  return {
    outcome: 'failed',
    delivered: false,
    suppressed: false,
    channel,
    threadId,
    kind: message.kind ?? (message.mediaError ? 'media_failure' : 'final'),
    ...(message.turnId && { turnId: message.turnId }),
    ...(message.runId && { runId: message.runId }),
    ...(message.idempotencyKey && { idempotencyKey: message.idempotencyKey }),
    chunksSent: 0,
    mediaFailed: Boolean(message.attachments?.length || message.mediaError),
    error: error instanceof Error ? error.message : String(error),
    deliveredAt: now(),
  };
}

const REASONING_BLOCK_RE = /<(?:think|thinking|reasoning|thought)>[\s\S]*?<\/(?:think|thinking|reasoning|thought)>/gi;
const UNCLOSED_REASONING_RE = /<(?:think|thinking|reasoning|thought)>[\s\S]*$/i;

/** Removes model reasoning tags (`<think>...</think>`, `<reasoning>...</reasoning>`, or truncated trailing tags). */
export function stripReasoningTokens(text: string): { text: string; stripped: boolean } {
  if (!text) return { text: '', stripped: false };
  const withoutClosed = text.replace(REASONING_BLOCK_RE, '');
  const withoutUnclosed = withoutClosed.replace(UNCLOSED_REASONING_RE, '');
  const cleaned = withoutUnclosed.replace(/\n{3,}/g, '\n\n').trim();
  return { text: cleaned, stripped: cleaned !== text.trim() };
}

function formatMediaFailureFallback(message: OutboundMessage): string {
  const err = message.mediaError;
  if (err) {
    const label = err.name || err.mimeType || 'attachment';
    return `⚠️ Media delivery failed for ${label}: ${err.reason}`;
  }
  return '⚠️ Media delivery failed (attachment could not be sent).';
}

function buildChunks(channelId: ChannelId, shaped: OutboundMessage): OutboundMessage[] {
  const maxChars = CHANNEL_MAX_CHARS[channelId];
  const needsChunk =
    Boolean(maxChars) &&
    !shaped.card &&
    (shaped.text.length > (maxChars ?? Infinity) ||
      Boolean(shaped.markdown && shaped.markdown.length > (maxChars ?? Infinity)));

  if (!needsChunk || !maxChars) {
    return [shaped];
  }

  const textChunks = chunkMarkdownFenceAware(shaped.text, maxChars);
  const mdChunks = shaped.markdown ? chunkMarkdownFenceAware(shaped.markdown, maxChars) : undefined;
  const total = Math.max(textChunks.length, mdChunks?.length ?? 0);
  const out: OutboundMessage[] = [];
  for (let i = 0; i < total; i++) {
    out.push({
      ...shaped,
      text: textChunks[i] ?? textChunks[textChunks.length - 1] ?? '',
      ...(mdChunks && { markdown: mdChunks[i] }),
      attachments: i === total - 1 ? shaped.attachments : undefined,
    });
  }
  return out;
}

/**
 * Shapes an `OutboundMessage` into a transport-aware `ReplyPlan` for `channelId`.
 */
export function shapeReplyPlan(
  channelId: ChannelId,
  threadId: string,
  message: OutboundMessage
): ReplyPlan {
  const kind: ReplyPayloadKind = message.kind ?? (message.mediaError ? 'media_failure' : 'final');
  const isExternal = channelId !== 'web';
  const baseMeta = {
    channel: channelId,
    threadId,
    kind,
    ...(message.turnId && { turnId: message.turnId }),
    ...(message.runId && { runId: message.runId }),
    ...(message.idempotencyKey && { idempotencyKey: message.idempotencyKey }),
  };

  if (isExternal && kind === 'progress') {
    return {
      ...baseMeta,
      chunks: [],
      suppressed: true,
      suppressionReason: 'progress_suppressed_on_external',
      reasoningStripped: false,
    };
  }

  let text = message.text ?? '';
  let markdown = message.markdown;
  let reasoningStripped = false;

  if (isExternal) {
    const cleanText = stripReasoningTokens(text);
    text = cleanText.text;
    reasoningStripped = cleanText.stripped;
    if (typeof markdown === 'string') {
      const cleanMd = stripReasoningTokens(markdown);
      markdown = cleanMd.text || undefined;
      reasoningStripped = reasoningStripped || cleanMd.stripped;
    }
  }

  // Always preserve tool_error and media_failure receipts even if body text was empty
  if (kind === 'media_failure' && !text.trim()) {
    text = formatMediaFailureFallback(message);
  } else if (kind === 'tool_error' && !text.trim()) {
    text = '⚠️ Tool execution failed.';
  }

  const hasRichPayload = Boolean(message.card) || Boolean(message.attachments && message.attachments.length > 0);
  const preserveFailure = kind === 'tool_error' || kind === 'media_failure';
  if (!hasRichPayload && !preserveFailure && !isRenderablePayload(text, markdown, message.silent)) {
    return {
      ...baseMeta,
      chunks: [],
      suppressed: true,
      suppressionReason: message.silent ? 'explicit_silent' : 'non_renderable_or_no_reply',
      reasoningStripped,
    };
  }

  const shaped: OutboundMessage = {
    ...message,
    kind,
    text,
    ...(markdown !== undefined ? { markdown } : {}),
  };

  return {
    ...baseMeta,
    chunks: buildChunks(channelId, shaped),
    suppressed: false,
    reasoningStripped,
  };
}

/**
 * Executes a `ReplyPlan` against `adapter` and returns an explicit `DeliveryReceipt`.
 * If an attachment-bearing chunk fails to send, emits a fallback `media_failure` text receipt
 * so attachment errors are surfaced rather than swallowed.
 */
export async function deliverShapedReply(
  adapter: ChannelAdapter,
  channelId: ChannelId,
  threadId: string,
  message: OutboundMessage,
  now: () => number = Date.now
): Promise<DeliveryReceipt> {
  const plan = shapeReplyPlan(channelId, threadId, message);
  const baseReceipt = {
    channel: plan.channel,
    threadId: plan.threadId,
    kind: plan.kind,
    ...(plan.turnId && { turnId: plan.turnId }),
    ...(plan.runId && { runId: plan.runId }),
    ...(plan.idempotencyKey && { idempotencyKey: plan.idempotencyKey }),
  };

  if (plan.suppressed || plan.chunks.length === 0) {
    return {
      ...baseReceipt,
      outcome: 'suppressed',
      delivered: false,
      suppressed: true,
      ...(plan.suppressionReason && { suppressionReason: plan.suppressionReason }),
      chunksSent: 0,
      mediaFailed: false,
      deliveredAt: now(),
    };
  }

  let chunksSent = 0;
  for (const chunk of plan.chunks) {
    try {
      await adapter.send(threadId, chunk);
      chunksSent++;
    } catch (err: any) {
      const hasAttachments = Boolean(chunk.attachments && chunk.attachments.length > 0);
      if (hasAttachments) {
        const reason = err?.message ?? String(err);
        const firstAtt = chunk.attachments![0];
        const fallbackText = chunk.text
          ? `${chunk.text}\n\n⚠️ Media delivery failed for ${firstAtt?.name ?? 'attachment'}: ${reason}`
          : `⚠️ Media delivery failed for ${firstAtt?.name ?? 'attachment'}: ${reason}`;
        try {
          await adapter.send(threadId, {
            ...chunk,
            kind: 'media_failure',
            text: fallbackText,
            markdown: undefined,
            attachments: undefined,
            mediaError: { name: firstAtt?.name, mimeType: firstAtt?.mimeType, reason },
          });
          chunksSent++;
        } catch {
          // Fallback delivery also failed; still return explicit mediaFailed receipt
        }
        return {
          ...baseReceipt,
          outcome: chunksSent > 0 ? 'delivered' : 'failed',
          kind: 'media_failure',
          delivered: chunksSent > 0,
          suppressed: false,
          chunksSent,
          mediaFailed: true,
          error: reason,
          deliveredAt: now(),
        };
      }
      throw err;
    }
  }

  return {
    ...baseReceipt,
    outcome: 'delivered',
    delivered: true,
    suppressed: false,
    chunksSent,
    mediaFailed: plan.kind === 'media_failure',
    deliveredAt: now(),
  };
}
