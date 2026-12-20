/**
 * Lenient JSON for replies and tool arguments from local models.
 *
 * Small local models often emit almost-JSON: Python literals (`True`, `None`), single quotes, unquoted keys,
 * trailing commas, smart quotes, raw newlines inside strings or invalid backslash escapes (`\d`, `\x` in code
 * snippets). None of that needs another model turn: `repairJsonText` walks the text once and turns it into valid
 * JSON deterministically, and `parseLooseJson` only uses the repaired form when strict `JSON.parse` fails.
 */

const QUOTE_CHARS = new Set(['"', "'", '`', '\u201c', '\u201d', '\u2018', '\u2019']);

const ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  "'": "'",
};

const LITERALS: Record<string, string> = {
  true: 'true',
  false: 'false',
  null: 'null',
  True: 'true',
  False: 'false',
  None: 'null',
  undefined: 'null',
  NaN: 'null',
  Infinity: 'null',
};

const isQuote = (ch: string): boolean => QUOTE_CHARS.has(ch);
const isWs = (ch: string): boolean => /\s/.test(ch);
const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);

function closesQuote(ch: string, opener: string): boolean {
  if (opener === '"' || opener === "'" || opener === '`') return ch === opener;
  if (opener === '\u2018' || opener === '\u2019') return ch === '\u2018' || ch === '\u2019';
  return ch === '\u201c' || ch === '\u201d';
}

function readEscape(text: string, i: number): { value: string; next: number } {
  const next = text[i + 1];
  if (next === undefined) return { value: '\\', next: i + 1 };
  if (next === '\n') return { value: '', next: i + 2 };
  if (next === '\r') return { value: '', next: text[i + 2] === '\n' ? i + 3 : i + 2 };
  const simple = ESCAPES[next];
  if (simple !== undefined) return { value: simple, next: i + 2 };
  if (next === 'u') {
    const hex = text.slice(i + 2, i + 6);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 6 };
  }
  // An escape JSON does not know (a regex `\d`, a stray `\x`) is kept as a literal backslash and character.
  return { value: `\\${next}`, next: i + 2 };
}

/** Reads one quoted value and re-emits it as a valid double-quoted JSON string. */
function readStringLiteral(text: string, start: number): { text: string; next: number } {
  const opener = text[start];
  let content = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (closesQuote(ch, opener)) {
      i++;
      break;
    }
    if (ch === '\\') {
      const step = readEscape(text, i);
      content += step.value;
      i = step.next;
      continue;
    }
    content += ch;
    i++;
  }
  return { text: JSON.stringify(content), next: i };
}

function skipComment(text: string, start: number): number {
  if (text[start + 1] === '/') {
    const nl = text.indexOf('\n', start + 2);
    return nl === -1 ? text.length : nl + 1;
  }
  const end = text.indexOf('*/', start + 2);
  return end === -1 ? text.length : end + 2;
}

function nextNonWs(text: string, from: number): string {
  for (let i = from; i < text.length; i++) if (!isWs(text[i])) return text[i];
  return '';
}

function readWord(text: string, start: number): string {
  let end = start + 1;
  while (end < text.length && isIdentPart(text[end])) end++;
  return text.slice(start, end);
}

function repairWord(text: string, start: number, last: string): { text: string; next: number; last: string } {
  const word = readWord(text, start);
  const end = start + word.length;
  const literal = LITERALS[word];
  if (literal !== undefined) return { text: literal, next: end, last: literal[literal.length - 1] };
  if ((last === '{' || last === ',') && nextNonWs(text, end) === ':') {
    return { text: JSON.stringify(word), next: end, last: '"' };
  }
  return { text: JSON.stringify(word), next: end, last: '"' };
}

/**
 * Turns almost-JSON into JSON text (it makes no promise the input was meant as JSON). Outside strings it strips
 * comments, drops stray control characters, quotes unquoted keys and bare words, maps Python literals, removes
 * trailing commas before a close bracket and fixes `.5`/`+1` numbers. Inside strings it decodes and re-escapes.
 */
export function repairJsonText(text: string): string {
  let out = '';
  let last = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = skipComment(text, i);
      continue;
    }
    if (isQuote(ch)) {
      const str = readStringLiteral(text, i);
      out += str.text;
      last = '"';
      i = str.next;
      continue;
    }
    if (isIdentStart(ch)) {
      const word = repairWord(text, i, last);
      out += word.text;
      last = word.last;
      i = word.next;
      continue;
    }
    if ((ch === '}' || ch === ']') && last === ',') {
      out = out.replace(/,\s*$/, '');
      out += ch;
      last = ch;
      i++;
      continue;
    }
    if (ch === '.' && /[0-9]/.test(text[i + 1] ?? '') && !/[0-9]/.test(last)) {
      out += '0.';
      last = '0';
      i++;
      continue;
    }
    if (ch === '+' && /[0-9.]/.test(text[i + 1] ?? '')) {
      i++;
      continue;
    }
    if (ch.charCodeAt(0) < 0x20 && !isWs(ch)) {
      i++;
      continue;
    }
    out += ch;
    if (!isWs(ch)) last = ch;
    i++;
  }
  return out;
}

export type LooseJsonResult = { ok: true; value: unknown } | { ok: false; error: string };

/** Strict `JSON.parse` first; only if that fails, parse the deterministically repaired text. */
export function parseLooseJson(text: string): LooseJsonResult {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    const strictError = err instanceof Error ? err.message : String(err);
    const repaired = repairJsonText(text);
    if (repaired !== text) {
      try {
        return { ok: true, value: JSON.parse(repaired) };
      } catch {
        // fall through to the strict error
      }
    }
    return { ok: false, error: strictError };
  }
}

/** Balanced `{ ... }` slices in text, ignoring braces inside quoted strings. */
export function objectSlices(text: string): string[] {
  const slices: string[] = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('{', i);
    if (start === -1) break;
    const end = matchingBrace(text, start);
    if (end === -1) {
      i = start + 1;
      continue;
    }
    slices.push(text.slice(start, end + 1));
    i = end + 1;
  }
  return slices;
}

function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (closesQuote(ch, quote)) quote = '';
      continue;
    }
    if (isQuote(ch)) {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}
