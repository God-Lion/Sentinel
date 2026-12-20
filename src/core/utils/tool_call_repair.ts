/**
 * Deterministic schema-first repair lane for malformed LLM tool-call arguments.
 *
 * Intercepts broken JSON emitted by local/small models (fenced blocks, truncated braces,
 * wrong key casing, stringified numbers/booleans) before burning a full agent turn.
 */
import { parseLooseJson } from './loose_json.js';

export interface ToolJsonSchema {
  type?: string;
  properties?: Record<string, { type?: string; description?: string }>;
  required?: string[];
}

export interface ToolCallRepairResult {
  ok: boolean;
  args: Record<string, unknown>;
  repaired: boolean;
  errors: string[];
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json|javascript|js)?\s*([\s\S]*?)```$/i.exec(trimmed);
  if (fenced) return fenced[1].trim();
  return trimmed;
}

function extractOuterObject(raw: string): string {
  const start = raw.indexOf('{');
  if (start === -1) return raw;
  const end = raw.lastIndexOf('}');
  if (end > start) return raw.slice(start, end + 1);
  // Truncated trailing braces: close open braces/brackets deterministically
  let slice = raw.slice(start);
  let openBraces = 0;
  let openBrackets = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') openBraces++;
    else if (ch === '}') openBraces = Math.max(0, openBraces - 1);
    else if (ch === '[') openBrackets++;
    else if (ch === ']') openBrackets = Math.max(0, openBrackets - 1);
  }
  if (inString) slice += '"';
  if (openBrackets > 0) slice += ']'.repeat(openBrackets);
  if (openBraces > 0) slice += '}'.repeat(openBraces);
  return slice;
}

const normalizeKey = (k: string): string => k.toLowerCase().replace(/[_-]/g, '');

function coerceScalar(value: unknown, expectedType: string | undefined): { value: unknown; changed: boolean } {
  if (!expectedType || value === null || value === undefined) return { value, changed: false };
  const t = expectedType.toLowerCase();
  if (t === 'integer' && typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return { value: n, changed: true };
    }
  }
  if (t === 'number' && typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return { value: n, changed: true };
    }
  }
  if (t === 'boolean' && typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return { value: true, changed: true };
    if (lower === 'false') return { value: false, changed: true };
  }
  if (t === 'string' && (typeof value === 'number' || typeof value === 'boolean')) {
    return { value: String(value), changed: true };
  }
  if (t === 'array' && !Array.isArray(value) && typeof value === 'string' && value.trim() !== '') {
    return { value: [value], changed: true };
  }
  return { value, changed: false };
}

function parseRawObject(rawArgs: string | Record<string, unknown> | undefined | null): {
  obj: Record<string, unknown> | null;
  repaired: boolean;
} {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { obj: { ...rawArgs }, repaired: false };
  }
  const trimmed = (typeof rawArgs === 'string' ? rawArgs : '{}').trim() || '{}';
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return { obj: direct as Record<string, unknown>, repaired: false };
    }
  } catch {
    // Fall through to deterministic repair
  }
  const cleaned = extractOuterObject(stripMarkdownFences(trimmed));
  const loose = parseLooseJson(cleaned);
  if (loose.ok && loose.value && typeof loose.value === 'object' && !Array.isArray(loose.value)) {
    return { obj: loose.value as Record<string, unknown>, repaired: true };
  }
  return { obj: null, repaired: false };
}

function normalizeAgainstProperties(
  obj: Record<string, unknown>,
  props: Record<string, { type?: string; description?: string }>
): { mapped: Record<string, unknown>; repaired: boolean } {
  const normalizedPropMap = new Map<string, string | null>();
  for (const propName of Object.keys(props)) {
    const norm = normalizeKey(propName);
    normalizedPropMap.set(norm, normalizedPropMap.has(norm) ? null : propName);
  }

  let repaired = false;
  const mapped: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    let targetKey = key;
    if (!(key in props)) {
      const canonical = normalizedPropMap.get(normalizeKey(key));
      if (canonical && !(canonical in obj)) {
        targetKey = canonical;
        repaired = true;
      }
    }
    const coerced = coerceScalar(val, props[targetKey]?.type);
    if (coerced.changed) repaired = true;
    mapped[targetKey] = coerced.value;
  }
  return { mapped, repaired };
}

function findMissingRequired(obj: Record<string, unknown>, required: string[] | undefined): string[] {
  if (!Array.isArray(required)) return [];
  const errors: string[] = [];
  for (const reqKey of required) {
    const val = obj[reqKey];
    if (val === undefined || val === null || val === '') {
      errors.push(`Missing required parameter '${reqKey}'`);
    }
  }
  return errors;
}

/**
 * Parses, repairs, and schema-validates a tool call's arguments deterministically.
 */
export function repairToolCallArgs(
  rawArgs: string | Record<string, unknown> | undefined | null,
  schema?: ToolJsonSchema
): ToolCallRepairResult {
  const parsed = parseRawObject(rawArgs);
  if (!parsed.obj) {
    return {
      ok: false,
      args: {},
      repaired: false,
      errors: ['Tool arguments could not be parsed as a JSON object'],
    };
  }

  let obj = parsed.obj;
  let repaired = parsed.repaired;
  if (schema?.properties && typeof schema.properties === 'object') {
    const norm = normalizeAgainstProperties(obj, schema.properties);
    obj = norm.mapped;
    repaired = repaired || norm.repaired;
  }

  const errors = findMissingRequired(obj, schema?.required);
  return {
    ok: errors.length === 0,
    args: obj,
    repaired,
    errors,
  };
}
