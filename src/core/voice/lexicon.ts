/**
 * Words the speech recognizer gets wrong in this system's own vocabulary, put right after recognition.
 *
 * The recognizer (Parakeet) takes no hotword list, so "backlog" arrives as "Bachler", "autopilot" as "auto parlour" and "codebase" as
 * "card base". Each entry maps a way it is known to mishear a term to the term. Only phrases that are not plausible English in a chat
 * with this assistant are listed ("card base", never "card"), because a correction that fires on a real word is worse than the mishearing.
 *
 * More can be added without a code change: `db/voice_lexicon.json` (or the file named by `VOICE_LEXICON`), `{ "heard phrase": "term" }`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDbDir } from '../utils/sqlite_file.js';

/** What was heard (a regular expression, whole words) and what was meant. */
const BUILT_IN: Array<[RegExp, string]> = [
  [/\b(?:back\s*logs?|bachlers?|bachlors?|back\s*locks?)\b/gi, 'backlog'],
  [/\b(?:auto\s+(?:pilots?|parlou?rs?))\b/gi, 'autopilot'],
  [/\b(?:card|cord)\s+base\b|\bcode\s+base\b/gi, 'codebase'],
  [/\b(?:too\s*do|two\s*do|to\s*doo|toodoo|toodu|to-do)\b/gi, 'to do'],
  [/\b(?:saraf|siraf|serap|seraf|serath|saraph)\b/gi, 'Seraph'],
  [/\bpoll\s+requests?\b/gi, 'pull request'],
  [/\b(?:git\s+hub|get\s+hub)\b/gi, 'GitHub'],
  [/\b(?:type\s+script)\b/gi, 'TypeScript'],
  [/\b(?:o\s*llama|oh\s+llama|olama)\b/gi, 'Ollama'],
  [/\b(?:l\.?\s*m\.?\s+studio|elm\s+studio)\b/gi, 'LM Studio'],
  [/\bas\s+a\s+(?:lamb|lamp)\b/gi, 'SLM'],
  [/\bsega\s+room\s+one\b/gi, 'secondary one'],
  [/\bsega\s+room\b/gi, 'secondary'],
  [/\badiation\b/gi, 'ideation'],
  [/\bideation\s+proposols?\b/gi, 'ideation proposals'],
  [/\bwhat\s+is\s+king\s+(?:currently\s+)?running\b/gi, 'what is currently running'],
  [/\btell\s+me\s+a\s+drugs?\b/gi, 'tell me a joke'],
];

let extra: Array<[RegExp, string]> | undefined;

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The owner's own entries, read once. A file that is missing or broken adds nothing. */
function loadExtra(): Array<[RegExp, string]> {
  if (extra) return extra;
  extra = [];
  const file = process.env.VOICE_LEXICON?.trim() || join(getDbDir(), 'voice_lexicon.json');
  try {
    if (!process.env.VITEST && existsSync(file)) {
      const entries = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const [heard, meant] of Object.entries(entries)) {
        if (heard.trim() && typeof meant === 'string') extra.push([new RegExp(`\\b${escapeRegex(heard.trim()).replace(/\s+/g, '\\s+')}\\b`, 'gi'), meant]);
      }
    }
  } catch {
    // Nothing to add
  }
  return extra;
}

/** Forgets the owner's entries, so the file is read again (for tests, and after it was edited). */
export function reloadLexicon(): void {
  extra = undefined;
}

/** The text with the known mishearings replaced by what was meant. A capital at the start of what was heard is kept. */
export function correctTranscript(text: string): string {
  let out = text;
  for (const [pattern, meant] of [...loadExtra(), ...BUILT_IN]) {
    out = out.replace(pattern, (...args: unknown[]) => {
      // Capitalised only where a sentence begins: the recognizer capitalises a word it takes for a name ("Bachler") wherever it is
      const offset = args[args.length - 2] as number;
      const whole = args[args.length - 1] as string;
      const begins = /(?:^|[.!?]\s+)$/.test(whole.slice(0, offset));
      return begins && /^\p{Ll}/u.test(meant) ? meant[0].toUpperCase() + meant.slice(1) : meant;
    });
  }
  return out;
}
