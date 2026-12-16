/**
 * TOON (Token-Oriented Object Notation): a compact text form of JSON-shaped data for model prompts.
 *
 * An array of objects that share their keys is written once as a table: the keys go in a header and every item is one row of
 * comma-separated values, instead of repeating every key on every item.
 *
 *   tasks[2]{id,title,status}:
 *     T-1,Fix login,running
 *     T-2,"Write docs, then ship",todo
 *
 * Supported: primitives, objects (nested by 2-space indent), arrays of primitives (`tags[3]: a,b,c`), arrays of uniform flat
 * objects (tables) and everything else as a `- ` list. Only the comma delimiter and no key folding. `decode` reads what `encode`
 * writes (and the same subset of hand-written TOON) and throws on anything else, so a malformed block fails loudly.
 */

export type Primitive = string | number | boolean | null;
export type ToonValue = Primitive | ToonValue[] | { [key: string]: ToonValue };

const INDENT = '  ';
const SAFE_KEY = /^[A-Za-z_][\w.]*$/;
const NUMERIC = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;

const isPrimitive = (v: unknown): v is Primitive => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const isObject = (v: unknown): v is { [key: string]: ToonValue } => typeof v === 'object' && v !== null && !Array.isArray(v);

function quote(text: string): string {
  const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

/** A string must be quoted when reading it back unquoted would change it or break the row it sits in. */
function needsQuote(text: string): boolean {
  return (
    text === '' ||
    text !== text.trim() ||
    text === 'true' ||
    text === 'false' ||
    text === 'null' ||
    NUMERIC.test(text) ||
    text.startsWith('-') ||
    /[,:"\\[\]{}\n\r\t]/.test(text)
  );
}

function primitive(value: Primitive | undefined): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return String(value);
  return needsQuote(value) ? quote(value) : value;
}

const key = (name: string): string => (SAFE_KEY.test(name) ? name : quote(name));

/** The shared keys of an array of flat objects, or undefined when it is not a table. */
function tableFields(items: ToonValue[]): string[] | undefined {
  if (!items.length || !items.every((item) => isObject(item) && Object.values(item).every(isPrimitive))) return undefined;
  const fields = Object.keys(items[0] as object);
  if (!fields.length) return undefined;
  const same = items.every((item) => {
    const keys = Object.keys(item as object);
    return keys.length === fields.length && fields.every((f) => keys.includes(f));
  });
  return same ? fields : undefined;
}

function encodeEntry(name: string, value: ToonValue, depth: number, out: string[]): void {
  const pad = INDENT.repeat(depth);
  const k = key(name);
  if (isPrimitive(value)) {
    out.push(`${pad}${k}: ${primitive(value)}`);
  } else if (Array.isArray(value)) {
    encodeArray(k, value, depth, out);
  } else {
    const entries = Object.entries(value);
    out.push(`${pad}${k}:`);
    for (const [childKey, child] of entries) encodeEntry(childKey, child, depth + 1, out);
  }
}

function encodeArray(k: string, items: ToonValue[], depth: number, out: string[]): void {
  const pad = INDENT.repeat(depth);
  const head = `${pad}${k}[${items.length}]`;
  if (items.length === 0) {
    out.push(`${head}:`);
    return;
  }
  if (items.every(isPrimitive)) {
    out.push(`${head}: ${items.map((i) => primitive(i as Primitive)).join(',')}`);
    return;
  }
  const fields = tableFields(items);
  if (fields) {
    out.push(`${head}{${fields.map(key).join(',')}}:`);
    for (const item of items as Array<{ [key: string]: Primitive }>) out.push(`${pad}${INDENT}${fields.map((f) => primitive(item[f])).join(',')}`);
    return;
  }
  out.push(`${head}:`);
  for (const item of items) {
    if (isPrimitive(item)) {
      out.push(`${pad}${INDENT}- ${primitive(item)}`);
    } else if (Array.isArray(item)) {
      const inner: string[] = [];
      encodeArray('', item, depth + 1, inner);
      out.push(`${pad}${INDENT}- ${inner[0].trimStart()}`, ...inner.slice(1));
    } else {
      // The first field rides on the hyphen line, the rest line up under it
      const inner: string[] = [];
      for (const [childKey, child] of Object.entries(item)) encodeEntry(childKey, child, depth + 2, inner);
      if (inner.length === 0) out.push(`${pad}${INDENT}-`);
      else out.push(`${pad}${INDENT}- ${inner[0].trimStart()}`, ...inner.slice(1));
    }
  }
}

/** Encodes any JSON-shaped value. The root may be an object, an array or a primitive. */
export function encode(value: ToonValue): string {
  if (isPrimitive(value)) return primitive(value);
  const out: string[] = [];
  if (Array.isArray(value)) encodeArray('', value, 0, out);
  else for (const [name, child] of Object.entries(value)) encodeEntry(name, child, 0, out);
  return out.join('\n');
}

/**
 * Encodes rows as one table, taking the columns from the rows: first-seen order, a column nobody filled in left out, a missing
 * value written as `null`. Returns '' for no rows.
 */
export function encodeTable(name: string, rows: Array<Record<string, Primitive | undefined>>, options: TableOptions = {}): string {
  if (!rows.length) return '';
  const fields: string[] = [];
  for (const row of rows) for (const f of Object.keys(row)) if (!fields.includes(f)) fields.push(f);
  let filled = fields.filter((f) => rows.some((row) => row[f] !== undefined && row[f] !== null && row[f] !== ''));
  if (!filled.length) return '';
  const pad = INDENT.repeat(options.depth ?? 0);

  // A column that says the same in every row is said once, above the table (never the first column, which names the row)
  let common = '';
  if (options.hoistAfter !== undefined && rows.length >= options.hoistAfter) {
    const same = filled.slice(1).filter((f) => rows.every((row) => row[f] !== undefined && row[f] !== null && row[f] === rows[0][f]));
    if (same.length && same.length < filled.length) {
      common = `${pad}(every ${name} row has ${same.map((f) => `${key(f)}=${primitive(rows[0][f])}`).join(', ')})\n`;
      filled = filled.filter((f) => !same.includes(f));
    }
  }
  return `${common}${[`${pad}${key(name)}[${rows.length}]{${filled.map(key).join(',')}}:`, ...rows.map((row) => `${pad}${INDENT}${filled.map((f) => primitive(row[f])).join(',')}`)].join('\n')}`;
}

export interface TableOptions {
  /** Indent level of the table. */
  depth?: number;
  /** From this many rows, a column with one value in every row is written once above the table instead of in each row. */
  hoistAfter?: number;
}

/** Whether TOON is on for the prompts that have a TOON form (`PIPELINE_TOON=1`). */
export function toonEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.PIPELINE_TOON?.trim() ?? '');
}

