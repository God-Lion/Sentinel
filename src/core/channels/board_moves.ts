/**
 * "Move the deploy task to the backlog", "could you move a task from backlog to to do": the owner moving a card between the board's
 * Backlog and To Do columns, understood by rules before any model is asked.
 *
 * It exists because anything that was not a question used to be taken for a request for work, so a spoken "move a task from backlog to
 * to do" became a new task with that sentence as its title. Only Backlog <-> To Do is handled (both are reversible, and neither starts
 * work by itself); a request to move a card anywhere else is answered, not guessed at. A request that does not say which card, or
 * that fits several, is asked about instead of acted on.
 */
import { getBoardService } from '../board/service.js';
import type { BoardTask } from '../board/types.js';
import { cleanDisfluencies } from '../voice/speech.js';
import { decisionRefusal } from './trust_chat.js';
import type { InboundMessage } from './types.js';

export type MoveColumn = 'backlog' | 'todo';

export interface MoveRequest {
  /** The task the person named (an id or some words of its title); undefined when they said only "a task". */
  ref?: string;
  /** The column the card is in now, when they said. */
  from?: MoveColumn;
  to: MoveColumn | 'other';
  /** Where "other" was (done, running...), for the answer. */
  toWord?: string;
}

const COLUMN_WORD = '(backlog|to\\s*-?\\s*do)';
const OTHER_WORD = '(done|finished|complete|completed|running|in\\s+progress|failed|archive|archived|approval)';
const VERB = /\b(?:move|moving|put|send|shift|push|bring|promote|demote)\b\s*/i;
const BOARD_NOUN = /\b(?:tasks?|cards?|items?|tickets?|board|backlog|column|list|lane)\b/i;
const GENERIC_REF = /^(?:a|an|the|that|this|one|it|some|my|our|any|task|tasks|item|items|card|cards|ticket|tickets|of|them|those|these|thing)(?:\s+(?:a|an|the|that|this|one|it|some|my|our|any|task|tasks|item|items|card|cards|ticket|tickets|of|them|those|these|thing))*$/i;
const LEADING = /^(?:(?:so|ok|okay|well|please|no|now|and|then|hey|listen|actually)\W+)+/i;
const POLITE = /^(?:(?:could|can|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|i\s+said\s+|let'?s\s+|please\s+)/i;

const normalizeColumn = (word: string): MoveColumn => (/back/i.test(word) ? 'backlog' : 'todo');

/** What the person asked, or undefined when the message is not about moving a card. Pure: nothing is looked up here. */
export function parseMoveRequest(raw: string): MoveRequest | undefined {
  let text = cleanDisfluencies(raw).replace(/[“”"]/g, '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  text = text.replace(LEADING, '').replace(POLITE, '').replace(LEADING, '');
  const verb = VERB.exec(text);
  if (!verb) return undefined;
  const afterVerb = text.slice(verb.index + verb[0].length);

  let destination = new RegExp(`\\b(?:back\\s+)?(?:to|into|onto|in)\\s+(?:the\\s+)?${COLUMN_WORD}(?:\\s+(?:list|column|lane|pile))?$`, 'i').exec(afterVerb);
  // "from backlog to do": with a source named, a lone "to do" is the column
  if (!destination && /\bfrom\s+(?:the\s+)?(?:backlog|to\s*-?\s*do)\b/i.test(afterVerb)) destination = /\b(to\s*-?\s*do)(?:\s+(?:list|column|lane|pile))?$/i.exec(afterVerb);
  const other = destination ? undefined : new RegExp(`\\b(?:to|into|onto)\\s+(?:the\\s+)?${OTHER_WORD}(?:\\s+(?:list|column|lane))?$`, 'i').exec(afterVerb);
  const found = destination ?? other;
  if (!found) return undefined;

  let middle = afterVerb.slice(0, found.index).trim();
  let from: MoveColumn | undefined;
  const source = new RegExp(`\\bfrom\\s+(?:the\\s+)?${COLUMN_WORD}(?:\\s+(?:list|column|lane|pile))?\\b`, 'i').exec(middle);
  if (source) {
    from = normalizeColumn(source[1]);
    middle = `${middle.slice(0, source.index)} ${middle.slice(source.index + source[0].length)}`.replace(/\s+/g, ' ').trim();
  }
  // Only a message that is plainly about the board counts: "something to do" is not a column
  const aboutBoard = BOARD_NOUN.test(text) || Boolean(from) || /^backlog$/i.test(found[1] ?? '');
  const ref = middle.replace(/\s+(?:back|over)$/i, '').trim();
  if (!ref && !from) return undefined;
  if (!aboutBoard && GENERIC_REF.test(ref)) return undefined;
  const request: MoveRequest = other
    ? { to: 'other', toWord: found[1].toLowerCase(), ...(from && { from }) }
    : { to: normalizeColumn(found[1]), ...(from && { from }) };
  if (ref && !GENERIC_REF.test(ref)) request.ref = ref.replace(/^(?:the|a|an|that|this|my|our)\s+/i, '').replace(/\s+(?:task|card|item|ticket)$/i, '').trim();
  if (!aboutBoard && !request.ref) return undefined;
  return request;
}

const STATUS_LABEL: Record<string, string> = { backlog: 'the Backlog', todo: 'To Do', running: 'progress (it is running)', awaiting_approval: 'the approval gate', done: 'Done', failed: 'Failed', archived: 'the archive' };
const COLUMN_LABEL: Record<MoveColumn, string> = { backlog: 'the Backlog', todo: 'To Do' };
const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'for', 'and', 'in', 'on', 'task', 'card', 'item', 'ticket', 'that', 'this', 'my', 'our']);
const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w));

