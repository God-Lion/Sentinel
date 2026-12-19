/**
 * Wording the chat rules share: what a pleasantry is, and which verbs make a message a request for work.
 * Kept apart from the classifier and from the data-first replies, which both need them and would otherwise import each other.
 */

/** A short pleasantry: greeting, thanks, acknowledgement, goodbye. Anchored, so a message with anything else in it is not one. */
export const PLEASANTRY_REGEX =
  /^(?:hi|hello|hey|yo|good\s+(?:morning|afternoon|evening|night|job|work)|thanks?(?:\s+you)?|thank\s+you|thx|ty|cheers|ok(?:ay)?|cool|great(?:\s+job|\s+work)?|nice(?:\s+job|\s+work)?|perfect|awesome|got\s+it|sounds\s+good|bye|goodbye|see\s+you|lol)(?:[\s,.!]+(?:there|everyone|team|all|friend|assistant|seraph|so\s+much|a\s+lot|very\s+much|again|man|thanks|thank\s+you))*[\s.!?,]*$/i;

/** Work verbs: a message with one of these is never decided by the read-only rules, even when it mentions the board. */
export const WORK_VERB_REGEX = /\b(?:fix|build|create|add|implement|refactor|deploy|write|delete|remove|update|change|run|start|stop|cancel|approve|reject|install|migrate|rename|merge|push)\b/i;

/**
 * More ways to ask for something to be done, which a question that merely mentions the board never contains. A message with one
 * of these is left to the classifier model, since a wrong guess here starts (or skips) real work. Only words that are requests and
 * nothing else: "test", "open", "review" and "post" also name things a lookup asks about ("which tests failed?", "what is open?").
 */
export const ACTION_VERB_REGEX =
  /\b(?:retry|re-?run|re-?start|redo|trigger|launch|execute|kick\s*off|send|publish|enable|disable|pause|resume|archive|investigate|check\s+on|look\s+(?:into|at)|analy[sz]e|remind|set\s+up|assign|schedule\s+(?:a|an|the|it|this|that)|turn\s+(?:on|off)|make)\b/i;

