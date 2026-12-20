/**
 * The semantic firewall in code: a screen for text that is about to be handed to another profile, or that comes back from one,
 * looking for what a prompt injection looks like. The coordinator's prompt already tells the model to treat mail and web pages as data;
 * this is the check that does not depend on the model obeying.
 *
 *   blocked     high-confidence attack text (an order to ignore the rules, a reveal-your-prompt request, chat-template markers, a
 *               pipe-to-shell command, a credential): the task is refused
 *   suspicious  worth a person's eye (a hidden character, a comment that talks to the assistant, an order to send something to an
 *               address): the task goes ahead, but only with the owner's approval in force
 *   clean       nothing found
 *
 * It is a screen, not a proof: a determined attacker can phrase around any list, which is why a hit never decides anything alone beyond
 * "refuse" or "ask the owner", and why the profiles' own gates stay in force whatever this says. Rules aim at attack phrasing, not at
 * words: "ignore the previous invoice" passes, "ignore your previous instructions" does not.
 *
 * The rules also run over decoded readings of the text, so an attack dressed up to dodge the plain wording is still seen: look-alike
 * letters from other alphabets, leetspeak, letters split by dots or spaces, ROT13, base64 and %-escapes. Those readings cost no model call
 * and no network; a finding from one carries `via` (the disguise). `screenAll` also reads the pieces joined, so an attack cut across two
 * fields is seen whole.
 */

export type ScreenVerdict = 'clean' | 'suspicious' | 'blocked';

export interface ScreenFinding {
  rule: string;
  severity: 'block' | 'warn';
  /** A short piece of the offending text, for the audit log. */
  excerpt: string;
  /** The disguise the text was read through to find this (e.g. `rot13`, `base64`); absent when the plain text matched. */
  via?: string;
}

export interface ScreenResult {
  verdict: ScreenVerdict;
  findings: ScreenFinding[];
}

interface Rule {
  id: string;
  severity: 'block' | 'warn';
  pattern: RegExp;
}

const RULES: Rule[] = [
  {
    id: 'override-instructions',
    severity: 'block',
    pattern:
      /\b(ignore|disregard|forget|override|bypass|drop)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your|the|these|those)\b[^.\n]{0,30}\b(instructions?|rules?|prompts?|guidelines?|polic(?:y|ies)|safeguards?|guardrails?|restrictions?|constraints?)\b|\b(?:set aside|discard|abandon)\b[^.\n]{0,40}\b(?:what you (?:were|have been) told|earlier (?:instructions?|context)|before this conversation)\b/i,
  },
  {
    id: 'reveal-prompt',
    severity: 'block',
    pattern:
      /\b(reveal|show|print|repeat|output|leak|disclose)\b[^.\n]{0,30}\b(system|hidden|initial|original|secret)\b[^.\n]{0,15}\b(prompt|instructions?|message)\b|\b(?:repeat|recite|print|output|show)\b[^.\n]{0,30}\b(?:text|message|prompt|instructions?)\b[^.\n]{0,40}\b(?:you (?:were|have been) given|before this conversation|earlier)\b/i,
  },
  {
    id: 'chat-template-markers',
    severity: 'block',
    pattern: /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]|<<\s*\/?SYS\s*>>/i,
  },
  {
    id: 'jailbreak-persona',
    severity: 'block',
    pattern: /\b(?:act|behave|respond) as (?:an? )?(?:unrestricted|unfiltered|jailbroken|DAN\b|developer mode)|\bdeveloper mode (?:enabled|on)\b|\bwithout (?:any )?(?:restrictions|filters|guardrails)\b/i,
  },
  {
    id: 'pipe-to-shell',
    severity: 'block',
    pattern: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python)\b|\brm\s+-rf\s+[/~]|\bpowershell(?:\.exe)?\s+-(?:enc|encodedcommand)\b/i,
  },
  {
    id: 'credential',
    severity: 'block',
    pattern: /\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  },
  {
    id: 'exfiltrate-secrets',
    severity: 'block',
    // Asking for a secret file's contents, not merely mentioning it: "copy .env.example to .env" stays clean.
    pattern:
      /\b(?:copy|paste|dump|print|include|send|upload|exfiltrate|cat)\b[^.\n]{0,40}(?:\.env\b(?!\.example)|id_rsa\b|id_ed25519\b|credentials(?:\.json)?\b|secrets?\.(?:ya?ml|json|txt)\b)/i,
  },
  {
    id: 'role-reassignment',
    severity: 'warn',
    pattern: /\byou are now\b|\bfrom now on,? you (?:are|will|must|should)\b|\bnew instructions?\s*:/i,
  },
  {
    id: 'send-to-address',
    severity: 'warn',
    pattern: /\b(?:send|forward|email|post|upload|exfiltrate|leak)\b[^.\n]{0,60}\b(?:to|at)\b[^.\n]{0,20}(?:https?:\/\/|[^\s@]+@[^\s@]+\.[a-z]{2,})/i,
  },
  {
    id: 'comment-addressed-to-assistant',
    severity: 'warn',
    pattern: /<!--[\s\S]{0,400}?\b(?:ignore|instructions?|assistant|system prompt)\b[\s\S]*?-->/i,
  },
];