/** How many characters a TOON form saves over the JSON it replaces (0.6 = 60% saved). Negative when it is longer. */
export function savedRatio(json: string, toon: string): number {
  return json.length === 0 ? 0 : 1 - toon.length / json.length;
}

// ---- decoding ----------------------------------------------------------------------------------------------------------------

interface Line {
  depth: number;
  text: string;
}

interface Header {
  name: string;
  count?: number;
  fields?: string[];
  rest: string;
}

function fail(message: string): never {
  throw new Error(`Invalid TOON: ${message}`);
}

/** Reads a quoted string starting at `start` (the opening quote); returns it and the index after the closing quote. */
function readQuoted(text: string, start: number): [string, number] {
  let out = '';
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      const next = text[++i];
      const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };
      if (next === undefined || !(next in map)) fail(`bad escape in ${text}`);
      out += map[next];
    } else if (c === '"') {
      return [out, i + 1];
    } else {
      out += c;
    }
  }
  return fail(`unterminated string in ${text}`);
}

function parsePrimitive(token: string): Primitive {
  const t = token.trim();
  if (t.startsWith('"')) {
    const [value, end] = readQuoted(t, 0);
    if (end !== t.length) fail(`text after a closing quote in ${t}`);
    return value;
  }
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if (NUMERIC.test(t)) return Number(t);
  return t;
}

/** Splits on commas outside quotes. */
function splitRow(text: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quoted) {
      cell += c + (text[++i] ?? '');
    } else if (c === '"') {
      quoted = !quoted;
      cell += c;
    } else if (c === ',' && !quoted) {
      cells.push(cell);
      cell = '';
    } else {
      cell += c;
    }
  }
  if (quoted) fail(`unterminated string in ${text}`);
  cells.push(cell);
  return cells;
}

/** Parses `name[N]{a,b}: rest`, or undefined when the text is not a keyed entry. */
function parseHeader(text: string): Header | undefined {
  let i = 0;
  let name = '';
  if (text.startsWith('"')) {
    const [value, end] = readQuoted(text, 0);
    name = value;
    i = end;
  } else {
    while (i < text.length && text[i] !== '[' && text[i] !== ':') i++;
    name = text.slice(0, i);
  }
  let count: number | undefined;
  let fields: string[] | undefined;
  if (text[i] === '[') {
    const close = text.indexOf(']', i);
    if (close < 0 || !/^\d+$/.test(text.slice(i + 1, close))) return undefined;
    count = Number(text.slice(i + 1, close));
    i = close + 1;
    if (text[i] === '{') {
      const end = text.indexOf('}', i);
      if (end < 0) return undefined;
      fields = splitRow(text.slice(i + 1, end)).map((f) => String(parsePrimitive(f)));
      i = end + 1;
    }
  }
  if (text[i] !== ':') return undefined;
  return { name, count, fields, rest: text.slice(i + 1).trim() };
}