/** The cards a request may mean: the ones the words fit (an exact id, or every word in the title), among those that can be moved. */
function matching(request: MoveRequest, pool: BoardTask[]): BoardTask[] {
  if (!request.ref) return pool;
  const id = /\bTASK-[A-Z0-9]{4,}\b/i.exec(request.ref)?.[0].toUpperCase();
  if (id) return pool.filter((t) => t.id.toUpperCase() === id);
  const wanted = words(request.ref);
  if (wanted.length === 0) return pool;
  const exact = pool.filter((t) => words(t.title).join(' ') === wanted.join(' '));
  if (exact.length > 0) return exact;
  return pool.filter((t) => {
    const title = new Set(words(t.title));
    return wanted.every((w) => title.has(w) || [...title].some((x) => x.startsWith(w) && w.length >= 4));
  });
}

const titleOf = (t: BoardTask): string => `"${t.title.length > 60 ? `${t.title.slice(0, 57)}...` : t.title}"`;
const sayList = (tasks: BoardTask[]): string => tasks.slice(0, 3).map(titleOf).join(', ') + (tasks.length > 3 ? `, and ${tasks.length - 3} more` : '');

/**
 * What to say for a message, or undefined when it is not about moving a card (it goes on to the usual routes). A card is moved only when
 * exactly one fits; the owner alone may move cards.
 */
export function boardMoveReply(msg: InboundMessage): string | undefined {
  const text = msg.text ?? '';
  if (!text || text.trimStart().startsWith('/')) return undefined;
  const request = parseMoveRequest(text);
  if (!request) return undefined;

  const refusal = decisionRefusal(msg);
  if (refusal) return refusal;
  if (request.to === 'other') {
    return `I can move cards between the Backlog and To Do. A card gets to ${request.toWord} when its run finishes or you decide it, not by moving it.`;
  }
  const board = getBoardService();
  if (!board) return 'The task board is not on, so there is nothing to move.';

  const target = request.to;
  const sources: Array<BoardTask['status']> = request.from ? [request.from] : target === 'todo' ? ['backlog', 'failed'] : ['todo'];
  const pool = board.tasks().filter((t) => sources.includes(t.status) && t.status !== target);
  const fits = matching(request, pool);

  if (fits.length === 0) {
    if (request.ref) {
      // Say so only when the words mean a card: otherwise this was not about the board at all
      const anywhere = matching(request, board.tasks());
      if (anywhere.length === 0 && !BOARD_NOUN.test(text)) return undefined;
      if (anywhere.length > 0) return `${titleOf(anywhere[0])} is ${anywhere[0].status === target ? 'already' : 'currently'} in ${STATUS_LABEL[anywhere[0].status] ?? anywhere[0].status}, so I did not move it.`;
      return `I could not find a card called "${request.ref}".`;
    }
    return request.from ? `There is nothing in ${COLUMN_LABEL[request.from]} to move.` : `There is nothing to move to ${COLUMN_LABEL[target]}.`;
  }
  if (fits.length > 1) {
    return `${fits.length} cards fit: ${sayList(fits)}. Which one should I move to ${COLUMN_LABEL[target]}? Say its name.`;
  }
  const task = fits[0];
  try {
    board.update(task.id, { status: target });
  } catch (err) {
    return `I could not move ${titleOf(task)}: ${(err as Error)?.message ?? err}`;
  }
  return `Moved ${titleOf(task)} to ${COLUMN_LABEL[target]}.`;
}
