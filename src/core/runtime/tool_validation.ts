/**
 * Strict Zod validation + bounded single-shot deterministic repair for LLM tool calls.
 *
 * Intercepts malformed local-SLM tool payloads (truncated JSON, wrong alias keys like
 * `path` / `file_path` / `body`, stringified scalars) BEFORE tool execution or turn retry.
 */
import { z } from 'zod';
import { repairToolCallArgs, type ToolJsonSchema } from '../utils/tool_call_repair.js';

export interface ToolValidationSuccess {
  ok: true;
  data: Record<string, unknown>;
  repaired: boolean;
}

export interface ToolValidationFailure {
  ok: false;
  errorCode: 'MODEL_FORMAT_ERROR';
  errors: string[];
  repairedAttempted: boolean;
}

export type ToolValidationResult = ToolValidationSuccess | ToolValidationFailure;

// Strip ASCII control characters (except nothing in file paths) and Unicode bidi/zero-width spoofers
const PATH_CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\u061C\uFEFF]/g;

export const WriteWorkspaceFileStrictSchema = z.object({
  filePath: z
    .string({
      error: 'Missing required "filePath" parameter (emit "filePath" FIRST before "content")',
    })
    .refine((s) => !s.includes('\0'), {
      message: 'Missing or invalid required "filePath" parameter (null byte rejected)',
    })
    .transform((s) => s.replace(PATH_CONTROL_AND_BIDI_RE, '').trim())
    .refine((s) => s.length > 0, {
      message: 'Missing required "filePath" parameter (emit "filePath" FIRST before "content")',
    }),
  content: z.string({
    error: 'Missing required "content" string parameter',
  }),
});

const WRITE_FILE_PATH_ALIASES = ['filePath', 'path', 'file_path', 'filepath', 'targetPath', 'target_path', 'filename'];
const WRITE_FILE_CONTENT_ALIASES = ['content', 'body', 'code', 'text', 'data', 'contents'];

function pickAlias(obj: Record<string, unknown>, aliases: string[]): { key: string; value: unknown } | undefined {
  for (const key of aliases) {
    if (key in obj && obj[key] !== undefined && obj[key] !== null) {
      return { key, value: obj[key] };
    }
  }
  return undefined;
}

function applyToolAliases(
  toolName: string,
  obj: Record<string, unknown>
): { mapped: Record<string, unknown>; repaired: boolean } {
  if (toolName !== 'write_workspace_file') {
    return { mapped: obj, repaired: false };
  }
  let repaired = false;
  const mapped: Record<string, unknown> = { ...obj };

  if (typeof mapped.filePath !== 'string' || !mapped.filePath.trim()) {
    const foundPath = pickAlias(mapped, WRITE_FILE_PATH_ALIASES);
    if (foundPath && typeof foundPath.value === 'string' && foundPath.value.trim()) {
      mapped.filePath = foundPath.value.trim();
      if (foundPath.key !== 'filePath') repaired = true;
    }
  }

  if (typeof mapped.content !== 'string') {
    const foundContent = pickAlias(mapped, WRITE_FILE_CONTENT_ALIASES);
    if (foundContent && typeof foundContent.value === 'string') {
      mapped.content = foundContent.value;
      if (foundContent.key !== 'content') repaired = true;
    }
  }

  return { mapped, repaired };
}

function inferSchemaFromZod(zodSchema: unknown): ToolJsonSchema | undefined {
  const shape = (zodSchema as any)?.shape ?? (zodSchema as any)?._def?.shape;
  const resolvedShape = typeof shape === 'function' ? shape() : shape;
  if (!resolvedShape || typeof resolvedShape !== 'object') return undefined;

  const properties: Record<string, { type?: string }> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries<any>(resolvedShape)) {
    const def = field?._zod?.def ?? field?._def;
    const typeName = String(def?.type ?? def?.typeName ?? '').toLowerCase();
    const isOptional = typeName.includes('optional') || typeName.includes('default');
    const innerDef = def?.innerType?._zod?.def ?? def?.innerType?._def ?? def;
    const innerType = String(innerDef?.type ?? innerDef?.typeName ?? '').toLowerCase();

    if (innerType.includes('string')) properties[key] = { type: 'string' };
    else if (innerType.includes('number') || innerType.includes('int')) properties[key] = { type: 'number' };
    else if (innerType.includes('boolean')) properties[key] = { type: 'boolean' };
    else if (innerType.includes('array')) properties[key] = { type: 'array' };
    else properties[key] = {};

    if (!isOptional) required.push(key);
  }
  return { type: 'object', properties, required };
}