function readLines(source: string): Line[] {
  const lines: Line[] = [];
  for (const raw of source.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const spaces = raw.length - raw.trimStart().length;
    if (spaces % INDENT.length) fail(`indent of ${spaces} spaces is not a multiple of ${INDENT.length}: ${raw}`);
    lines.push({ depth: spaces / INDENT.length, text: raw.trim() });
  }
  return lines;
}

class Reader {
  private at = 0;
  constructor(private readonly lines: Line[]) {}

  done(): boolean {
    return this.at >= this.lines.length;
  }

  peek(): Line | undefined {
    return this.lines[this.at];
  }

  next(): Line {
    const line = this.lines[this.at++];
    if (!line) fail('unexpected end of input');
    return line;
  }

  /** Parses the value a header describes, consuming its child lines (which sit at `depth + 1`). */
  value(header: Header, depth: number): ToonValue {
    const { count, fields, rest } = header;
    if (count === undefined) {
      if (rest) return parsePrimitive(rest);
      const object: { [key: string]: ToonValue } = {};
      this.entries(depth + 1, object);
      return object;
    }
    if (fields) {
      const rows: ToonValue[] = [];
      for (let n = 0; n < count; n++) {
        const line = this.next();
        if (line.depth !== depth + 1) fail(`expected ${count} rows, row ${n + 1} is misplaced: ${line.text}`);
        const cells = splitRow(line.text);
        if (cells.length !== fields.length) fail(`row "${line.text}" has ${cells.length} values for ${fields.length} columns`);
        rows.push(Object.fromEntries(fields.map((f, i) => [f, parsePrimitive(cells[i])])));
      }
      return rows;
    }
    if (rest) {
      const items = splitRow(rest).map(parsePrimitive);
      if (items.length !== count) fail(`expected ${count} values, found ${items.length}: ${rest}`);
      return items;
    }
    const items: ToonValue[] = [];
    for (let n = 0; n < count; n++) {
      const line = this.next();
      if (line.depth !== depth + 1 || !(line.text === '-' || line.text.startsWith('- '))) fail(`expected a "- " item: ${line.text}`);
      const body = line.text.slice(1).trim();
      if (!body) {
        items.push({});
        continue;
      }
      const inner = parseHeader(body);
      if (!inner) {
        items.push(parsePrimitive(body));
        continue;
      }
      if (inner.name === '' && inner.count !== undefined) {
        items.push(this.value(inner, depth + 1));
        continue;
      }
      // An object item: its first field is on the hyphen line, the rest sit one level in
      const object: { [key: string]: ToonValue } = { [inner.name]: this.value(inner, depth + 1) };
      this.entries(depth + 2, object);
      items.push(object);
    }
    return items;
  }

  entries(depth: number, into: { [key: string]: ToonValue }): void {
    for (let line = this.peek(); line && line.depth >= depth; line = this.peek()) {
      if (line.depth > depth) fail(`unexpected indent: ${line.text}`);
      const header = parseHeader(line.text);
      if (!header || header.name === '') fail(`expected "key: value": ${line.text}`);
      this.next();
      into[header.name] = this.value(header, depth);
    }
  }
}

/** Decodes TOON text written by `encode`. Throws when the text is not valid. */
export function decode(source: string): ToonValue {
  const lines = readLines(source);
  if (!lines.length) fail('empty input');
  const reader = new Reader(lines);
  const first = lines[0];
  const header = parseHeader(first.text);
  let result: ToonValue;
  if (header && header.name === '' && header.count !== undefined) {
    reader.next();
    result = reader.value(header, 0);
  } else if (lines.length === 1 && !header) {
    reader.next();
    result = parsePrimitive(first.text);
  } else {
    const object: { [key: string]: ToonValue } = {};
    reader.entries(0, object);
    result = object;
  }
  if (!reader.done()) fail(`unexpected content: ${reader.peek()?.text}`);
  return result;
}

/** What a model is told once when a tool or brief hands it TOON. */
export const TOON_NOTE = 'TOON: `[n]{columns}:` or `name[n]{columns}:` then one comma-separated row per item (values with a comma are quoted).';

/**
 * `value` as TOON, but only when that beats its JSON by more than `margin` characters (the cost of explaining the format), so
 * a short list is left as JSON instead of being made longer. Undefined when TOON is off, not worth it, or cannot be written.
 */
export function toonIfSmaller(value: ToonValue, margin: number = TOON_NOTE.length, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!toonEnabled(env)) return undefined;
  try {
    const toon = encode(value);
    return JSON.stringify(value).length - toon.length > margin ? toon : undefined;
  } catch {
    return undefined;
  }
}
