/**
 * Conversation Context & History Manager Contracts (`src/core/context/`).
 *
 * Imports ONLY `zod`.
 */
import { z } from 'zod';

export const SentinelExchangeRoleSchema = z.enum(['user', 'assistant', 'system_event']);
export type SentinelExchangeRole = z.infer<typeof SentinelExchangeRoleSchema>;

export interface ConversationTurnRecord {
  readonly turnId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly role: SentinelExchangeRole;
  readonly summary: string;
  readonly rawRefId?: string;
  readonly topics: readonly string[];
  readonly fingerprint: string;
  readonly untrusted: boolean;
  readonly createdAtMs: number;
}

export interface ActiveThreadState {
  readonly sessionId: string;
  readonly activeTopics: readonly string[];
  readonly decisions: readonly string[];
  readonly openQuestions: readonly string[];
  readonly pendingApprovals: readonly string[];
  readonly rollingSummary: string;
  readonly turnCount: number;
  readonly lastSeq: number;
  readonly lastReportedStatusHash?: string;
  readonly updatedAtMs: number;
}

export interface StatusTranslationRule {
  readonly internalCode: string;
  readonly naturalSummary: string;
  readonly includeActionHint?: boolean;
  readonly actionHint?: string;
}

export interface NarratedStatus {
  readonly internalCode: string;
  readonly seq: number;
  readonly summary: string;
  readonly fingerprint: string;
  readonly actionHint?: string;
  readonly taskId?: string;
  readonly approvalHandle?: string;
}

export type DedupVerdict =
  | {
      action: 'emit';
      text: string;
      seq: number;
      fingerprint: string;
    }
  | {
      action: 'condense';
      text: string;
      seq: number;
      fingerprint: string;
      reason: 'duplicate_fingerprint' | 'stale_seq';
    }
  | {
      action: 'suppress';
      seq: number;
      fingerprint: string;
      reason: 'duplicate_fingerprint' | 'stale_seq';
    };
