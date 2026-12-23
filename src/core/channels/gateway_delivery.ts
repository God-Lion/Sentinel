import { createHash } from 'node:crypto';
import { getRunScope } from '../runtime/run_scope.js';
import { formatChannelSummary, resolveProfilePolicyOverlay } from '../runtime/profile_policy.js';
import type { ChannelIdempotencyLedger } from './idempotency.js';
import { buildFailedDeliveryReceipt, deliverShapedReply, type DeliveryReceipt } from './reply_shaper.js';
import { isRenderablePayload } from './outbound_hygiene.js';
import { applyReplyFooter } from './grounded_answers.js';
import type { ThreadAbortCustody, ThreadReplyQueue } from './turn_custody.js';
import type { TurnStatus } from './turn_status.js';
import { authenticateWebhookRequest } from './webhook_request_auth.js';
import { dispatchWebhookToAdapter, extractWebhookDeliveryId } from './webhook_dispatch.js';
import type { ChannelAdapter, ChannelId, InboundMessage, OutboundMessage } from './types.js';

export interface GatewayDeliveryContext {
  readonly adapter: ChannelAdapter;
  readonly idempotency: ChannelIdempotencyLedger;
  readonly clock: () => number;
  recordReceipt(channelId: ChannelId, threadId: string, receipt: DeliveryReceipt): void;
}

function applyProfilePolicyOverlay(message: OutboundMessage): {
  effectiveMessage: OutboundMessage;
  idemKey: string | undefined;
} {
  const activeProfileId = message.profileId ?? getRunScope()?.profilePolicy?.profileId;
  const policyOverlay = activeProfileId
    ? getRunScope()?.profilePolicy?.profileId === activeProfileId
      ? getRunScope()!.profilePolicy!
      : resolveProfilePolicyOverlay(activeProfileId)
    : undefined;

  let effectiveMessage: OutboundMessage = message;
  if (policyOverlay?.channelDeliveryMode === 'ephemeral_redacted') {
    const textSummary = formatChannelSummary(policyOverlay, message.text ?? '');
    const mdSummary = message.markdown ? formatChannelSummary(policyOverlay, message.markdown) : undefined;
    effectiveMessage = {
      ...message,
      text: textSummary.text,
      ...(mdSummary && { markdown: mdSummary.text }),
      ephemeral: true,
    };
  }

  let idemKey = effectiveMessage.idempotencyKey?.trim();
  if (!idemKey && policyOverlay?.requireIdempotencyKey) {
    const fingerprint = createHash('sha256')
      .update(`${effectiveMessage.turnId ?? ''}|${effectiveMessage.runId ?? ''}|${effectiveMessage.text ?? ''}`)
      .digest('hex')
      .slice(0, 16);
    idemKey = `policy:${policyOverlay.profileId}:${fingerprint}`;
    effectiveMessage = { ...effectiveMessage, idempotencyKey: idemKey };
  }

  return { effectiveMessage, idemKey };
}

export async function deliverChannelMessageWithReceipt(
  ctx: GatewayDeliveryContext,
  channelId: ChannelId,
  threadId: string,
  message: OutboundMessage
): Promise<DeliveryReceipt> {
  const { effectiveMessage, idemKey } = applyProfilePolicyOverlay(message);

  if (idemKey) {
    const claim = ctx.idempotency.claim('outbound', `${channelId}:${threadId}:${idemKey}`);
    if (!claim.claimed) {
      const dupReceipt: DeliveryReceipt = {
        outcome: 'suppressed',
        delivered: false,
        suppressed: true,
        suppressionReason: 'duplicate_idempotency_key',
        channel: channelId,
        threadId,
        kind: effectiveMessage.kind ?? (effectiveMessage.mediaError ? 'media_failure' : 'final'),
        ...(effectiveMessage.turnId && { turnId: effectiveMessage.turnId }),
        ...(effectiveMessage.runId && { runId: effectiveMessage.runId }),
        idempotencyKey: idemKey,
        chunksSent: 0,
        mediaFailed: false,
        deliveredAt: ctx.clock(),
      };
      ctx.recordReceipt(channelId, threadId, dupReceipt);
      return dupReceipt;
    }
  }

  try {
    const receipt = await deliverShapedReply(ctx.adapter, channelId, threadId, effectiveMessage, ctx.clock);
    ctx.recordReceipt(channelId, threadId, receipt);
    if (idemKey) {
      ctx.idempotency.complete('outbound', `${channelId}:${threadId}:${idemKey}`, receipt);
    }
    return receipt;
  } catch (err) {
    const failed = buildFailedDeliveryReceipt(channelId, threadId, effectiveMessage, err, ctx.clock);
    ctx.recordReceipt(channelId, threadId, failed);
    if (idemKey) {
      ctx.idempotency.release('outbound', `${channelId}:${threadId}:${idemKey}`);
    }
    throw err;
  }
}