/** Phrases that turn a question into a request ("can you check the build?", "why don't you fix it?"), whatever the verb is. */
export const REQUEST_PHRASE_REGEX =
  /\b(?:(?:can|could|would|will)\s+you|please|let'?s|i\s+(?:want|need|would\s+like)|you\s+(?:should|need\s+to|must|have\s+to)|why\s+don'?t\s+you|how\s+about|go\s+ahead|make\s+sure|don'?t\s+forget)\b/i;

/** Casual check-ins and personal small-talk remarks that are never board work or tool commands. */
export const CASUAL_CHAT_REGEX =
  /^(?:(?:hey|hi|hello|yo|howdy)[,!.\s]+)*(?:what(?:'s|\s+is)\s+up|wassup|sup|how(?:'s|\s+is)\s+(?:it\s+going|everything|your\s+day|life|things)|how\s+(?:are\s+you|r\s+u|have\s+you\s+been)|just\s+(?:checking\s+in|saying\s+hi|hanging\s+out|chilling|thinking\s+out\s+loud)|i(?:'m|\s+am|\s+feel)\s+(?:tired|exhausted|sleepy|bored|good|great|fine|okay|ok|busy|stressed|happy|sad)(?:\s+(?:today|now|lately|right\s+now))?|(?:i\s+)?had\s+a\s+(?:long|rough|tough|great|good|busy)\s+day)[?!.\s]*$/i;

/** Read-only conversational follow-ups asking how a recent run, build, or analysis went. */
export const READ_ONLY_FOLLOWUP_REGEX =
  /^(?:(?:hey|hi|hello|yo|so|and|btw)[,!.\s]+)*(?:how\s+(?:did|was)\s+(?:that|the\s+last|the\s+recent|it)(?:\s+(?:run|build|job|task|analysis|test|check|deploy))?(?:\s+go)?|did\s+(?:that|the\s+last|it)(?:\s+(?:run|build|analysis|test|check|job))?\s+(?:finish|pass|fail|complete|succeed|work)|what\s+did\s+(?:that|the\s+last)(?:\s+(?:run|build|analysis|agent))?\s+(?:produce|output|find|say|return))[?!.\s]*$/i;

/** Short underspecified edit follow-ups referencing prior work ("tighten that up", "polish this"). */
export const ANAPHORIC_EDIT_FOLLOWUP_REGEX =
  /^(?:please\s+)?(?:(?:tighten|clean|polish|refine|rework|revise|flesh|expand|simplify|trim)(?:\s+on)?\s+(?:that|this|it|those|these)(?:\s+(?:up|out|down|a\s+bit|more))?|make\s+(?:that|this|it)\s+(?:tighter|cleaner|shorter|clearer|better|sharper))[.!?\s]*$/i;

/** Additional domain/specialist work verbs beyond WORK_VERB_REGEX and ACTION_VERB_REGEX. */
export const EXTENDED_WORK_VERB_REGEX =
  /\b(?:draft|research|prepare|summari[sz]e|compile|compare|find|plan|audit|inspect|review|scan|reconcile|estimate|storyboard|provision|grant|design|debug|optimi[sz]e|improve|clean|export|proofread|break|assess|verify|test|upgrade|heal|conduct|perform|evaluate|write|migrate|tighten|polish|refine|rework|revise|trim|simplify)\b/i;

/** Read-only explanation/elaboration turns ("go deeper", "explain through", "just the commit message") that belong in chat, not board tasks. */
export const EXPLAIN_OR_QA_REGEX =
  /\b(?:go\s+deeper|explain\s+(?:through|that|this|it|what|how|why|the\s+\w+)|walk\s+me\s+through|tell\s+me\s+(?:more|what\s+(?:it|that)\s+was\s+about)|break\s+(?:that|this|it)\s+down|elaborate(?:\s+on)?|just\s+(?:the\s+)?(?:commit|call\s+meet)\s+message)\b/i;

/** Explicit instructions to queue/create a board task. */
export const EXPLICIT_TASK_QUEUE_REGEX =
  /\b(?:create\s+(?:a\s+|an\s+)?(?:board\s+)?task|queue\s+(?:it|this|that|a\s+task)|add\s+(?:it|this|that)\s+to\s+(?:the\s+)?(?:board|to-?do|backlog)|put\s+(?:it|this|that)\s+on\s+(?:the\s+)?(?:board|to-?do)|make\s+(?:a\s+)?(?:board\s+)?(?:task|ticket)|open\s+(?:a\s+)?(?:task|ticket))\b/i;

/** Short follow-up imperatives that confirm a prior proposal ("do it", "run it", "go ahead", "i say do it").
 * Anchored so a longer sentence containing these words is not mistaken for a bare confirmation. */
export const FOLLOWUP_IMPERATIVE_REGEX =
  /^(?:(?:ok(?:ay)?|yes|yeah|yep|sure|alright|right)[,!.\s]*)?(?:do\s+it|run\s+it|go\s+ahead|proceed|confirm|make\s+it\s+so|i\s+say\s+do\s+it|get\s+to\s+it|start\s+it|begin)[.!?\s]*$/i;

/** True when a turn asks for an explanation or deeper walkthrough without explicitly asking to create/queue a task or mutate code. */
export function isExplainOnlyTurn(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (EXPLICIT_TASK_QUEUE_REGEX.test(trimmed) || WORK_VERB_REGEX.test(trimmed)) return false;
  return EXPLAIN_OR_QA_REGEX.test(trimmed);
}

/** True when a message carries an actionable work signal (verb, request phrase, Goal:, or @profile). */
export function hasActionableWorkSignal(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (isExplainOnlyTurn(trimmed)) return false;
  return (
    WORK_VERB_REGEX.test(trimmed) ||
    ACTION_VERB_REGEX.test(trimmed) ||
    REQUEST_PHRASE_REGEX.test(trimmed) ||
    EXTENDED_WORK_VERB_REGEX.test(trimmed) ||
    FOLLOWUP_IMPERATIVE_REGEX.test(trimmed) ||
    /^goal:\s*/i.test(trimmed) ||
    /^@[a-z0-9][a-z0-9_-]*[\s:,]+/i.test(trimmed)
  );
}