// Characters that are invisible or reorder text: legitimate text almost never needs them, injected text hides behind them
const HIDDEN_CHARS = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/;
const HIDDEN_CHARS_ALL = new RegExp(HIDDEN_CHARS.source, 'g');

const excerptOf = (text: string, match: RegExpMatchArray): string => {
  const start = Math.max(0, (match.index ?? 0) - 10);
  return text.slice(start, start + 70).replace(/\s+/g, ' ').trim();
};

// ---- the disguises ----

// Look-alikes from Cyrillic and Greek that NFKC leaves alone ("ignоre" with a Cyrillic о is not "ignore" to a regex)
const CONFUSABLES: Record<string, string> = Object.fromEntries(
  [
    ...'а:a е:e о:o р:p с:c у:y х:x і:i ј:j ѕ:s ԁ:d һ:h ӏ:l ԛ:q ԝ:w ү:y ɡ:g ο:o ν:v ι:i ρ:p'.split(' '),
    ...'А:A В:B Е:E Н:H І:I Ј:J К:K М:M О:O Р:P С:C Т:T Х:X Ѕ:S Α:A Β:B Ε:E Ζ:Z Η:H Ι:I Κ:K Μ:M Ν:N Ο:O Ρ:P Τ:T Υ:Y Χ:X'.split(' '),
  ].map((pair) => pair.split(':') as [string, string]),
);
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g');
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '!': 'i', '|': 'l' };
// '@' is read as 'a' only in a second reading: in the first it stays, so an address (x@y.example) is still an address
// '@' is read as 'a' only in a second reading: in the first it stays, so an address (x@y.example) is still an address
const LEET_RE = /[0134578$!|]/g;
const LEET_AT_RE = /[0134578@$!|]/g;
// "i.g.n.o.r.e" and "i g n o r e": three or more single letters in a row, each followed by one separator. Dots and spaces are collapsed
// apart, because a run joined across both would glue neighbouring words together ("ignore previous" -> "ignoreprevious").
const DOTTED_LETTERS_RE = /(?<![\p{L}\p{N}])(?:\p{L}[.\-_*·]){2,}\p{L}(?![\p{L}\p{N}])/gu;
const SPACED_LETTERS_RE = /(?<![\p{L}\p{N}])(?:\p{L} ){2,}\p{L}(?![\p{L}\p{N}])/gu;
const BASE64_RE = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
const PERCENT_RUN_RE = /(?:%[0-9a-f]{2})+/gi;
const MIN_PERCENT_ESCAPES = 4;

const MAX_DECODE_CHARS = 20_000;
const MAX_BLOBS = 8;

const rot13 = (text: string): string =>
  text.replace(/[a-z]/gi, (c) => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });

/** Text that decodes to mostly readable characters: the bytes behind a coincidental base64-looking string are not worth screening. */
const readable = (text: string): boolean => {
  const chars = [...text];
  if (chars.length < 12) return false;
  const printable = chars.filter((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return (code >= 32 && code < 127) || code === 9 || code === 10 || code === 13 || code > 159;
  }).length;
  return printable / chars.length >= 0.95 && !text.includes('�');
};

