/**
 * Text for the ear. A written answer is full of things that are wrong to read aloud (markdown, links, task ids, a table of numbers),
 * and a streamed one arrives in pieces smaller than a sentence. This turns the first into plain speech, cuts the second into
 * sentences as they complete so the voice can start on the first one while the model is still writing the rest, and shortens what is too
 * long to listen to, pointing at the chat for the details.
 */

/** Written text as plain speech: no markdown, no links, no ids, no symbols a voice would read out. */
export function plainSpeech(text: string): string {
  return (
    text
      // Code is not read; say there was some
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, '$1')
      .replace(/https?:\/\/\S+/g, 'a link')
      // Board ids and the like: "TASK-MUYXHHGM531C" is not something to spell out
      .replace(/\[?\b(?:TASK|GOAL|INIT|RUN)-[A-Z0-9]{4,}\b\]?/gi, 'that item')
      .replace(/\b[0-9a-f]{12,}\b/gi, '')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*[-*•]\s+/gm, '')
      .replace(/^\s*\d+[.)]\s+/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/[*_~]{1,3}([^*_~\n]+)[*_~]{1,3}/g, '$1')
      .replace(/\|/g, ' ')
      .replace(/[─━═]+/g, ' ')
      .replace(/\p{Extended_Pictographic}/gu, '')
      .replace(/\s*\(\s*\)/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .trim()
  );
}

