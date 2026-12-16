/**
 * Interactive approval card formatting for alerts and `/revise` chat command handling.
 * Extracted from `gateway.ts` to keep the gateway router concise and within complexity limits.
 */
import type { AlertRecord } from '../board/alerts.js';
import type { BoardService } from '../board/service.js';
import { approvalMessage } from './approval_card.js';
import { decisionRefusal } from './trust_chat.js';
import type { InboundMessage, OutboundMessage } from './types.js';

/** Extracts the task or initiative id from an approval alert key (`approval:<id>` or `trust:<id>`). */
export function extractApprovalTaskId(alertKey: string): string | undefined {
  const match = alertKey.match(/^(?:approval|trust):(.+)$/);
  return match?.[1]?.trim() || undefined;
}

/**
 * Formats a raised alert for outbound chat delivery.
 * Approval-waiting alerts are upgraded into interactive `ApprovalMessage` cards (with Approve, Reject, and Request Revision actions).
 */
export function formatAlertOutbound(record: AlertRecord, board?: Pick<BoardService, 'get'>): OutboundMessage {
  const icon = record.severity === 'critical' ? '🚨' : record.severity === 'warning' ? '⚠️' : 'ℹ️';
  const fallbackText = `[ALERT] ${record.title}${record.detail ? `: ${record.detail}` : ''}`;
  const fallbackMarkdown = `${icon} *Pipeline Alert [${record.severity.toUpperCase()}]*\n*${record.title}*\n${record.detail || ''}`;

  if (record.kind !== 'approval_waiting') {
    return { text: fallbackText, markdown: fallbackMarkdown };
  }

  const id = extractApprovalTaskId(record.key);
  if (!id) {
    return { text: fallbackText, markdown: fallbackMarkdown };
  }

  let task: ReturnType<BoardService['get']> | undefined;
  try {
    task = board?.get(id);
  } catch {
    task = undefined;
  }

  const msg = approvalMessage({
    initiativeId: id,
    title: task?.title ?? record.title,
    summary: task?.note || record.detail || 'Paused at the human approval checkpoint.',
    impact: task?.highImpact ? 'high' : 'medium',
    approverRole: task?.approverRole,
    mutatedFiles: task?.result?.mutatedFiles,
    allowRevision: true,
  });
  return {
    ...msg,
    text: `[ALERT] ${record.title}${record.detail ? `: ${record.detail}` : ''}\n${msg.text}`,
  };
}

/** Handles `/revise <id> <instructions>` from an authenticated owner messaging channel. */
export function revisionReply(
  board: Pick<BoardService, 'decide'> | undefined,
  msg: InboundMessage,
  args: Record<string, unknown>
): string {
  const refusal = decisionRefusal(msg);
  if (refusal) return refusal;
  const id = String(args.initiativeId ?? '').trim();
  const guidance = String(args.justification ?? args.guidance ?? '').trim();
  if (!id) return 'Usage: /revise <initiative-id> <revision instructions>';
  if (!guidance) {
    return `Please reply with your revision instructions: /revise ${id} <what should change>`;
  }
  if (!board) return 'No active board available to record revision request.';
  try {
    board.decide(id, {
      decision: 'REVISION_REQUESTED',
      guidance,
      justification: guidance,
      decidedBy: msg.userName ?? msg.userId ?? msg.channel,
    } as any);
    return `🔄 Revision requested for ${id}: "${guidance}"`;
  } catch (err: any) {
    return `Revision request failed: ${err?.message ?? err}`;
  }
}
