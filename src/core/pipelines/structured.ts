import { objectSlices, parseLooseJson } from '../utils/loose_json.js';

/**
 * Reply-format instructions, the JSON extractor and the bounded repair turn.
 *
 * Structured replies: a stage that names a `schema` gets JSON back instead of prose, checked before anything
 * downstream sees it.
 *
 * Why this is done in the prompt and not with the model's own structured-output mode: the agents that produce
 * deliverables also hold tools (read the workspace, recall memory), and a model cannot be forced into one output format
 * and keep calling tools in the same turn. So the agent works as usual and its final reply is parsed and validated here.
 * A reply that fails gets one more turn with the validation errors quoted back; a second failure is the stage's failure,
 * and the stage's `invalid` deliverable, if it has one, takes its place. (`fallback` is for a model that failed, and is
 * left alone: an outage must not quietly turn into a stock deliverable.)
 *
 * The engine knows nothing about what a schema describes. The host supplies them by name (`WorkflowHost.schemas`).
 */

/** A named shape the host knows how to check and describe. Zod schemas fit through `defineOutputSchema` (app/handoffs.ts). */
export interface OutputSchema {
  /** JSON Schema, shown to the agent so it knows what to produce. */
  jsonSchema: unknown;
  /** Checks a parsed reply; the issues are quoted back to the agent when it fails. */
  check(value: unknown): { ok: true; value: unknown } | { ok: false; issues: string[] };
}

/** How many times an invalid reply is sent back before the stage fails. */
export const STRUCTURED_REPAIRS = 1;

/** The part of a prompt that tells the agent how to answer. */
export function formatInstruction(schema: OutputSchema): string {
  return [
    '## Reply format',
    'Do your work with your tools as usual. Your FINAL reply must be exactly one JSON object, with no text before or after it and no code fence, matching this JSON Schema:',
    JSON.stringify(schema.jsonSchema, null, 2),
    'Put prose (markdown is fine) inside the string fields. Every required field must be present.',
  ].join('\n');
}

/** A rejected reply is quoted back up to this long: every turn starts a new session, so the agent has no memory of it. */
const QUOTED_REPLY_CHARS = 2500;
const REPAIR_PROMPT_MAX_CHARS = 6000;

/** What to say to an agent whose reply was rejected. */
export function repairInstruction(problems: string[], rejectedReply: string): string {
  const quoted = rejectedReply.length > QUOTED_REPLY_CHARS ? `${rejectedReply.slice(0, QUOTED_REPLY_CHARS)}\n... (cut)` : rejectedReply;
  return [
    'Your previous reply was rejected:',
    ...problems.map((p) => `- ${p}`),
    'The rejected reply was:',
    quoted,
    'Reply again with ONLY the corrected JSON object: no text before or after it and no code fence.',
  ].join('\n');
}

/**
 * The JSON object in a reply. Models wrap JSON in a code fence or a sentence often enough that refusing those would
 * fail runs over formatting; what is accepted is the whole reply, a fenced block, or a balanced `{ ... }` object
 * anywhere in the text. Each candidate is tried strictly first and then through `parseLooseJson`, which repairs the
 * common local-model mistakes (trailing commas, Python literals, single quotes, bad escapes) without another turn.
 */
export function extractJson(text: string): { ok: true; value: unknown } | { ok: false; problem: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, problem: 'The reply was empty.' };

  let lastError: string | undefined;
  const tryCandidate = (candidate: string, strict = false): { ok: true; value: unknown } | undefined => {
    if (strict) {
      try {
        return { ok: true, value: JSON.parse(candidate) };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        return undefined;
      }
    }
    const parsed = parseLooseJson(candidate);
    if (parsed.ok) return { ok: true, value: parsed.value };
    lastError = parsed.error;
    return undefined;
  };

  const strict = tryCandidate(trimmed, true);
  if (strict) return strict;

  const candidates: string[] = [];
  for (const block of fencedBlocks(trimmed)) {
    candidates.push(block, ...objectSlices(block));
  }
  candidates.push(...objectSlices(trimmed));
  const open = trimmed.indexOf('{');
  const close = trimmed.lastIndexOf('}');
  if (open !== -1 && close > open) candidates.push(trimmed.slice(open, close + 1));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const value = candidate.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const parsed = tryCandidate(value);
    if (parsed) return parsed;
  }

  const detail = candidates.length === 0 ? `no JSON object found (${lastError})` : lastError || 'no JSON value found';
  return { ok: false, problem: `The reply is not valid JSON (${detail}).` };
}

/** Bodies of triple-backtick fences, including a final fence left unclosed. */
function fencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const fence = /```([\s\S]*?)(?:```|$)/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) {
    if (match[0].length === 0) break;
    const body = stripFenceLanguage(match[1]);
    if (body) blocks.push(body);
  }
  return blocks;
}

function stripFenceLanguage(body: string): string {
  return body
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/^(?:jsonc?|json5|javascript|js|text|output)\b[ \t]*\r?\n?/i, '')
    .trim();
}

/** Parses and checks one reply; `problems` is what to tell the agent when it does not pass. */
export function readStructured(text: string, schema: OutputSchema): { ok: true; value: unknown } | { ok: false; problems: string[] } {
  const json = extractJson(text);
  if (!json.ok) return { ok: false, problems: [json.problem] };
  const checked = schema.check(json.value);
  return checked.ok ? checked : { ok: false, problems: checked.issues };
}

/** The agent answered, but never with a reply that passes the schema. A failing model or provider is not this error. */
export class StructuredReplyError extends Error {
  constructor(
    message: string,
    readonly problems: string[]
  ) {
    super(message);
    this.name = 'StructuredReplyError';
  }
}

export interface StructuredTurn {
  /** One agent turn: the prompt in, the reply text out. */
  ask(prompt: string): Promise<string>;
  /** Called when a reply was rejected and the agent is asked again. */
  onRepair?(problems: string[]): void | Promise<void>;
}

/**
 * Asks until the reply passes the schema or the repairs run out. Returns the checked value, or throws an error that says
 * what was wrong with the last reply.
 */
export async function askStructured(prompt: string, schema: OutputSchema, turn: StructuredTurn, where: string): Promise<unknown> {
  let next = `${prompt}\n\n${formatInstruction(schema)}`;
  let problems: string[] = [];
  for (let attempt = 0; attempt <= STRUCTURED_REPAIRS; attempt++) {
    const reply = await turn.ask(next);
    const read = readStructured(reply, schema);
    if (read.ok) return read.value;
    problems = read.problems;
    if (attempt < STRUCTURED_REPAIRS) {
      await turn.onRepair?.(problems);
      const boundedPrompt =
        prompt.length > REPAIR_PROMPT_MAX_CHARS
          ? `${prompt.slice(0, 4000)}\n\n[...middle omitted on schema repair for context budget...]\n\n${prompt.slice(-1500)}`
          : prompt;
      next = `${boundedPrompt}\n\n${formatInstruction(schema)}\n\n${repairInstruction(problems, reply)}`;
    }
  }
  throw new StructuredReplyError(`${where} did not produce a valid structured reply after ${STRUCTURED_REPAIRS + 1} attempts: ${problems.join(' ')}`, problems);
}