/** Words that begin a question: the recognizer writes what was said without a question mark, and the chat's rules look for one. */
const QUESTION_WORD = /^(?:what|what's|whats|which|who|whom|whose|where|when|why|how)\b/i;
const QUESTION_AUX = /^(?:is|are|am|was|were|can|could|will|would|should|shall|have|has|had|isn't|aren't|don't|doesn't|didn't|won't|can't)\s+(?:i|you|we|they|he|she|it|the|there|this|that|my|our|any|anything|everything|something|someone|anyone)\b/i;
/** "Do the dishes" is an order; "do you know" is a question: do/does/did only begin a question with a person or an indefinite after them. */
const QUESTION_DO = /^(?:do|does|did)\s+(?:i|you|we|they|he|she|it|there|any|anyone|anything|everyone|everything|someone|something)\b/i;

/** Hesitation sounds the recognizer writes down ("um", "uh", "hmm"). */
const HESITATION = /(?:^|\s)(?:u+m+|u+h+|e+r+m*|h+m+|m+h+m+|ah+m+)(?=[\s,.!?]|$)[,.]?/gi;
/** A small word said twice in a row ("I I think"; not "to to do", which is a column): a stumble, never what was meant. */
const STUMBLE = /\b(the|a|an|of|in|on|and|that|is|it|my|i|you|we|so|but|with|for)\s+\1\b/gi;

/** What was said without its stumbles: no "um"/"uh", and a small word said twice is said once. */
export function cleanDisfluencies(text: string): string {
  return text.replace(HESITATION, ' ').replace(STUMBLE, '$1').replace(/\s+/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
}

/** What the recognizer heard, written the way it would have been typed: a capital to begin, and a question mark if it was a question. */
export function punctuateTranscript(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const capital = clean[0].toUpperCase() + clean.slice(1);
  if (/[.?!]$/.test(capital)) return capital;
  return QUESTION_WORD.test(clean) || QUESTION_AUX.test(clean) || QUESTION_DO.test(clean) ? `${capital}?` : capital;
}

const ABBREVIATIONS = /\b(?:e\.g|i\.e|vs|etc|dr|mr|mrs|ms|no|st|approx|fig|inc|ltd)\.$/i;

/** Sentences shorter than this are joined to the next, so the voice does not speak in fragments. */
const MIN_SENTENCE_CHARS = 28;
/** A sentence longer than this is cut at a comma or a space, so the first sound is never far away. */
const MAX_SENTENCE_CHARS = 220;

export interface SentenceChunkerOptions {
  /** Sentences shorter than this are joined to the next (default 28). */
  minChars?: number;
  /** A sentence longer than this is cut at a comma or space (default 220). */
  maxChars?: number;
  /** Maximum time (ms) to buffer tokens before forcing a flush at word boundary */
  maxBufferingMs?: number;
  now?: () => number;
}

/** Cuts a stream of text into sentences as they complete. */
export class SentenceChunker {
  private buffer = '';
  private readonly minChars: number;
  private readonly maxChars: number;
  private readonly maxBufferingMs?: number;
  private readonly now: () => number;
  private firstTokenAt?: number;
  private firstChunkEmittedAt?: number;
  private lastChunkEmittedAt?: number;

  constructor(options: SentenceChunkerOptions = {}) {
    this.minChars = options.minChars ?? MIN_SENTENCE_CHARS;
    this.maxChars = options.maxChars ?? MAX_SENTENCE_CHARS;
    this.maxBufferingMs = options.maxBufferingMs;
    this.now = options.now ?? Date.now;
  }

  get firstTokenTime(): number | undefined {
    return this.firstTokenAt;
  }

  get firstChunkTime(): number | undefined {
    return this.firstChunkEmittedAt;
  }

  get bufferingDelayMs(): number | undefined {
    return this.firstTokenAt !== undefined && this.firstChunkEmittedAt !== undefined
      ? this.firstChunkEmittedAt - this.firstTokenAt
      : undefined;
  }

  /** Adds streamed text; returns the sentences that are now complete. */
  push(delta: string): string[] {
    if (!this.firstTokenAt && delta.trim()) {
      this.firstTokenAt = this.now();
      this.lastChunkEmittedAt = this.firstTokenAt;
    }
    this.buffer += delta;
    const res = this.drain(false);
    if (res.length > 0 && !this.firstChunkEmittedAt) {
      this.firstChunkEmittedAt = this.now();
    }
    return res;
  }

  /** The end of the text: whatever is left is the last sentence. */
  flush(): string[] {
    const res = this.drain(true);
    if (res.length > 0 && !this.firstChunkEmittedAt && this.firstTokenAt) {
      this.firstChunkEmittedAt = this.now();
    }
    return res;
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const end = this.sentenceEnd(final);
      if (end < 0) break;
      const sentence = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end);
      if (sentence) {
        this.lastChunkEmittedAt = this.now();
        out.push(sentence);
      }
    }
    // Check buffering deadline timeout: if text has stayed in buffer past maxBufferingMs, flush at word boundary
    if (!final && this.maxBufferingMs && this.lastChunkEmittedAt && (this.now() - this.lastChunkEmittedAt >= this.maxBufferingMs)) {
      const trimmed = this.buffer.trim();
      if (trimmed.length >= 10) {
        const lastSpace = this.buffer.lastIndexOf(' ');
        if (lastSpace >= 10) {
          const chunk = this.buffer.slice(0, lastSpace).trim();
          this.buffer = this.buffer.slice(lastSpace);
          if (chunk) {
            this.lastChunkEmittedAt = this.now();
            out.push(chunk);
          }
        }
      }
    }
    if (final && this.buffer.trim()) {
      out.push(this.buffer.trim());
      this.buffer = '';
    }
    return out;
  }

  /** Where the first complete sentence of the buffer ends (an index after its last character), or -1. */
  private sentenceEnd(final: boolean): number {
    const text = this.buffer;
    const pattern = /[.!?…]+["')\]]*(?=\s|$)|\n+/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      const end = match.index + match[0].length;
      const head = text.slice(0, end);
      // The end of the buffer may be in the middle of "3." / "3.5" or a name: only a following space proves it is a sentence end
      if (end === text.length && !final && !match[0].includes('\n')) return -1;
      if (ABBREVIATIONS.test(head.trimEnd()) || /\d\.$/.test(head) && end < text.length && /^\d/.test(text.slice(end))) continue;
      if (head.trim().length < this.minChars && !final) continue;
      return end;
    }
    if (text.length > this.maxChars) {
      const cut = Math.max(text.lastIndexOf(', ', this.maxChars), text.lastIndexOf(' ', this.maxChars));
      return cut > this.minChars ? cut + 1 : this.maxChars;
    }
    return -1;
  }
}

export interface SpokenOptions {
  /** The most that is read aloud (default 220 characters, about two sentences: a quarter of a minute at the voice's pace). */
  maxChars?: number;
}

export const POINTER = 'The details are in the chat.';
/** How much of an answer that is a list or a table is read aloud. */
const STRUCTURED_CHARS = 140;

/** What of a streamed answer is read aloud: its first sentences, up to `maxChars` (the first is always said), then a pointer to the chat. */
export class SpokenBudget {
  private readonly said: string[] = [];
  private used = 0;
  capped = false;

  constructor(private readonly maxChars: number) {}

  /** Whether this sentence is said; the first one that does not fit ends it. */
  take(sentence: string): boolean {
    if (this.capped || (this.used > 0 && this.used + sentence.length > this.maxChars)) return (this.capped = true), false;
    this.used += sentence.length + 1;
    this.said.push(sentence);
    return true;
  }

  /** Everything said, with the pointer when something was left out. */
  get spoken(): string {
    return (this.capped ? [...this.said, POINTER] : this.said).join(' ');
  }
}

/** Lines as sentences: each ends with a full stop (a colon that introduces a list becomes one), so the voice pauses where the lines break. */
function asSentences(plain: string): string {
  return plain
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (/[.!?…]$/.test(line) ? line : `${line.replace(/[:;,]$/, '')}.`))
    .join(' ');
}

