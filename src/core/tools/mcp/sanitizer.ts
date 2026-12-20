/**
 * @license
 * Copyright 2026 Enterprise Agent Pipeline Architecture
 * SPDX-License-Identifier: Apache-2.0
 */

export const REDACTED_MARKER = '[REDACTED_SECRET]';

const SENSITIVE_KEY_REGEX = /token|key|secret|password|auth|credential/i;

const SENSITIVE_CLI_FLAGS = new Set([
  '--api-key',
  '--token',
  '--password',
  '--secret',
  '--auth',
  '--key',
]);

const SECRET_PATTERNS: RegExp[] = [
  /ghp_[A-Za-z0-9]{36}/g,
  /ctx7sk-[A-Za-z0-9_-]+/g,
  /AQ\.[A-Za-z0-9_-]+/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+/gi,
];

/**
 * Sanitizes any string by redacting known API keys, tokens, and authorization patterns.
 */
export function sanitizeString(val: string): string {
  if (!val || typeof val !== 'string') return val;
  let sanitized = val;

  // Specific regex replacements
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, `Bearer ${REDACTED_MARKER}`);
  sanitized = sanitized.replace(/ghp_[A-Za-z0-9]{36}/g, REDACTED_MARKER);
  sanitized = sanitized.replace(/ctx7sk-[A-Za-z0-9_-]+/g, REDACTED_MARKER);
  sanitized = sanitized.replace(/AQ\.[A-Za-z0-9_-]+/g, REDACTED_MARKER);
  sanitized = sanitized.replace(/sk-[A-Za-z0-9_-]{20,}/g, REDACTED_MARKER);

  // Redact header style value inside string if present, e.g. "X-Goog-Api-Key: something"
  sanitized = sanitized.replace(
    /(X-Goog-Api-Key|Authorization|Api-Key|Token|Secret):\s*([^\s,]+)/gi,
    `$1: ${REDACTED_MARKER}`
  );

  return sanitized;
}

export const sanitizeMcpCredentials = sanitizeString;

/**
 * Sanitizes CLI argument arrays, masking sensitive flags and inline secrets.
 */
export function sanitizeCliArgs(args?: string[]): string[] {
  if (!args || !Array.isArray(args)) return [];

  const sanitized: string[] = [];
  let maskNext = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (maskNext) {
      sanitized.push(REDACTED_MARKER);
      maskNext = false;
      continue;
    }

    // Check if current arg is a flag whose value is the next arg
    const lower = arg.toLowerCase();
    if (SENSITIVE_CLI_FLAGS.has(lower)) {
      sanitized.push(arg);
      maskNext = true;
      continue;
    }

    // Check if current arg is of form --api-key=value or --password=value
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const flagPart = arg.substring(0, eqIdx).toLowerCase();
      if (SENSITIVE_CLI_FLAGS.has(flagPart) || SENSITIVE_KEY_REGEX.test(flagPart)) {
        sanitized.push(`${arg.substring(0, eqIdx)}=${REDACTED_MARKER}`);
        continue;
      }
    }

    // General string pattern sanitization
    sanitized.push(sanitizeString(arg));
  }

  return sanitized;
}

/**
 * Sanitizes environment variable dictionaries according to CWE-532.
 */
export function sanitizeEnvRecord(env?: Record<string, string>): Record<string, string> {
  if (!env || typeof env !== 'object') return {};

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      sanitized[key] = REDACTED_MARKER;
    } else {
      sanitized[key] = sanitizeString(value);
    }
  }
  return sanitized;
}

/**
 * Sanitizes HTTP header records according to CWE-532.
 */
export function sanitizeHeaders(headers?: Record<string, string>): Record<string, string> {
  if (!headers || typeof headers !== 'object') return {};

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      sanitized[key] = REDACTED_MARKER;
    } else {
      sanitized[key] = sanitizeString(value);
    }
  }
  return sanitized;
}

/**
 * Sanitizes endpoint string (e.g. command or URL), redacting sensitive tokens or embedded passwords.
 */
export function sanitizeEndpoint(endpoint: string): string {
  if (!endpoint || typeof endpoint !== 'string') return '';
  return sanitizeString(stripControlAndBidiChars(endpoint));
}

// ASCII C0 controls (excluding \t \n \r when preserving newlines), DEL, C1 controls,
// Unicode bidirectional override/isolate controls, and zero-width invisible spoofers.
const CONTROL_AND_BIDI_INLINE_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\u061C\uFEFF]/g;
const CONTROL_AND_BIDI_MULTILINE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\u061C\uFEFF]/g;

