import { describe, it, expect } from 'vitest';
import {
  validateCryptographicJitCredentials,
  serializeJitPayload,
  computeHmacSignature,
  MAX_ALLOWED_JIT_TTL_MS,
  JitCredentialPayload,
} from '../src/core/security/jitCredentials.js';

describe('Cryptographic Zero Standing Privilege (ZSP) JIT Validator', () => {
  const secretKey = 'super-secret-enterprise-signing-key-999';

  function createValidCredential(overrides: Partial<JitCredentialPayload> = {}): JitCredentialPayload {
    const now = Date.now();
    const base: Omit<JitCredentialPayload, 'signature'> = {
      tokenId: 'jit-token-uuid-1234',
      subject: 'operator@serafort.internal',
      scopes: ['read:workspace', 'write:workspace'],
      issuedAt: now - 1000,
      expiresAt: now + 120_000, // 2 minutes (<= 300s)
      ...overrides,
    };
    const signature = computeHmacSignature(serializeJitPayload(base), secretKey);
    return { ...base, signature, ...overrides };
  }

  it('validates a properly signed, non-expired JIT credential with matching scope', async () => {
    const cred = createValidCredential();
    const res = await validateCryptographicJitCredentials(cred, {
      requiredScope: 'read:workspace',
      signingSecret: secretKey,
    });

    expect(res.valid).toBe(true);
    expect(res.remainingTtlMs).toBeGreaterThan(0);
  });

  it('fails closed when credential TTL exceeds the 300s policy limit', async () => {
    const now = Date.now();
    const cred = createValidCredential({
      issuedAt: now,
      expiresAt: now + 350_000, // 350 seconds > 300s
    });
    // recompute signature
    cred.signature = computeHmacSignature(serializeJitPayload(cred), secretKey);

    const res = await validateCryptographicJitCredentials(cred, {
      requiredScope: 'read:workspace',
      signingSecret: secretKey,
    });

    expect(res.valid).toBe(false);
    expect(res.errorCode).toBe('ERR_TTL_EXCEEDS_POLICY');
    expect(res.reason).toContain('violates policy');
  });

  it('fails closed when credential is past its expiresAt timestamp', async () => {
    const now = Date.now();
    const cred = createValidCredential({
      issuedAt: now - 200_000,
      expiresAt: now - 10_000, // expired 10s ago
    });
    cred.signature = computeHmacSignature(serializeJitPayload(cred), secretKey);

    const res = await validateCryptographicJitCredentials(cred, {
      requiredScope: 'read:workspace',
      signingSecret: secretKey,
    });

    expect(res.valid).toBe(false);
    expect(res.errorCode).toBe('ERR_TOKEN_EXPIRED');
  });

  it('fails closed when required scope is not authorized', async () => {
    const cred = createValidCredential({
      scopes: ['read:logs'],
    });
    cred.signature = computeHmacSignature(serializeJitPayload(cred), secretKey);

    const res = await validateCryptographicJitCredentials(cred, {
      requiredScope: 'write:production_db',
      signingSecret: secretKey,
    });

    expect(res.valid).toBe(false);
    expect(res.errorCode).toBe('ERR_INSUFFICIENT_SCOPE');
  });

  it('fails closed on forged or tampered signature', async () => {
    const cred = createValidCredential();
    cred.signature = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

    const res = await validateCryptographicJitCredentials(cred, {
      requiredScope: 'read:workspace',
      signingSecret: secretKey,
    });

    expect(res.valid).toBe(false);
    expect(res.errorCode).toBe('ERR_INVALID_SIGNATURE');
  });
});
