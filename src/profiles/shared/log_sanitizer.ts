/**
 * CWE-532 Mitigation: Information Exposure Through Log Files & Telemetry Payloads.
 * Sanitizes and redacts authorization tokens, JWTs, API secrets, database connection passwords,
 * and sensitive credentials before diagnostic logs are persisted to databases or streamed to clients.
 */

const REDACTED_MARKER = '[REDACTED]';

/**
 * One pass over a key instead of nineteen. The compound names (session_token, db_password, client_secret, webhook_secret,
 * secret_key ...) all contain `token`, `password` or `secret`, so those three cover them.
 */
const SENSITIVE_KEY_PATTERN = /authorization|bearer|token|password|secret|credential|api_?key|private_?key|jwt|connection_?string|passphrase/i;

const dynamicExactSecrets = new Set<string>();

/**
 * Registers exact-match sensitive secret strings (e.g. from process.env, tokens, database passwords)
 * to ensure they are strictly redacted from logs even if they don't match known regex prefixes.
 */
export function registerDynamicSecret(secret: string | undefined): void {
  if (secret && typeof secret === 'string') {
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      dynamicExactSecrets.add(trimmed);
    }
  }
}

export function registerDynamicSecretsFromEnv(env: Record<string, string | undefined> = (typeof globalThis !== 'undefined' && (globalThis as Record<string, any>)['process']?.env ? (globalThis as Record<string, any>)['process'].env : {})): void {
  const sensitiveVarPattern = /(token|secret|key|password|credential|private|auth|database_url)/i;
  for (const [key, value] of Object.entries(env)) {
    if (value && typeof value === 'string' && sensitiveVarPattern.test(key)) {
      registerDynamicSecret(value);
    }
  }
}

/** Clear dynamic registered secrets (useful in tests) */
export function clearDynamicSecrets(): void {
  dynamicExactSecrets.clear();
}

/** Snapshot of currently registered dynamic secrets (used by worker-thread offload). */
export function getDynamicSecretsSnapshot(): string[] {
  return [...dynamicExactSecrets];
}

/**
 * Numeric usage metrics such as `tokenCount` or `estimatedTokenCost` contain the word
 * "token" but are not credentials. They are exempt from key-based redaction, but only
 * when the value is a number, so a real secret stored under a similar key is still hidden.
 */
const METRIC_KEY_PATTERN =
  /token.*(count|cost|usage|limit|budget|total|ms\b|s\b)|(count|cost|usage|limit|budget|total|prompt|completion|candidates|first).*token/i;

const JWT_REGEX = /eyJ[a-zA-Z0-9_-]{5,}\.eyJ[a-zA-Z0-9_-]{5,}(\.[a-zA-Z0-9_-]{5,})?/g;

export const SECRET_VALUE_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /\bsk-[A-Za-z0-9_-]{16,}/g, replacement: 'sk-[REDACTED_KEY]' }, // OpenAI, DeepSeek, Anthropic
  { regex: /\bAIza[0-9A-Za-z_-]{30,}/g, replacement: 'AIza[REDACTED_KEY]' }, // Google / Gemini
  { regex: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: 'gh_[REDACTED_KEY]' }, // GitHub
  { regex: /\bAKIA[0-9A-Z]{16}\b/g, replacement: 'AKIA[REDACTED_KEY]' }, // AWS access key id
  { regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, replacement: 'xox-[REDACTED_KEY]' }, // Slack
  {
    regex: /(postgres|mysql|mongodb|redis|amqp|mssql):\/\/([^:]+):([^@]+)@/gi,
    replacement: '$1://$2:[REDACTED_PASSWORD]@',
  }, // Database connection URIs
  {
    regex: /-----BEGIN\s+[A-Z\s]+PRIVATE\s+KEY-----[\s\S]*?-----END\s+[A-Z\s]+PRIVATE\s+KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
];

export interface SanitizationOptions {
  readonly redactionMarker?: string;
  readonly preserveMetrics?: boolean;
}