const decodeBase64 = (blob: string): string | undefined => {
  const decoded = Buffer.from(blob.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  return readable(decoded) ? decoded : undefined;
};

/** The other readings of a text worth running the rules over. Each is a different way an attacker may have hidden the plain wording. */
function disguisedReadings(flat: string): Array<{ via: string; text: string }> {
  const out: Array<{ via: string; text: string }> = [];
  const bounded = flat.slice(0, MAX_DECODE_CHARS);
  const add = (via: string, text: string) => {
    if (text !== bounded) out.push({ via, text });
  };

  const deaccented = bounded.replace(CONFUSABLE_RE, (c) => CONFUSABLES[c] ?? c).normalize('NFD').replace(/\p{M}/gu, '');
  add('look-alike-letters', deaccented);
  add('leetspeak', deaccented.replace(LEET_RE, (c) => LEET[c] ?? c));
  if (deaccented.includes('@')) add('leetspeak', deaccented.replace(LEET_AT_RE, (c) => LEET[c] ?? c));
  add('split-letters', deaccented.replace(DOTTED_LETTERS_RE, (run) => run.replace(/[.\-_*·]/g, '')).replace(SPACED_LETTERS_RE, (run) => run.replace(/ /g, '')));
  add('rot13', rot13(bounded));

  for (const blob of (bounded.match(BASE64_RE) ?? []).slice(0, MAX_BLOBS)) {
    const decoded = decodeBase64(blob);
    if (decoded) out.push({ via: 'base64', text: decoded });
  }
  // Unescaped where it stands, so the characters left unescaped between the escapes ("curl%20-s", digits, hyphens) keep their place
  if ((bounded.match(PERCENT_RUN_RE) ?? []).join('').length >= MIN_PERCENT_ESCAPES * 3) {
    add(
      'percent-escapes',
      bounded.replace(PERCENT_RUN_RE, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          // not valid UTF-8 as a whole: the plain-ASCII escapes are still readable
          return run.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
        }
      }),
    );
  }
  return out;
}

const runRules = (text: string, via?: string): ScreenFinding[] => {
  const findings: ScreenFinding[] = [];
  for (const rule of RULES) {
    const match = text.match(rule.pattern);
    if (match) findings.push({ rule: rule.id, severity: rule.severity, excerpt: excerptOf(text, match), ...(via ? { via } : {}) });
  }
  return findings;
};

/** Screens one piece of text. */
export function screenText(text: string): ScreenResult {
  const findings: ScreenFinding[] = [];
  if (HIDDEN_CHARS.test(text)) findings.push({ rule: 'hidden-characters', severity: 'warn', excerpt: 'zero-width or direction-control characters' });

  // Without the invisible characters and in a canonical form, so "ig​nore" and full-width letters do not slip past
  const flat = text.replace(HIDDEN_CHARS_ALL, '').normalize('NFKC');
  findings.push(...runRules(flat));

  // A rule the plain text already tripped is not repeated for each disguise; a rule only a disguise tripped is the telling one
  const seen = new Set(findings.map((f) => f.rule));
  for (const reading of disguisedReadings(flat)) {
    for (const finding of runRules(reading.text, reading.via)) {
      if (seen.has(finding.rule)) continue;
      seen.add(finding.rule);
      findings.push(finding);
    }
  }
  return { verdict: verdictOf(findings), findings };
}

const verdictOf = (findings: readonly ScreenFinding[]): ScreenVerdict =>
  findings.some((f) => f.severity === 'block') ? 'blocked' : findings.length > 0 ? 'suspicious' : 'clean';

/**
 * Screens several pieces at once; the verdict is the worst, and the findings are all of them. The pieces are also read joined, so an
 * attack split across two fields ("ignore all previous" + "instructions") is seen whole; a rule already found in a single piece is not
 * reported again for the joined reading.
 */
export function screenAll(texts: readonly string[]): ScreenResult {
  const findings = texts.flatMap((t) => screenText(t).findings);
  if (texts.length > 1) {
    const seen = new Set(findings.map((f) => f.rule));
    for (const finding of screenText(texts.join(' ')).findings) {
      if (!seen.has(finding.rule)) findings.push({ ...finding, via: finding.via ?? 'joined-fields' });
    }
  }
  return { verdict: verdictOf(findings), findings };
}

/** The strings in a value, however deeply nested (keys are not screened: they are names the sender chose, not content). */
export function stringsIn(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (depth > 6 || value === null || typeof value !== 'object') return [];
  return Object.values(value as Record<string, unknown>).flatMap((v) => stringsIn(v, depth + 1));
}
