/**
 * Translates internal runtime, Autopilot, QualityGate, and HTTP 202 HITL states
 * into concise, natural summaries stripped of stack traces and CWE-532 secrets.
 */
import { createHash } from 'node:crypto';
import type { SentinelEventRecord } from '../events/types.js';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import type { NarratedStatus, StatusTranslationRule } from './types.js';

export const DEFAULT_STATUS_RULES: readonly StatusTranslationRule[] = [
  {
    internalCode: 'WAITING_IO',
    naturalSummary: 'Waiting for an external response without blocking other tasks.',
  },
  {
    internalCode: 'waiting_io',
    naturalSummary: 'Waiting for an external response without blocking other tasks.',
  },
  {
    internalCode: 'SUSPENDED_AWAITING_CO_CEO_DECISION',
    naturalSummary: 'Paused pending Co-CEO validation.',
    includeActionHint: true,
    actionHint: 'Approve or deny to continue.',
  },
  {
    internalCode: 'SUSPENDED_AWAITING_APPROVAL',
    naturalSummary: 'Paused pending human approval.',
    includeActionHint: true,
    actionHint: 'Review the staged changes and decide.',
  },
  {
    internalCode: 'awaiting_approval',
    naturalSummary: 'Paused pending human approval.',
    includeActionHint: true,
    actionHint: 'Review the staged changes and decide.',
  },
  {
    internalCode: 'HTTP_202_APPROVAL',
    naturalSummary: 'Action staged and waiting for approval.',
    includeActionHint: true,
    actionHint: 'Confirm approval before replay.',
  },
  {
    internalCode: 'REMEDIATION_IN_PROGRESS',
    naturalSummary: 'Automatic remediation is in progress after verification failed.',
  },
  {
    internalCode: 'ROLLED_BACK',
    naturalSummary: 'Changes were rolled back automatically to restore the previous clean state.',
  },
  {
    internalCode: 'WORKSPACE_ROLLBACK_COMPLETED',
    naturalSummary: 'Workspace rollback completed; the initial state has been restored.',
  },
  {
    internalCode: 'FAILED',
    naturalSummary: 'Execution failed after automatic attempts.',
  },
  {
    internalCode: 'FAILED_EXECUTION',
    naturalSummary: 'Execution failed and no unverified changes were kept.',
  },
  {
    internalCode: 'failed',
    naturalSummary: 'Task failed.',
  },
  {
    internalCode: 'BLOCKED',
    naturalSummary: 'Execution is blocked because a required dependency or credential is unavailable.',
  },
  {
    internalCode: 'blocked_by_env',
    naturalSummary: 'Waiting for a local environment dependency to become available.',
  },
  {
    internalCode: 'RUNNING',
    naturalSummary: 'Work is currently in progress.',
  },
  {
    internalCode: 'running',
    naturalSummary: 'Task is currently running.',
  },
  {
    internalCode: 'COMPLETED',
    naturalSummary: 'Completed successfully.',
  },
  {
    internalCode: 'EXECUTED_SUCCESSFULLY',
    naturalSummary: 'Executed and verified successfully.',
  },
  {
    internalCode: 'done',
    naturalSummary: 'Task completed.',
  },
  {
    internalCode: 'AGENT_TOKEN_CONTAINED',
    naturalSummary: 'Gated agent token has been contained for safety; mutations are paused.',
    includeActionHint: true,
    actionHint: 'Rotate the token or clear containment after review.',
  },
  {
    internalCode: 'DEFERRED_PRE_BUS',
    naturalSummary: 'Event was deferred by the pre-bus filter and held in the backlog.',
  },
];

const STACK_FRAME_RE = /\n\s*at\s+.*$/gm;

function cleanDetailText(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  const scrubbed = String(redactCwe532Secrets(detail));
  const noStack = scrubbed.replace(STACK_FRAME_RE, '').replace(/\s+/g, ' ').trim();
  return noStack ? noStack.slice(0, 180) : undefined;
}

