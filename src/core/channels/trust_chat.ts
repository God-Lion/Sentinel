/**
 * The chat side of earned trust: who may decide from a messaging account, the words that settle what waits, and the `/extend` and
 * `/trust` commands. The gateway calls these; the rules live in `core/trust`.
 */
import { getTrust } from '../trust/runtime.js';
import { getHome } from '../home/runtime.js';
import { handleHomeMessage } from '../home/commands.js';
import { describeTrust, handleTrustMessage } from '../trust/commands.js';
import { isOwner, routeOf } from '../trust/owner.js';
import type { BoardService } from '../board/service.js';
import { boardMoveReply } from './board_moves.js';
import type { InboundMessage } from './types.js';

const sender = (msg: InboundMessage) => ({ channel: msg.channel, userId: msg.userId });

/**
 * What the owner's words settle without a model: "approve" or "extend" while something waits, or an order to the house ("turn off the
 * kitchen light"). Undefined for any other message, which goes on as usual.
 */
export function trustReply(msg: InboundMessage, voice: boolean): string | undefined | Promise<string | undefined> {
  const text = msg.text ?? '';
  const settled = handleTrustMessage(getTrust(), { ...sender(msg), text, voice });
  if (settled !== undefined) return settled;
  // "Move the deploy task to the backlog": the owner arranging the board, which is never a request for new work
  const moved = boardMoveReply(msg);
  if (moved !== undefined) return moved;
  // Asking the house takes a round trip; a server with no house answers at once, as it always did
  const home = getHome();
  return home ? handleHomeMessage(home, { ...sender(msg), text }) : undefined;
}

/**
 * Whose account a task made from a chat message is filed on. The owner's work is the operator's, as it always was; a sender who is not
 * the owner is marked, and the trust gate never takes their work for the owner's.
 */
export function guestOf(msg: InboundMessage): { origin: 'human'; createdBy: string } | undefined {
  if (isOwner(sender(msg))) return undefined;
  return { origin: 'human', createdBy: `chat:guest:${msg.channel}:${msg.userName ?? msg.userId ?? 'unknown'}` };
}

/**
 * Why a `/approve` or `/reject` from this message must not be taken, or undefined when it may. The web app is the owner; a messaging
 * account is only once the owner has named it (`PIPELINE_OWNER_IDS`), because a bot answers whoever finds it.
 */
export function decisionRefusal(msg: InboundMessage): string | undefined {
  if (isOwner(sender(msg))) return undefined;
  return `This ${msg.channel} account is not set up as yours, so it cannot decide a gate. Add PIPELINE_OWNER_IDS=${msg.channel}:${msg.userId ?? '<your id>'} to the server's settings, or decide it in the app.`;
}

/** `/approve` or `/reject` with no id: settles the one thing that waits. Undefined when nothing does. */
export function quickDecision(msg: InboundMessage, approved: boolean, voice: boolean, id?: string): string | undefined {
  const trust = getTrust();
  if (!trust) return undefined;
  const result = trust.decideQuick(approved ? 'APPROVED' : 'REJECTED', routeOf({ ...sender(msg), voice }), id);
  return result.handled ? result.message : 'Nothing is waiting for a decision.';
}

/** `/extend [usd]` and `/trust`. */
export function trustCommand(msg: InboundMessage, command: string, args: Record<string, unknown>, voice: boolean): string {
  const trust = getTrust();
  if (!trust) return 'Earned trust needs the server-side board, which is off on this server.';
  const refusal = decisionRefusal(msg);
  if (refusal) return refusal;
  if (command === 'trust') return describeTrust(trust);
  const amount = Number(String(args.text ?? '').replace(/^\$/, ''));
  return trust.extendBudget(Number.isFinite(amount) && amount > 0 ? amount : undefined, routeOf({ ...sender(msg), voice })).message;
}

/**
 * What to answer `/approve <id> [reason]` or `/reject <id> [reason]`: the decision at a run's gate, made only by the owner. Without an id,
 * the one thing that waits is settled.
 */
export function decisionReply(board: Pick<BoardService, 'decide'> | undefined, msg: InboundMessage, command: string, args: Record<string, unknown>, voice: boolean): string {
  const refusal = decisionRefusal(msg);
  if (refusal) return refusal;
  const id = String(args.initiativeId ?? '').trim();
  const approved = command === 'approve';
  if (!id) return quickDecision(msg, approved, voice) ?? `Usage: /${command} <initiative-id> [reason]`;
  // Not a board task: a delegation parked at a profile's gate, or something Seraph asked to do to the house
  if (getTrust()?.pending().gates.some((g) => g.id === id && g.kind !== 'task')) return quickDecision(msg, approved, voice, id) ?? 'That is no longer waiting.';
  const justification = typeof args.justification === 'string' ? args.justification : `${command}d via chat channel`;
  if (!board) return 'No active board available to record decision.';
  try {
    board.decide(id, { decision: approved ? 'APPROVED' : 'REJECTED', justification });
    return `${approved ? '✅' : '❌'} Decision recorded for ${id}: ${approved ? 'Approved' : 'Rejected'}.`;
  } catch (err: any) {
    return `Decision failed: ${err?.message ?? err}`;
  }
}