/**
 * What to say for a finished written answer: its first sentences as plain speech, within `maxChars`, with a pointer to the chat when
 * something was left out (or when the answer is mostly a list or a table, which says nothing read aloud).
 */
export function spokenVersion(text: string, options: SpokenOptions = {}): string {
  const maxChars = options.maxChars ?? 220;
  const plain = plainSpeech(text);
  if (!plain) return '';
  const lines = text.split('\n').filter((l) => l.trim());
  const structured = lines.length > 6 || /\|.*\|/.test(text) || /```/.test(text);

  const chunker = new SentenceChunker();
  const sentences = [...chunker.push(`${asSentences(plain)} `), ...chunker.flush()];
  // A list or a table read aloud is a drone: the lead-in is enough, and the chat has the rest
  const limit = structured ? Math.min(maxChars, STRUCTURED_CHARS) : maxChars;
  const spoken: string[] = [];
  let used = 0;
  let cut = false;
  for (const sentence of sentences) {
    if (used + sentence.length > limit && spoken.length > 0) {
      cut = true;
      break;
    }
    spoken.push(sentence.length > limit ? `${sentence.slice(0, limit - 1).trimEnd()}…` : sentence);
    used += sentence.length + 1;
  }
  if (spoken.length < sentences.length) cut = true;
  const body = spoken.join(' ');
  return cut || structured ? `${body} ${POINTER}`.trim() : body;
}

/**
 * Accumulates streaming partial transcripts and completed utterances seamlessly,
 * ensuring continuous prompt aggregation and clean resets upon barge-in.
 */
export class TranscriptAggregator {
  private committed = '';
  private currentPartial = '';

  /**
   * Pushes a new transcript update. If `partial` is true, it updates the pending partial hypothesis;
   * otherwise, it commits the segment into the accumulated buffer.
   */
  push(text: string, partial = false): void {
    const clean = text.trim();
    if (!clean) return;
    if (partial) {
      this.currentPartial = clean;
    } else {
      this.committed = this.committed ? `${this.committed} ${clean}` : clean;
      this.currentPartial = '';
    }
  }

  /** Clears the accumulation buffer immediately (e.g. the millisecond a barge-in occurs). */
  reset(): void {
    this.committed = '';
    this.currentPartial = '';
  }

  /** Gets the current combined transcript text. */
  get text(): string {
    if (!this.committed) return this.currentPartial;
    if (!this.currentPartial) return this.committed;
    // If the partial already includes the committed prefix, avoid repeating it
    if (this.currentPartial.startsWith(this.committed)) return this.currentPartial;
    return `${this.committed} ${this.currentPartial}`;
  }

  /** Flushes and returns the final accumulated text, resetting the buffer. */
  flush(): string {
    const res = this.text;
    this.reset();
    return res;
  }
}


/** Words a sentence cannot end on (not "you", "it" or "her", which end one as objects: "thank you", "look into it"): "you're", "to", "and", "your". The person has more to say. */
const DANGLING = new Set([
  'a', 'an', 'the', 'to', 'of', 'and', 'or', 'but', 'so', 'because', 'with', 'for', 'in', 'on', 'at', 'from', 'into', 'that', 'which', 'if', 'than', 'then',
  'my', 'your', 'our', 'his', 'their', 'its', 'this', 'these', 'those', 'any', 'some', 'like', 'about', 'by', 'as', 'when', 'while', 'where',
  'i', 'we', 'they', 'he', 'she', "i'm", "you're", "we're", "they're", "it's", "i've", "you've", "we've", "i'll", "you'll", "i'd", "you'd", "that's", "there's", "what's",
  'is', 'are', 'was', 'were', 'am', 'will', 'would', 'could', 'can', 'should', 'do', 'does', 'did', 'have', 'has', 'had', 'not',
  'what', 'how', 'why', 'who', 'whose', 'whom', 'whether',
]);
/** A request that stops on a verb that needs an object: "could you move", "please send", "I want you to create". */
const BARE_VERB = /\b(?:could|can|would|will|please|to|you|and|then)\s+(?:move|put|send|create|make|add|tell|show|give|get|open|set|change|remove|delete|call|find|check|list|schedule|assign|mark|start|stop|cancel|archive|update|rename|forward|read|write|ask|bring|take)$/i;
/** A request or question that stops right after "you": "could you", "what are you" (but not "thank you" or "who are you"). */
const TRAILING_YOU = /\b(?:(?:could|can|would|will|should)\s+you|(?:what|how|why|where|when)\s+(?:do|did|are|have|will|would|can|could)\s+you)$/i;
/** "No, I mean" / "I said": a correction that has not said what it corrects to. */
const MID_CORRECTION = /(?:^|[\s,.])(?:i\s+mean|i\s+said|i\s+meant|you\s+know|let\s+me\s+think|let\s+me\s+see|how\s+do\s+i\s+say)$/i;

/** Whether what was heard sounds like the first half of a sentence (the person paused to breathe or think), so more is worth waiting for. */
export function looksUnfinished(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (/(?:,|;|:|-|–|—|…|\.\.\.)$/.test(clean)) return true;
  const bare = clean.replace(/[.?!"')\]]+$/g, '').trim();
  if (!bare) return false;
  if (MID_CORRECTION.test(bare) || BARE_VERB.test(bare) || TRAILING_YOU.test(bare)) return true;
  const last = bare.split(/\s+/).pop()!.toLowerCase().replace(/^[("']+/, '');
  // "to do" ends a sentence ("move it to do"); a lone "do" does not ("what do")
  if (last === 'do' && /\bto\s+do$/i.test(bare)) return false;
  return DANGLING.has(last);
}

/** A sound of agreement and nothing more: not a request, unless the answer just given asked something. */
export const BACKCHANNEL = /^(?:yeah|yep|yup|uh-?huh|mm-?hm+|mhm|right|okay|ok|alright|all right|sure|i see|got it|cool|nice|great|good|fine)[\s.,!?]*$/i;

/** Non-speech tags an STT engine emits for coughs, music, silence, or unknown acoustics. */
const ACOUSTIC_TAG = /(?:\[[^\]]*\]|\([^)]*\)|<[^>]*>)/g;
/** Sub-threshold single-token hesitations and stray particles ("Mm", "I", "So", "Um", "Well"). */
const NOISE_UTTERANCE = /^(?:u+h+|u+m+|h+m+|m+m*|m+h+m+|a+h+|o+h+|e+r+m*|e+h+|h+u+h+|the|a|an|and|so|but|or|well|like|i|to|of|in|it|is)[\s.,!?…-]*$/i;

/**
 * True when an STT transcript is sub-threshold VAD noise, an acoustic tag, a stray filler ("Mm", "I", "So"),
 * low-confidence gibberish, or an unprompted backchannel that should not trigger `ChannelGateway` or an SLM turn.
 */
export function isTranscriptNoise(
  text: string,
  options: { confidence?: number; minConfidence?: number; allowBackchannel?: boolean } = {}
): boolean {
  const cleaned = (text || '').replace(ACOUSTIC_TAG, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || !/\p{L}{2,}/u.test(cleaned) || NOISE_UTTERANCE.test(cleaned)) return true;
  if (options.confidence !== undefined && options.minConfidence !== undefined && options.confidence < options.minConfidence) return true;
  if (!options.allowBackchannel && BACKCHANNEL.test(cleaned)) return true;
  return false;
}

/** The two halves of a sentence as one: the first without the punctuation it was given for stopping, the second without the capital it was given for starting. */
export function joinHalves(first: string, second: string): string {
  const head = first.replace(/[\s,;:.?!…-]+$/, '');
  // "A task" begins a sentence; "a task" continues one. "I" and a word in capitals (an acronym) stay as they are
  const tail = /^(?:I(?:['\s]|$)|[A-Z]{2,})/.test(second) ? second : second.replace(/^\p{Lu}/u, (c) => c.toLowerCase());
  return `${head} ${tail}`.replace(/\s+/g, ' ').trim();
}
