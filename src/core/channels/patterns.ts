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
