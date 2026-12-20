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

/**
 * Parses, repairs, and schema-validates a tool call's arguments deterministically.
 */
export function repairToolCallArgs(
  rawArgs: string | Record<string, unknown> | undefined | null,
  schema?: ToolJsonSchema
): ToolCallRepairResult {
  let obj: Record<string, unknown> | null = null;
  let repaired = false;

  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = { ...rawArgs };
  } else {
    const rawText = typeof rawArgs === 'string' ? rawArgs : '{}';
    const trimmed = rawText.trim() || '{}';
    try {
      const direct = JSON.parse(trimmed);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
        obj = direct as Record<string, unknown>;
      }
    } catch {
      // Fall through to deterministic repair
    }

    if (!obj) {
      const cleaned = extractOuterObject(stripMarkdownFences(trimmed));
      const loose = parseLooseJson(cleaned);
      if (loose.ok && loose.value && typeof loose.value === 'object' && !Array.isArray(loose.value)) {
        obj = loose.value as Record<string, unknown>;
        repaired = true;
      }
    }
  }

  if (!obj) {
    return {
      ok: false,
      args: {},
      repaired: false,
      errors: ['Tool arguments could not be parsed as a JSON object'],
    };
  }

  const errors: string[] = [];
  const props = schema?.properties;
  if (props && typeof props === 'object') {
    const normalizedPropMap = new Map<string, string | null>();
    for (const propName of Object.keys(props)) {
      const norm = normalizeKey(propName);
      // Refuse ambiguous alias mapping if two properties collapse to the same normalized key
      normalizedPropMap.set(norm, normalizedPropMap.has(norm) ? null : propName);
    }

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
      const propSchema = props[targetKey];
      const coerced = coerceScalar(val, propSchema?.type);
      if (coerced.changed) repaired = true;
      mapped[targetKey] = coerced.value;
    }
    obj = mapped;
  }

  if (Array.isArray(schema?.required)) {
    for (const reqKey of schema.required) {
      const val = obj[reqKey];
      if (val === undefined || val === null || val === '') {
        errors.push(`Missing required parameter '${reqKey}'`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    args: obj,
    repaired,
    errors,
  };
}