export interface ReplySenderDeps {
  readonly abortCustody: ThreadAbortCustody;
  readonly replyQueue: ThreadReplyQueue;
  recordTurn(threadOrSessionId: string, role: 'user' | 'assistant', content: string): void;
  send(channelId: ChannelId, threadId: string, message: OutboundMessage): Promise<void>;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
}

export function createGatewayReplySender(
  deps: ReplySenderDeps,
  msg: InboundMessage,
  status: TurnStatus,
  signal?: AbortSignal,
  custody?: { threadKey: string; epoch: number; bypassQueue: boolean }
): (target: { channel: ChannelId; threadId: string; replyTo?: string }, text: string, markdown?: string) => Promise<void> {
  return async (target, text, markdown) => {
    if (signal?.aborted) return;
    if (custody && !custody.bypassQueue && deps.abortCustody.isSuperseded(custody.threadKey, { epoch: custody.epoch })) {
      return;
    }
    if (!isRenderablePayload(text, markdown)) {
      status.done();
      return;
    }
    const deliver = async () => {
      if (signal?.aborted) return;
      if (custody && !custody.bypassQueue && deps.abortCustody.isSuperseded(custody.threadKey, { epoch: custody.epoch })) {
        return;
      }
      status.done();
      const outText = applyReplyFooter(text);
      const outMd = markdown ? applyReplyFooter(markdown) : undefined;
      deps.recordTurn(target.threadId, 'assistant', outText);
      if (msg.userId && msg.userId !== target.threadId) {
        deps.recordTurn(msg.userId, 'assistant', outText);
      }
      try {
        await deps.send(target.channel, target.threadId, {
          text: outText,
          markdown: outMd,
          replyTo: target.replyTo,
          ...(msg.turnId && { turnId: msg.turnId }),
        });
      } catch (err: any) {
        deps.log('warn', `Could not send reply to ${target.channel}/${target.threadId}: ${err?.message ?? err}`);
      }
    };
    if (custody) {
      await deps.replyQueue.enqueue(custody.threadKey, deliver, { bypass: custody.bypassQueue });
    } else {
      await deliver();
    }
  };
}

export async function dispatchGatewayWebhook(
  adapter: ChannelAdapter | undefined,
  idempotency: ChannelIdempotencyLedger,
  clock: () => number,
  channelId: ChannelId,
  payload: unknown,
  headers: Record<string, string | string[] | undefined>,
  rawBody?: string | Buffer
): Promise<{ ok: boolean; status?: number; error?: string; challenge?: string; deduplicated?: boolean }> {
  if (!adapter) {
    return { ok: false, status: 404, error: `Channel adapter "${channelId}" not found or disabled` };
  }

  const auth = authenticateWebhookRequest(adapter, channelId, payload, headers, rawBody);
  if (!auth.ok) return auth;

  const deliveryId = extractWebhookDeliveryId(headers);
  const claimKey = deliveryId ? `${channelId}:${deliveryId}` : undefined;
  if (claimKey && !idempotency.claim('webhook', claimKey).claimed) {
    return { ok: true, status: 200, deduplicated: true };
  }

  try {
    const result = await dispatchWebhookToAdapter(adapter, channelId, payload, headers, deliveryId, clock);
    if (claimKey) idempotency.complete('webhook', claimKey, result);
    return result;
  } catch (err) {
    if (claimKey) idempotency.release('webhook', claimKey);
    throw err;
  }
}
