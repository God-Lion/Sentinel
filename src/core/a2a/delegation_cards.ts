/**
 * Work the personal assistant handed to a specialist profile, as cards for the board.
 *
 * The A2A ledger (`task_ledger.ts`) is where a delegation lives: the board never runs it, claims it or counts it as the one running
 * task. So its cards are built from the ledger each time the personal assistant's board is read, and nothing is written to the board:
 * there is one record of the work, it cannot be run twice, and a restart cannot leave a stale "running" card behind.
 */
import type { BoardTask, TaskStatus } from '../board/types.js';
import type { TaskLedger, TaskRecord, TaskState } from './task_ledger.js';

export interface DelegationCardOptions {
  /** How far back finished delegations are shown. Default 7 days. */
  windowMs?: number;
  /** The most cards. Default 100 (newest first). */
  limit?: number;
  now?: () => number;
}

const DAY_MS = 86_400_000;
export const DELEGATION_CARD_PREFIX = 'DELEG:';

const clip = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** What a delegation's state is on the board's columns. A cancelled one is not shown: the owner stopped it themselves. */
const COLUMN: Record<Exclude<TaskState, 'cancelled'>, TaskStatus> = {
  queued: 'running',
  running: 'running',
  waiting: 'awaiting_approval',
  succeeded: 'done',
  failed: 'failed',
  interrupted: 'failed',
};

/** The sentence a card carries: how the profile answered, or what it is waiting for. */
function noteOf(record: TaskRecord): string | undefined {
  const reply = record.reply;
  if (!reply) return record.state === 'interrupted' ? 'The assistant was restarted while this ran and it could not safely be run again.' : undefined;
  if (reply.kind === 'result') return reply.payload.summary ? clip(reply.payload.summary, 400) : 'Done.';
  if (reply.kind === 'clarification') return reply.payload.awaiting ? `Waiting for an approval in ${reply.payload.awaiting.profile}.` : clip(reply.payload.questions.join(' '), 400);
  if (reply.kind === 'error') return clip(reply.payload.message, 400);
  return undefined;
}

export function delegationCards(ledger: Pick<TaskLedger, 'recent'>, options: DelegationCardOptions = {}): BoardTask[] {
  const now = (options.now ?? Date.now)();
  const since = now - (options.windowMs ?? 7 * DAY_MS);
  const cards: BoardTask[] = [];
  for (const record of ledger.recent(options.limit ?? 100)) {
    if (record.state === 'cancelled' || record.updated_at < since) continue;
    const { task } = record;
    const instruction = task.payload.instruction;
    const finished = record.state === 'succeeded' || record.state === 'failed' || record.state === 'interrupted';
    const note = noteOf(record);
    cards.push({
      id: `${DELEGATION_CARD_PREFIX}${record.task_id}`,
      app: record.recipient,
      title: clip(instruction, 120),
      description: instruction,
      status: COLUMN[record.state],
      assignee: task.payload.target.mode === 'agent' && task.payload.target.agent ? { kind: 'agent', agentId: task.payload.target.agent } : { kind: 'team' },
      priority: 1,
      highImpact: false,
      targetDirectory: '',
      budgetUsd: 0,
      origin: 'delegation',
      createdBy: 'agent:seraph',
      parentTaskId: null,
      rootTaskId: `${DELEGATION_CARD_PREFIX}${record.task_id}`,
      depth: 0,
      sourceArtifactIds: [],
      createdAt: new Date(record.created_at).toISOString(),
      updatedAt: new Date(record.updated_at).toISOString(),
      startedAt: new Date(record.created_at).toISOString(),
      ...(finished && { finishedAt: new Date(record.updated_at).toISOString() }),
      ...(note && { note }),
      artifactIds: [],
      totalTokens: 0,
      costUsd: 0,
      external: { kind: 'delegation', taskId: record.task_id, state: record.state, profile: record.recipient },
    } as BoardTask);
  }
  return cards;
}
