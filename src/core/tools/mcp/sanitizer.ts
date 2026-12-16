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
  return sanitizeString(endpoint);
}