/** Strips control characters and Unicode bidi/zero-width spoofing characters from untrusted strings. */
export function stripControlAndBidiChars(val: string, preserveNewlines = false): string {
  if (!val || typeof val !== 'string') return '';
  return val.replace(preserveNewlines ? CONTROL_AND_BIDI_MULTILINE_RE : CONTROL_AND_BIDI_INLINE_RE, '');
}

/** Sanitizes an untrusted tool title or description (control/bidi stripping, secret redaction, bounded length). */
export function sanitizeToolTitle(title: string, maxLen = 200): string {
  if (!title || typeof title !== 'string') return '';
  const cleaned = sanitizeString(stripControlAndBidiChars(title)).replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/** Sanitizes an untrusted tool location/path (strips control/bidi chars, normalizes separators, rejects null bytes). */
export function sanitizeToolLocation(location: string): string {
  if (!location || typeof location !== 'string') return '';
  if (location.includes('\0')) {
    throw new Error('Invalid tool location: null byte rejected');
  }
  return stripControlAndBidiChars(location).replace(/\\/g, '/').trim();
}

const DEFAULT_ALLOWED_URI_SCHEMES = new Set(['https:', 'http:']);

export interface SanitizedUriResult {
  ok: boolean;
  sanitized?: string;
  reason?: string;
}

/**
 * Validates and sanitizes an untrusted URI (e.g., MCP resource URI or elicitation URL).
 * Blocks dangerous schemes (`javascript:`, `data:`, `file:`, `vbscript:`), embedded credentials, and bidi/control chars.
 */
export function sanitizeUntrustedUri(
  uri: string,
  allowedSchemes: ReadonlySet<string> = DEFAULT_ALLOWED_URI_SCHEMES
): SanitizedUriResult {
  if (!uri || typeof uri !== 'string') {
    return { ok: false, reason: 'Empty URI' };
  }
  const stripped = stripControlAndBidiChars(uri).trim();
  if (!stripped) return { ok: false, reason: 'Empty URI after sanitization' };
  let parsed: URL;
  try {
    parsed = new URL(stripped);
  } catch {
    return { ok: false, reason: 'Malformed URI' };
  }
  if (!allowedSchemes.has(parsed.protocol.toLowerCase())) {
    return { ok: false, reason: `Disallowed URI scheme '${parsed.protocol}'` };
  }
  if (parsed.username || parsed.password) {
    parsed.username = '';
    parsed.password = '';
  }
  return { ok: true, sanitized: sanitizeString(parsed.toString()) };
}

const SECRET_ENV_KEY_RE =
  /(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|access[_-]?key|auth[_-]?key|session[_-]?key|signing[_-]?key|webhook[_-]?secret|client[_-]?secret|database[_-]?url|redis[_-]?url|conn(?:ection)?[_-]?str)/i;

const KNOWN_PROVIDER_SECRET_KEYS = new Set([
  'anthropic_api_key',
  'openai_api_key',
  'gemini_api_key',
  'google_api_key',
  'deepseek_api_key',
  'openrouter_api_key',
  'groq_api_key',
  'xai_api_key',
  'mistral_api_key',
  'github_token',
  'gh_token',
  'pipeline_gh_token',
  'pipeline_api_token',
  'composio_api_key',
  'aws_secret_access_key',
  'aws_session_token',
  'aws_access_key_id',
]);

/**
 * Strips provider/API secrets from child process environments (ACP, MCP, subagents) case-insensitively.
 * Keys listed in `allowlist` (matched case-insensitively) are preserved when explicitly required.
 */
export function omitEnvKeysCaseInsensitive(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  options: { extraOmit?: ReadonlyArray<string>; allowlist?: ReadonlyArray<string> } = {}
): Record<string, string> {
  const allowed = new Set((options.allowlist ?? []).map((k) => k.toLowerCase()));
  const extraOmit = new Set((options.extraOmit ?? []).map((k) => k.toLowerCase()));
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (extraOmit.has(lower)) continue;
    if (!allowed.has(lower) && (KNOWN_PROVIDER_SECRET_KEYS.has(lower) || SECRET_ENV_KEY_RE.test(key))) {
      continue;
    }
    out[key] = value;
  }
  return out;
}
