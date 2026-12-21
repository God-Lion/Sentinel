import { describe, expect, it } from 'vitest';
import { redactCwe532Secrets, sanitizeLogValue } from '../src/profiles/shared/log_sanitizer.js';

// The key patterns were merged into one regex: every name the old list matched must still be hidden.
const SENSITIVE_KEYS = [
  'authorization', 'Authorization', 'bearer', 'token', 'password', 'secret', 'credential', 'credentials', 'apiKey', 'api_key', 'apikey',
  'privateKey', 'private_key', 'jwt', 'session_token', 'sessionToken', 'refresh_token', 'access_token', 'connection_string',
  'connectionString', 'passphrase', 'db_password', 'DB_PASSWORD', 'client_secret', 'secret_key', 'webhook_secret', 'auth_token',
];

describe('log sanitizer: key patterns', () => {
  it.each(SENSITIVE_KEYS)('hides the value under "%s"', (key) => {
    expect(sanitizeLogValue({ [key]: 'hunter2-value' })).toEqual({ [key]: '[REDACTED]' });
  });

  it('keeps ordinary keys and numeric token metrics', () => {
    expect(sanitizeLogValue({ title: 'hello', tokenCount: 12, estimatedTokenCost: 0.5, totalTokens: 9 })).toEqual({
      title: 'hello',
      tokenCount: 12,
      estimatedTokenCost: 0.5,
      totalTokens: 9,
    });
  });

  it('still hides a non-numeric value under a metric-looking key', () => {
    expect(sanitizeLogValue({ tokenCount: 'abc123' })).toEqual({ tokenCount: '[REDACTED]' });
  });

  it('keeps voice latency token timing metrics (numeric or undefined) while still hiding strings', () => {
    expect(
      sanitizeLogValue({
        t3_first_token_ms: 1797879890807,
        ttft_ms: 3405,
        auth_token: 'secret-value',
      })
    ).toEqual({
      t3_first_token_ms: 1797879890807,
      ttft_ms: 3405,
      auth_token: '[REDACTED]',
    });
    expect(sanitizeLogValue({ t3_first_token_ms: undefined })).toEqual({ t3_first_token_ms: undefined });
    expect(sanitizeLogValue({ t3_first_token_ms: 'not-a-timestamp' })).toEqual({ t3_first_token_ms: '[REDACTED]' });
  });

  it('honours a custom marker and walks arrays and nesting', () => {
    expect(redactCwe532Secrets({ a: [{ password: 'x' }] }, { redactionMarker: '***' })).toEqual({ a: [{ password: '***' }] });
  });

  it('marks a circular reference instead of looping', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    expect((sanitizeLogValue(a) as Record<string, unknown>).self).toBe('[CIRCULAR]');
  });
});

describe('log sanitizer: value patterns', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij';
  const cases: Array<[string, string, string]> = [
    ['a JWT', `token is ${jwt} ok`, 'token is eyJ...[REDACTED_JWT] ok'],
    ['a bearer header', 'Authorization: Bearer abc.def-123', 'Authorization: Bearer [REDACTED_TOKEN]'],
    ['lower-case bearer', 'bearer abc123', 'Bearer [REDACTED_TOKEN]'],
    ['basic auth', 'Basic dXNlcjpwYXNzd29yZA==', 'Basic [REDACTED_BASIC_AUTH]'],
    ['an sk- key', 'key sk-abcdefghijklmnopqrstu', 'key sk-[REDACTED_KEY]'],
    ['a Google key', `k=AIza${'a'.repeat(32)}`, 'k=AIza[REDACTED_KEY]'],
    ['a GitHub token', `t ghp_${'a'.repeat(24)}`, 't gh_[REDACTED_KEY]'],
    ['an AWS key id', 'id AKIAABCDEFGHIJKLMNOP end', 'id AKIA[REDACTED_KEY] end'],
    ['a Slack token', 'xoxb-1234567890-abcdef', 'xox-[REDACTED_KEY]'],
    ['a database URI', 'postgres://admin:s3cret@db.local/app', 'postgres://admin:[REDACTED_PASSWORD]@db.local/app'],
    ['a private key block', '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----', '[REDACTED_PRIVATE_KEY]'],
  ];

  it.each(cases)('redacts %s', (_name, input, expected) => {
    expect(sanitizeLogValue(input)).toBe(expected);
  });

  it('returns ordinary text untouched', () => {
    expect(sanitizeLogValue('run finished: ok (3 files changed)')).toBe('run finished: ok (3 files changed)');
  });
});
