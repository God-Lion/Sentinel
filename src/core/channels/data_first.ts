/**
 * Data-first chat: a question about the state of the system ("what failed today?", "which tasks are queued?") is answered from the live
 * stores in milliseconds, with no model. The data cannot hallucinate and a CPU model needs 30+ s for the same sentence. A question that
 * needs reasoning (why, how should, explain, write, plan...) is NOT answered here and goes to the model with the snapshot as context.
 *
 * Deliberately conservative: when in doubt this says no, and the model, which was the old behaviour for every message, answers.
 */
import type { SectionKey } from './system_snapshot.js';
import { PLEASANTRY_REGEX } from './patterns.js';
import { isCodebaseUpdateQuery, isCommitCompareOrExplainQuery, isGraphifyQuery } from './repo_delta_reader.js';
import { isAuthorshipQuery, isBacklogBriefingQuery, isSessionExportRequest, isTaskOutcomeQuery, parseReplyFooterCommand } from './grounded_answers.js';

/** Words that make a question open-ended: the answer needs judgement or generation, not a lookup. */
const OPEN_ENDED_REGEX =
  /\b(?:why|how\s+(?:do|does|did|can|could|should|would|to)|explain|recommend\w*|suggest\w*|should|compare|analy[sz]e|opinion|think|advice|improve\w*|fix|write|draft|plan|decide|better|best|because|reason|cause|root\s+cause|help\s+me|could\s+you|can\s+you|would\s+you|pros|cons|difference)\b/i;

/** How a lookup question starts (after an optional greeting): what/which/who/where, list/show/give me, how many, are there, any... */
const LOOKUP_LEAD_REGEX =
  /^(?:(?:hey|hi|hello|ok|okay|so|and|also|please)[\s,!.]+)*(?:what(?:'?s|\s+is|\s+are|\s+was|\s+were|\s+has|\s+have|\s+did|\s+up)?|whats|which|who|where|when|list|show|give\s+me|tell\s+me|how\s+many|how\s+much|are\s+there|is\s+there|is\s+anything|any|status|sup|catch\s+me\s+up)\b/i;

/** The longest message treated as a lookup; a long message carries context a lookup rule cannot see. */
const MAX_LOOKUP_CHARS = 160;

/**
 * Whether `text` is a lookup about the system's state that the snapshot sections it names can answer by themselves.
 * `topics` are the sections the question is about (empty: it names nothing the stores hold, so it is not a lookup).
 */
export function isStateLookup(text: string, topics: readonly SectionKey[]): boolean {
  const input = text.trim();
  if (!input || input.length > MAX_LOOKUP_CHARS || topics.length === 0) return false;
  if (
    isCodebaseUpdateQuery(input) ||
    isGraphifyQuery(input) ||
    isCommitCompareOrExplainQuery(input) ||
    isTaskOutcomeQuery(input) ||
    isBacklogBriefingQuery(input) ||
    isAuthorshipQuery(input) ||
    isSessionExportRequest(input) ||
    parseReplyFooterCommand(input) ||
    OPEN_ENDED_REGEX.test(input)
  ) return false;
  // One question: a second sentence is usually a second request the snapshot dump would not answer
  if (/[.!?]\s+\S/.test(input)) return false;
  return LOOKUP_LEAD_REGEX.test(input);
}

/** A reply to a pleasantry that needs no model: the greeting the assistant always gave, a welcome, or a short acknowledgement. */
export function pleasantryReply(text: string): string | undefined {
  const input = text.trim();
  // The WHOLE message must be one: "thanks, but the build is still red" is a report, not a thanks
  if (!input || input.length > 48 || !PLEASANTRY_REGEX.test(input)) return undefined;
  if (/^(?:hi|hello|hey|yo|good\s+(?:morning|afternoon|evening))\b/i.test(input)) {
    return `Hello! I am your personal assistant. I'm active and ready to help you research, draft communications, manage your schedule, and coordinate tasks. Send me a request or /help to see what we can do together.`;
  }
  if (/^(?:thanks?|thank\s+you|thx|ty|cheers)\b/i.test(input)) {
    return `You're welcome. Tell me when you want anything else researched, drafted, scheduled or coordinated.`;
  }
  if (/^(?:bye|goodbye|see\s+you|good\s+night)\b/i.test(input)) {
    return `Goodbye. I'll keep working on what is queued and be here when you need me.`;
  }
  if (/^(?:ok(?:ay)?|cool|great|nice|perfect|awesome|got\s+it|sounds\s+good)[\s.!]*$/i.test(input)) {
    return `Noted.`;
  }
  return undefined;
}
