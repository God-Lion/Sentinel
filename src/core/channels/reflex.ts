/**
 * Reflexes of the intent classifier: the questions a person asks about the system that need neither a model to understand nor
 * work to be started.
 *
 * Until now a message the plain rules did not recognise was sent to a model to be classified, and on a CPU that took 3-12 seconds
 * (the limit is the model's patience) before the reply even began, however quick the reply itself was: "what failed today?" was
 * answered from the stores in a few milliseconds, after waiting for a model to say it was a question. These rules say so at once.
 *
 * Two kinds of message are recognised, both only when no word asks for something to be done:
 *   - a lookup the data-first reply can answer ("what's waiting for approval?", "which tasks failed today?", "what did I miss?");
 *   - a plain question ("why did the build fail?", "how does the router choose?"), which the model answers from the snapshot.
 * Anything else, and anything that sounds like work, still goes to the classifier.
 */
import { isStateLookup } from './data_first.js';
import { isCodebaseUpdateQuery, isMemorySynthesisQuery } from './repo_delta_reader.js';
import { isAuthorshipQuery, isBacklogBriefingQuery, isModelAttributionQuery, isTaskOutcomeQuery, parseReplyFooterCommand } from './grounded_answers.js';
import type { IntentClassification } from './intent_classifier.js';
import { ACTION_VERB_REGEX, REQUEST_PHRASE_REGEX, WORK_VERB_REGEX } from './patterns.js';
import { detectTopics } from './system_snapshot.js';

/** The longest message decided here; a long one carries context a rule cannot see. */
const MAX_CHARS = 160;

/** How a question starts, after an optional greeting: who/what/which/where/when/why/how/is/are/can/could/etc. */
const QUESTION_LEAD_REGEX =
  /^(?:(?:hey|hi|hello|ok|okay|so|and|also|please)[\s,!.]+)*(?:what|which|who|whom|whose|where|when|why|how|is|are|can|could|would|will|does|do|did|has|have|should)\b/i;

/** One question, ending in a question mark; a second sentence is usually a second request. */
const isSingleQuestion = (input: string): boolean => /\?\s*$/.test(input) && !/[.!?]\s+\S/.test(input.replace(/\?\s*$/, ''));

/** Matches task inquiry or summary requests */
const TASK_INQUIRY_REGEX = /\b(?:summarize|details\s+on|info\s+on|summary\s+of)\s+(?:task\s+)?(TASK-[A-Z0-9]+)\b/i;

/** Matches code symbol inspection or query requests */
const CODE_INSPECTION_REGEX =
  /\b(?:check|inspect|find|where\s+is|how\s+does|show)\s+(?:the\s+)?(?:function|class|method|symbol|interface|type)\s+[a-zA-Z0-9_$]+\b.*?\b(?:in|within|defined\s+in)\s+[\w/.-]+\b/i;

/** Matches pure informational/conversational prompts */
const INFORMATIONAL_PROMPT_REGEX =
  /^(?:(?:can|could|would)\s+you\s+)?(?:explain|tell\s+me\s+about|tell\s+me\s+a\s+joke\s+about|summarize\s+(?:the\s+)?(?:role|purpose|concept|architecture))\b/i;

/**
 * Whether `text` asks the system about itself (or anything else) without asking for anything to be done. Undefined: leave it to the classifier.
 */
export function classifyReflex(text: string): IntentClassification | undefined {
  const input = text.trim();
  if (!input || input.length > MAX_CHARS) return undefined;

  // Grounded codebase changelog, task outcomes, backlog briefings, authorship, reply footer prefs, and memory synthesis never spawn board tasks
  if (isCodebaseUpdateQuery(input) || isMemorySynthesisQuery(input) || isTaskOutcomeQuery(input) || isBacklogBriefingQuery(input) || isModelAttributionQuery(input) || isAuthorshipQuery(input) || parseReplyFooterCommand(input)) {
    return { intent: 'chat', via: 'rules' };
  }

  // Episodic task summary or detail lookups
  if (TASK_INQUIRY_REGEX.test(input)) return { intent: 'chat', via: 'rules' };

  // Structural code symbol or AST inspections
  if (CODE_INSPECTION_REGEX.test(input)) return { intent: 'chat', via: 'rules' };

  // Conversational requests (e.g. "tell me a joke", "explain what X does", "summarize role of Y")
  if (INFORMATIONAL_PROMPT_REGEX.test(input) && !WORK_VERB_REGEX.test(input)) return { intent: 'chat', via: 'rules' };

  // Single questions: allow questions even if they mention work verbs in query context
  if (isSingleQuestion(input) && QUESTION_LEAD_REGEX.test(input)) {
    const isDirectWorkRequest =
      /\b(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:fix|build|deploy|implement|refactor|write|delete|update|change|run|start|stop|cancel|approve|reject|install|migrate|merge|push))\b/i.test(input) ||
      /\b(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:analy[sz]e|audit|inspect|review|scan|check|explore|examine)\b.*\b(?:codebase|repo(?:sitory)?|source\s*code|src\/?|files?|project|workspace)\b)/i.test(input);
    if (isDirectWorkRequest) return undefined;
    if (!ACTION_VERB_REGEX.test(input)) {
      return { intent: 'chat', via: 'rules' };
    }
    // Action/work verbs describing questions (e.g. "why did the build fail?", "how do I run vitest with filter?")
    if (/^(?:why|how|what)\s+(?:did|caused|made|do\s+i|can\s+i|does)\b/i.test(input)) {
      return { intent: 'chat', via: 'rules' };
    }
  }

  // State lookups without action verbs or work verbs
  if (!WORK_VERB_REGEX.test(input) && !ACTION_VERB_REGEX.test(input) && !REQUEST_PHRASE_REGEX.test(input) && isStateLookup(input, detectTopics(input))) {
    return { intent: 'chat', via: 'rules' };
  }

  return undefined;
}