/** Normalizes status content and computes a 64-char SHA-256 hex fingerprint for dedup. */
export function computeStatusFingerprint(input: {
  internalCode: string;
  summary: string;
  taskId?: string;
  approvalHandle?: string;
}): string {
  const norm = [
    input.internalCode.trim().toLowerCase(),
    input.summary.trim().toLowerCase().replace(/\s+/g, ' '),
    (input.taskId ?? '').trim().toLowerCase(),
    (input.approvalHandle ?? '').trim().toLowerCase(),
  ].join('|');
  return createHash('sha256').update(norm, 'utf8').digest('hex');
}

const EVENT_CODE_MAP: Record<string, string> = {
  'task.waiting_io': 'WAITING_IO',
  'task.io_resumed': 'RUNNING',
  'task.io_expired': 'FAILED',
  'approval.requested': 'HTTP_202_APPROVAL',
  'approval.contained': 'AGENT_TOKEN_CONTAINED',
  'workspace.rollback_completed': 'WORKSPACE_ROLLBACK_COMPLETED',
};

export class StatusNarrator {
  private readonly rules = new Map<string, StatusTranslationRule>();

  constructor(customRules: readonly StatusTranslationRule[] = []) {
    for (const rule of DEFAULT_STATUS_RULES) {
      this.rules.set(rule.internalCode, rule);
    }
    for (const rule of customRules) {
      this.rules.set(rule.internalCode, rule);
    }
  }

  narrate(params: {
    internalCode: string;
    seq: number;
    taskLabel?: string;
    taskId?: string;
    approvalHandle?: string;
    detail?: string;
  }): NarratedStatus {
    const rule = this.rules.get(params.internalCode);
    const base = rule?.naturalSummary ?? `Status updated: ${params.internalCode}.`;
    const prefix = params.taskLabel ? `${cleanDetailText(params.taskLabel)}: ` : '';
    const cleanedDetail = cleanDetailText(params.detail);
    const parts = [`${prefix}${base}`];
    if (cleanedDetail) parts.push(cleanedDetail);
    if (params.approvalHandle) parts.push(`(Approval: ${cleanDetailText(params.approvalHandle)})`);

    const summary = parts.join(' ').trim();
    const fingerprint = computeStatusFingerprint({
      internalCode: params.internalCode,
      summary,
      taskId: params.taskId,
      approvalHandle: params.approvalHandle,
    });

    return {
      internalCode: params.internalCode,
      seq: params.seq,
      summary,
      fingerprint,
      ...(rule?.includeActionHint && rule.actionHint ? { actionHint: rule.actionHint } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
      ...(params.approvalHandle ? { approvalHandle: params.approvalHandle } : {}),
    };
  }

  narrateEvent(record: SentinelEventRecord): NarratedStatus {
    const payload = JSON.parse(record.payloadJson) as Record<string, unknown>;
    const taskId = typeof payload.taskId === 'string'
      ? payload.taskId
      : record.aggregateType === 'task'
      ? record.aggregateId
      : undefined;
    const approvalHandle = typeof payload.approvalId === 'string'
      ? payload.approvalId
      : record.aggregateType === 'approval_gate'
      ? record.aggregateId
      : undefined;
    const taskLabel = typeof payload.title === 'string' ? payload.title : undefined;
    const detail = typeof payload.reason === 'string' ? payload.reason : undefined;

    let internalCode = EVENT_CODE_MAP[record.eventType];
    if (!internalCode && record.eventType === 'task.status_changed' && typeof payload.status === 'string') {
      internalCode = payload.status;
    } else if (!internalCode && record.eventType === 'approval.decided' && typeof payload.decision === 'string') {
      internalCode = payload.decision === 'approved' ? 'COMPLETED' : 'FAILED';
    }
    if (!internalCode) internalCode = record.eventType;

    return this.narrate({
      internalCode,
      seq: record.seq,
      taskLabel,
      taskId,
      approvalHandle,
      detail,
    });
  }
}
