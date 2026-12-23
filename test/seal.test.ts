import { describe, it, expect, beforeEach } from 'vitest';
import { sealContext, verifySeal, SEAL_VERSION, contextSecretFromEnv } from '../src/core/a2a/seal.js';
import { createContext, type A2AContext } from '../src/core/a2a/types.js';

const SECRET = 'seal-test-secret-98765';

describe('A2A Context Seal - Tenant + Constraints Binding', () => {
  beforeEach(() => {
    process.env.PIPELINE_A2A_CONTEXT_SECRET = SECRET;
  });

  it('verifies a freshly sealed context', () => {
    const ctx = createContext({
      principal: { id: 'owner', roles: ['owner'], attributes: { department: 'engineering' } },
      constraints: { classification: 'internal', require_approval: true },
    });
    const sealed = sealContext(ctx, SECRET);
    expect(verifySeal(sealed, SECRET)).toBe(true);
  });

  it('binds tenant_id in the seal: different tenant fails verification', () => {
    const base = createContext({
      tenant_id: 'tenant-alpha',
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'internal' },
    });
    const sealedAlpha = sealContext(base, SECRET);

    // Same context + same seal verifies
    expect(verifySeal(sealedAlpha, SECRET)).toBe(true);

    // Tamper the tenant_id on the sealed copy: verification uses the tampered context
    const tampered = { ...sealedAlpha, tenant_id: 'tenant-beta' };
    expect(verifySeal(tampered, SECRET)).toBe(false);
  });

  it('binds constraints in the seal: downgrading classification fails', () => {
    const base = createContext({
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'confidential', require_approval: true },
    });
    const sealed = sealContext(base, SECRET);
    expect(verifySeal(sealed, SECRET)).toBe(true);

    // Tamper: downgrade classification from confidential to public
    const tampered = { ...sealed, constraints: { ...sealed.constraints, classification: 'public' } };
    expect(verifySeal(tampered, SECRET)).toBe(false);

    // Tamper: remove require_approval
    const tampered2 = { ...sealed, constraints: { ...sealed.constraints, require_approval: false } };
    expect(verifySeal(tampered2, SECRET)).toBe(false);
  });

  it('binds principal roles in the seal: swapping roles fails', () => {
    const base = createContext({
      principal: { id: 'owner', roles: ['owner'], attributes: {} },
      constraints: { classification: 'internal' },
    });
    const sealed = sealContext(base, SECRET);

    const tampered = { ...sealed, principal: { ...sealed.principal, roles: ['guest'] } };
    expect(verifySeal(tampered, SECRET)).toBe(false);
  });

  it('binds trace_id in the seal: replaying under a different trace fails', () => {
    const base = createContext({
      trace_id: 'tr_aaaaaaaaaaaaaaaa',
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'internal' },
    });
    const sealed = sealContext(base, SECRET);

    const tampered = { ...sealed, trace_id: 'tr_bbbbbbbbbbbbbbbb' };
    expect(verifySeal(tampered, SECRET)).toBe(false);
  });

  it('rejects a context with no seal', () => {
    const ctx = createContext({
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'internal' },
    });
    expect(verifySeal(ctx, SECRET)).toBe(false);
  });

  it('rejects a context sealed with a different secret', () => {
    const ctx = createContext({
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'internal' },
    });
    const sealed = sealContext(ctx, 'wrong-secret');
    expect(verifySeal(sealed, SECRET)).toBe(false);
  });

  it('rejects an empty string seal', () => {
    const ctx = createContext({
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'internal' },
    });
    expect(verifySeal({ ...ctx, seal: '' }, SECRET)).toBe(false);
  });

  it('uses SEAL_VERSION 2', () => {
    expect(SEAL_VERSION).toBe(2);
  });

  it('produces a non-empty hex seal', () => {
    const ctx = createContext({
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'internal' },
    });
    const sealed = sealContext(ctx, SECRET);
    expect(sealed.seal).toMatch(/^[0-9a-f]{64}$/);
  });

  it('binds idempotency_key in the seal: changing it fails verification', () => {
    const base = createContext({
      principal: { id: 'owner', roles: ['owner'] },
      constraints: { classification: 'internal' },
      idempotency_key: 'idem-original',
    });
    const sealed = sealContext(base, SECRET);
    expect(verifySeal(sealed, SECRET)).toBe(true);

    // Tamper: change the idempotency key
    const tampered = { ...sealed, idempotency_key: 'idem-tampered' };
    expect(verifySeal(tampered, SECRET)).toBe(false);
  });

  it('contextSecretFromEnv returns the env value when set', () => {
    expect(contextSecretFromEnv(process.env)).toBe(SECRET);
  });

  it('contextSecretFromEnv falls back to random when env is unset', () => {
    delete process.env.PIPELINE_A2A_CONTEXT_SECRET;
    const a = contextSecretFromEnv(process.env);
    const b = contextSecretFromEnv(process.env);
    expect(a).toBeDefined();
    expect(typeof a).toBe('string');
    expect(a.length).toBeGreaterThan(0);
    // Restore
    process.env.PIPELINE_A2A_CONTEXT_SECRET = SECRET;
  });

  it('contextSecretFromEnv fails closed in production when the secret is missing', () => {
    const env = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
    expect(() => contextSecretFromEnv(env)).toThrow(/PIPELINE_A2A_CONTEXT_SECRET/);
    expect(() => contextSecretFromEnv({ ...env, PIPELINE_A2A_CONTEXT_SECRET: '  ' })).toThrow(/PIPELINE_A2A_CONTEXT_SECRET/);
    expect(() => contextSecretFromEnv({ ...env, PIPELINE_A2A_CONTEXT_SECRET: 'fixed' })).toThrow(/at least 16/);
    expect(contextSecretFromEnv({ ...env, PIPELINE_A2A_CONTEXT_SECRET: 'fixed-secret-16chars' })).toBe('fixed-secret-16chars');
  });
});
