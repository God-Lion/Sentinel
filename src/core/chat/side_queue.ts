/**
 * "Side-Queue + Keep Talking" helper for Seraph (`profiles/assistant`).
 *
 * Implements:
 * 1. Lightweight intake-vs-queue policy:
 *    - Clear, low-risk tasks -> queue immediately with an in-band conversational ack and optional 1-line constraint check.
 *    - Ambiguous or sensitive (`godlion` / `serafort`) tasks -> hold draft and ask the gating question first.
 * 2. Board-to-HandoffBus completion bridge (`emitBoardTaskHandoffUpdate`) with optional
 *    webhook fallback (`PIPELINE_ALERT_WEBHOOK`) when no authorized WebSocket is currently connected.
 */
import type { BoardTask, JobOriginBinding } from '../board/types.js';
import { resolveProfileSensitivity } from '../channels/ingress_admission.js';
import type { AsyncHandoffBus, ReplyPolicy } from './handoff_bus.js';

export interface SideQueueIntakeInput {
  title: string;
  profile?: string;
  highImpact?: boolean;
  ambiguous?: boolean;
  clarifyingQuestion?: string;
}

export interface SideQueueIntakeDecision {
  mode: 'queue_immediately' | 'hold_draft';
  replyPolicy: ReplyPolicy;
  ackMessage: string;
  clarifyingQuestion?: string;
}

/**
 * Evaluates whether a user request should be queued immediately while keeping the conversation
 * flowing, or held as a draft pending a gating clarification question.
 */
export function evaluateSideQueueIntake(input: SideQueueIntakeInput): SideQueueIntakeDecision {
  const title = input.title.trim() || 'your request';
  const sensitivity = resolveProfileSensitivity(input.profile);
  const needsGate = Boolean(input.highImpact || input.ambiguous || sensitivity === 'sensitive');

  if (needsGate) {
    const question =
      input.clarifyingQuestion?.trim() ||
      (sensitivity === 'sensitive'
        ? `This targets sensitive profile "${input.profile}". Confirm scope or target files before I start it?`
        : `Before I run "${title}", what target files or done criteria should I use?`);
    return {
      mode: 'hold_draft',
      replyPolicy: 'ask_before_queue',
      ackMessage: `Got it — I've held "${title}" as a draft so we don't jump the gun. ${question}`,
      clarifyingQuestion: question,
    };
  }

  const followUp = input.clarifyingQuestion?.trim();
  const ackMessage = followUp
    ? `Got it — I queued "${title}" on your to-do and we can keep talking. ${followUp}`
    : `Got it — I queued "${title}" on your to-do. Want to add any constraints or keep going?`;

  return {
    mode: 'queue_immediately',
    replyPolicy: 'immediate_ack_and_push',
    ackMessage,
    ...(followUp && { clarifyingQuestion: followUp }),
  };
}

export type BoardHandoffTerminalEvent = 'task.completed' | 'task.needs_approval' | 'task.failed';

export interface BoardHandoffPushResult {
  deliveredToBus: boolean;
  fallbackWebhookSent: boolean;
  jobId?: string;
}

/**
 * Reports a `BoardTask` completion / approval gate / failure back through `AsyncHandoffBus`
 * using the task's `jobOrigin`, falling back to `fallbackWebhookUrl` / `PIPELINE_ALERT_WEBHOOK`
 * if no authorized WebSocket subscriber is currently connected.
 */
export async function emitBoardTaskHandoffUpdate(
  bus: AsyncHandoffBus,
  task: Pick<BoardTask, 'id' | 'title' | 'status' | 'note' | 'jobOrigin'>,
  event: BoardHandoffTerminalEvent,
  options: {
    summary?: string;
    attempt?: number;
    fetch?: typeof fetch;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<BoardHandoffPushResult> {
  const origin: JobOriginBinding | undefined = task.jobOrigin;
  if (!origin?.conversationId) {
    return { deliveredToBus: false, fallbackWebhookSent: false };
  }

  const attempt = options.attempt ?? 1;
  const message =
    options.summary?.trim() ||
    task.note?.trim() ||
    (event === 'task.needs_approval'
      ? `"${task.title}" (\`${task.id}\`) is waiting for your approval.`
      : event === 'task.failed'
        ? `"${task.title}" (\`${task.id}\`) failed.`
        : `Finished "${task.title}" (\`${task.id}\`).`);

  let jobId = origin.handoffJobId;
  if (!jobId) {
    const receipt = bus.enqueueJob({
      title: task.title,
      conversationId: origin.conversationId,
      ...(origin.connectionId && { connectionId: origin.connectionId }),
      ...(origin.userId && { userId: origin.userId }),
      ...(origin.principalSubject && { principalSubject: origin.principalSubject }),
      ...(origin.tenantId && { tenantId: origin.tenantId }),
      ...(origin.turnId && { turnId: origin.turnId }),
      idempotencyKey: `board:${task.id}`,
    });
    jobId = receipt.jobId;
  }

  const deliveredToBus =
    event === 'task.needs_approval'
      ? bus.notifyApprovalNeeded(jobId, message, attempt)
      : event === 'task.failed'
        ? bus.notifyFailed(jobId, message, attempt)
        : bus.notifyCompleted(jobId, message, attempt);

  let fallbackWebhookSent = false;
  const env = options.env ?? process.env;
  const webhookUrl = origin.fallbackWebhookUrl?.trim() || env.PIPELINE_ALERT_WEBHOOK?.trim();
  const hasAuthorizedWs = bus.subscriberCount(origin.conversationId) > 0;
  if (deliveredToBus && !hasAuthorizedWs && webhookUrl) {
    const sendHttp = options.fetch ?? fetch;
    try {
      const res = await sendHttp(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event,
          taskId: task.id,
          jobId,
          conversationId: origin.conversationId,
          title: task.title,
          message,
          attempt,
        }),
      });
      fallbackWebhookSent = res.ok;
    } catch {
      fallbackWebhookSent = false;
    }
  }

  return { deliveredToBus, fallbackWebhookSent, jobId };
}
