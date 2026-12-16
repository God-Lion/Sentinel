/**
 * Work the assistant delegated to a profile that is parked at that profile's own approval gate.
 *
 * A delegation to a sensitive profile (money, access, code) stops at the profile's gate, and the person who can lift it does so in the
 * profile (`POST /api/initiatives/:id/decision`). Standing permissions cover these the same way they cover board tasks: this file is
 * what the trust service sees of them, and how it lifts one. The ledger keeps the delegation; this closes it when the resumed run ends,
 * which a decision made by hand never did, so a delegation does not stay "waiting" after the work is done.
 */
import { stringsIn, screenAll } from '../a2a/guard.js';
import { getA2ARuntime } from '../a2a/state.js';
import { replyFailure, replySuccess } from '../a2a/types.js';
import { runCostUsd } from '../board/views.js';
import { CostCapExceededError, runUsageDetailOf, type ApprovalDecisionInput } from '../server/initiative_service.js';
import type { RunReport, RunUsage } from '../server/app.js';
import type { ServerEvent } from '../server/context.js';

export interface WaitingDelegation {
  taskId: string;
  profile: string;
  initiativeId: string;
  instruction: string;
  classification: 'public' | 'internal' | 'confidential';
  /** The delegation itself demanded the owner's approval, whatever the profile's own gate says. */
  requireApproval: boolean;
  /** The request was made by the assistant's owner, not on someone else's behalf. */
  byOwner: boolean;
  /** The instruction or what came with it reads like an instruction injected from outside. */
  tainted: boolean;
  createdAt: number;
}

export interface DelegationEnding {
  ok: boolean;
  status: string;
  summary: string;
  costUsd: number;
  /** Nothing about it needs a second look: it succeeded and no change was sent back for review. */
  clean: boolean;
}

/** What the trust service needs of the assistant's delegations. */
export interface TrustDelegationPort {
  waiting(): WaitingDelegation[];
  /**
   * Decides the profile's parked run, waits for it to end, and writes the end into the ledger. Rejects when the decision was refused
   * (nothing waiting under that id), without touching the ledger; a run that ends badly resolves with `ok: false`.
   */
  decide(delegation: WaitingDelegation, input: ApprovalDecisionInput): Promise<DelegationEnding>;
}

/** The part of the profile directory this needs: the profile that holds a parked run, and its service. */
export interface DecidingDirectory {
  holding(initiativeId: string): { service: { decide(id: string, input: ApprovalDecisionInput, emit: (e: ServerEvent) => void): Promise<RunReport> } } | undefined;
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const costOf = (usage: RunUsage | undefined, flat: number): number => runCostUsd(usage, flat);

export function ledgerDelegations(directory: DecidingDirectory, flatUsdPerMTok: () => number): TrustDelegationPort {
  return {
    waiting() {
      const runtime = getA2ARuntime();
      if (!runtime) return [];
      const out: WaitingDelegation[] = [];
      for (const record of runtime.ledger.waiting()) {
        const awaiting = record.reply?.kind === 'clarification' ? record.reply.payload.awaiting : undefined;
        if (!awaiting || record.task.kind !== 'task') continue;
        const constraints = record.task.context.constraints;
        const instruction = record.task.payload.instruction;
        out.push({
          taskId: record.task_id,
          profile: awaiting.profile,
          initiativeId: awaiting.initiative_id,
          instruction,
          classification: constraints.classification,
          requireApproval: constraints.require_approval,
          byOwner: record.task.context.principal.roles.includes('owner'),
          tainted: screenAll([instruction, ...stringsIn(record.task.payload.input)]).verdict !== 'clean',
          createdAt: record.created_at,
        });
      }
      return out;
    },

    async decide(delegation, input) {
      const holder = directory.holding(delegation.initiativeId);
      if (!holder) throw Object.assign(new Error(`Initiative '${delegation.initiativeId}' is not awaiting a decision`), { status: 409 });
      const flat = flatUsdPerMTok();
      const ledger = getA2ARuntime()?.ledger;
      const record = ledger?.get(delegation.taskId);
      const close = (ok: boolean, summary: string, status: string) => {
        if (!ledger || !record) return;
        try {
          ledger.complete(
            delegation.taskId,
            ok ? replySuccess(record.task, { summary, status, initiative_id: delegation.initiativeId }, oneLine(summary, 300)) : replyFailure(record.task, 'internal', oneLine(summary, 300), false)
          );
        } catch {
          // The ledger is a record of the work, not a condition of it
        }
      };
      try {
        const report = await holder.service.decide(delegation.initiativeId, input, () => undefined);
        if (input.decision === 'REJECTED') {
          close(false, `The owner rejected it at the gate of ${delegation.profile}.`, report.status);
          return { ok: false, status: report.status, summary: 'rejected', costUsd: 0, clean: true };
        }
        const ok = /^(EXECUTED_SUCCESSFULLY|COMPLETED|SUCCEEDED)$/i.test(report.status);
        const summary = report.summary ?? report.status;
        close(ok, summary, report.status);
        const reviewed = report.pullRequest?.tier === 'review';
        return { ok, status: report.status, summary, costUsd: costOf(report.usage, flat), clean: ok && !reviewed };
      } catch (err) {
        // A refusal at the door (nothing waiting under that id) is the caller's to handle; a run that broke or was stopped ended
        if ((err as { status?: number })?.status !== undefined && (err as { status: number }).status < 500) throw err;
        const message = err instanceof Error ? err.message : String(err);
        close(false, message, 'FAILED_EXECUTION');
        const costUsd = err instanceof CostCapExceededError ? err.usedUsd : costOf(runUsageDetailOf(err), flat);
        return { ok: false, status: 'FAILED_EXECUTION', summary: message, costUsd, clean: false };
      }
    },
  };
}