function formatZodIssues(err: z.ZodError): string[] {
  return err.issues.map((issue) => {
    const pathLabel = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    return `${pathLabel}${issue.message}`;
  });
}

function validateWithSchema(
  candidate: Record<string, unknown>,
  schema: z.ZodTypeAny
): { ok: true; data: Record<string, unknown> } | { ok: false; errors: string[] } {
  const parsed = schema.safeParse(candidate);
  if (parsed.success) {
    return {
      ok: true,
      data: (parsed.data && typeof parsed.data === 'object' ? parsed.data : candidate) as Record<string, unknown>,
    };
  }
  return { ok: false, errors: formatZodIssues(parsed.error) };
}

/**
 * Validates tool input against a strict Zod schema with at most ONE deterministic repair pass.
 * Never mutates external state or burns an extra LLM turn on unrecoverable truncation.
 */
export function repairAndValidateToolInput(
  toolName: string,
  rawInput: unknown,
  zodSchema?: z.ZodTypeAny
): ToolValidationResult {
  const effectiveSchema =
    toolName === 'write_workspace_file' ? WriteWorkspaceFileStrictSchema : zodSchema;

  // Step 1: Parse raw string payloads or shallow-clone object inputs
  let candidate: Record<string, unknown> | null = null;
  let repaired = false;

  if (typeof rawInput === 'string') {
    const repair = repairToolCallArgs(rawInput, inferSchemaFromZod(effectiveSchema));
    if (!repair.ok && Object.keys(repair.args).length === 0) {
      return { ok: false, errorCode: 'MODEL_FORMAT_ERROR', errors: repair.errors, repairedAttempted: true };
    }
    candidate = repair.args;
    repaired = true;
  } else if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    candidate = { ...(rawInput as Record<string, unknown>) };
  } else if (rawInput === undefined || rawInput === null) {
    candidate = {};
  } else {
    return {
      ok: false,
      errorCode: 'MODEL_FORMAT_ERROR',
      errors: ['Tool input must be a JSON object'],
      repairedAttempted: true,
    };
  }

  // Step 2: Apply deterministic tool-specific alias normalization
  const aliased = applyToolAliases(toolName, candidate);
  candidate = aliased.mapped;
  repaired = repaired || aliased.repaired;

  if (!effectiveSchema || typeof effectiveSchema.safeParse !== 'function') {
    return { ok: true, data: candidate, repaired };
  }

  // Step 3: Direct strict Zod validation
  const firstPass = validateWithSchema(candidate, effectiveSchema);
  if (firstPass.ok) {
    return { ok: true, data: firstPass.data, repaired };
  }

  // Step 4: Bounded single-shot deterministic repair (casing/scalar coercion) + re-validate once
  const inferred = inferSchemaFromZod(effectiveSchema);
  const repairPass = repairToolCallArgs(candidate, inferred);
  const reAliased = applyToolAliases(toolName, repairPass.args);
  const secondPass = validateWithSchema(reAliased.mapped, effectiveSchema);
  if (secondPass.ok) {
    return { ok: true, data: secondPass.data, repaired: true };
  }

  return {
    ok: false,
    errorCode: 'MODEL_FORMAT_ERROR',
    errors: secondPass.errors.length > 0 ? secondPass.errors : firstPass.errors,
    repairedAttempted: true,
  };
}
