/**
 * Buttons for the notices that ask for a decision: a run waiting at the gate gets Approve and Reject, a budget that ran out gets one tap
 * to add the amount asked for. A tap comes back as the chat command it stands for (`/approve <id>`, `/extend <usd>`), which only the
 * owner's account may use (see `trust/owner.ts`), so a button in a group chat does nothing for a stranger.
 */
import type { InteractiveApprovalCard } from '../channels/types.js';
import type { NoticeItem } from './notifier.js';

export interface NoticeCard {
  text: string;
  card: InteractiveApprovalCard;
}

const MAX_CARDS = 3;
const WAITING = /waiting for your approval/;
const ADD_AMOUNT = /add \$(\d+(?:\.\d+)?)/;

export function cardsFor(items: readonly NoticeItem[]): NoticeCard[] {
  const cards: NoticeCard[] = [];
  for (const item of items) {
    if (item.kind === 'task.settled' && WAITING.test(item.line)) {
      const id = item.ref.replace(/^task:/, '');
      cards.push({
        text: item.line,
        card: {
          initiativeId: id,
          title: item.line,
          summary: '',
          actions: [
            { id: 'approve', label: 'Approve', style: 'primary', initiativeId: id },
            { id: 'reject', label: 'Reject', style: 'danger', initiativeId: id },
          ],
        },
      });
    } else if (item.kind === 'trust.ask' && item.ref.startsWith('trust:act-')) {
      // Something Seraph asked to do to the house: the same two buttons, on the request's own id
      const id = item.ref.replace(/^trust:/, '');
      cards.push({
        text: item.line,
        card: {
          initiativeId: id,
          title: item.line,
          summary: '',
          actions: [
            { id: 'approve', label: 'Do it', style: 'primary', initiativeId: id },
            { id: 'reject', label: 'Drop it', style: 'danger', initiativeId: id },
          ],
        },
      });
    } else if (item.kind === 'trust.ask' && item.ref.startsWith('trust:budget')) {
      const amount = ADD_AMOUNT.exec(item.line)?.[1];
      if (!amount) continue;
      cards.push({
        text: item.line,
        card: { initiativeId: 'budget', title: item.line, summary: '', actions: [{ id: 'extend', label: `Add $${amount} for today`, style: 'primary', initiativeId: 'budget', value: amount }] },
      });
    }
  }
  return cards.slice(0, MAX_CARDS);
}