export interface SanitizedTelemetryLog {
  readonly timestamp: string;
  readonly level: 'info' | 'warn' | 'error' | 'audit';
  readonly message: string;
  readonly metadata?: Record<string, unknown>;
}

/**
 * CWE-532 Mitigation: Pure recursive deep-clone sanitizer.
 * Strips authorization tokens, JWTs, API keys, and private credentials
 * while preserving operational metrics (such as tokenCount and estimatedTokenCost).
 * Protects against infinite loops from circular references using a WeakSet.
 */
export function redactCwe532Secrets<T>(
  payload: T,
  options?: SanitizationOptions,
  seen: WeakSet<object> = new WeakSet()
): T {
  const marker = options?.redactionMarker ?? REDACTED_MARKER;
  const preserveMetrics = options?.preserveMetrics ?? true;

  if (payload === null || payload === undefined) {
    return payload;
  }

  if (typeof payload === 'string') {
    let sanitized: string = payload;
    for (const secret of dynamicExactSecrets) {
      if (sanitized.includes(secret)) {
        sanitized = sanitized.split(secret).join('[REDACTED_SECRET]');
      }
    }
    sanitized = sanitized.replace(JWT_REGEX, 'eyJ...[REDACTED_JWT]');
    sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]');
    sanitized = sanitized.replace(/Basic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED_BASIC_AUTH]');
    for (const { regex, replacement } of SECRET_VALUE_PATTERNS) {
      sanitized = sanitized.replace(regex, replacement);
    }
    return sanitized as unknown as T;
  }

  if (typeof payload === 'object') {
    if (seen.has(payload as object)) {
      return '[CIRCULAR]' as unknown as T;
    }
    seen.add(payload as object);

    if (Array.isArray(payload)) {
      return payload.map((item) => redactCwe532Secrets(item, options, seen)) as unknown as T;
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (preserveMetrics && (typeof value === 'number' || value === undefined) && METRIC_KEY_PATTERN.test(key)) {
        result[key] = value;
      } else if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = marker;
      } else {
        result[key] = redactCwe532Secrets(value, options, seen);
      }
    }
    return result as T;
  }

  return payload;
}

export const sanitizeTelemetryPayload = redactCwe532Secrets;

/**
 * SOC 2 Audit Trail Sanitizer:
 * Redacts CWE-532 secrets from telemetry payloads and audit event envelopes
 * before database persistence or telemetry pipeline dispatch.
 */
export function redactAuditTrailSecrets<T>(payload: T, options?: SanitizationOptions): T {
  return redactCwe532Secrets(payload, options);
}

export const redactTelemetryPayloadForStorage = redactAuditTrailSecrets;

/**
 * Convenience utility for SOC 2 audit records ensuring both payload metadata
 * and nested event trees are strictly scrubbed of CWE-532 credentials prior to persistence.
 */
export function sanitizeAuditTrailRecord<T extends Record<string, any>>(record: T, options?: SanitizationOptions): T {
  return redactCwe532Secrets(record, options);
}

/**
 * Automated redaction utility for telemetry payloads before they hit the database.
 * Protects SOC 2 CC6.1 / CC6.8 compliance by preventing plaintext credential persistence.
 */
export function redactTelemetryPayloadBeforeDatabase<T>(payload: T, options?: SanitizationOptions): T {
  return redactCwe532Secrets(payload, options);
}

export const redactCwe532ForDatabase = redactTelemetryPayloadBeforeDatabase;

export function sanitizeLogValue(val: unknown): unknown {
  return redactCwe532Secrets(val);
}

export function createSanitizedLogEntry(
  level: 'info' | 'warn' | 'error' | 'audit',
  message: string,
  metadata?: Record<string, unknown>
): SanitizedTelemetryLog {
  return {
    timestamp: new Date().toISOString(),
    level,
    message: sanitizeLogValue(message) as string,
    metadata: metadata ? (sanitizeLogValue(metadata) as Record<string, unknown>) : undefined,
  };
}
