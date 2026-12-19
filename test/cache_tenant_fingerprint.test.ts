import { describe, it, expect } from 'vitest';
import { contextFingerprint } from '../src/core/a2a/cache.js';
import type { A2ATaskMessage, A2AContext } from '../src/core/a2a/types.js';
import { sealContext } from '../src/core/a2a/seal.js';

const SECRET = 'cache-fingerprint-test-secret';

function makeTask(overrides: Partial<A2ATaskMessage> = {}): A2ATaskMessage {
  const trace_id = 'tr_cache_test_0001';
  const context: A2AContext = sealContext(
    {
      trace_id,
      tenant_id: 'tenant-alpha',
      principal: { id: 'owner', roles: ['owner'], attributes: {} },
      constraints: { classification: 'internal', forbidden_actions: [], require_approval: false },
      hop_index: 0,
    },
    SECRET
  );
  return {
    kind: 'task',
    message_id: 'msg_cache_0001',
    sender: 'assistant',
    recipient: 'serafort',
    task_id: `${trace_id}:span1`,
    trace_id,
    context,
    status: 'pending',
    created_at: Date.now(),
    payload: {
      instruction: 'Write a report',
      target: { mode: 'workflow' },
      input: { topic: 'Q3 earnings' },
      expected_output: 'A PDF report',
    },
    ...overrides,
  };
}

describe('Cache Fingerprint - Tenant Isolation', () => {
  it('same task, same tenant -> same fingerprint', () => {
    const t1 = makeTask();
    const t2 = makeTask();
    expect(contextFingerprint(t1)).toBe(contextFingerprint(t2));
  });

  it('same task, different tenant -> different fingerprint (cross-tenant isolation)', () => {
    const alpha = makeTask();
    const beta = {
      ...makeTask(),
      context: { ...makeTask().context, tenant_id: 'tenant-beta' },
    };
    expect(contextFingerprint(alpha)).not.toBe(contextFingerprint(beta));
  });

  it('no tenant vs tenant set -> different fingerprint', () => {
    const withTenant = makeTask();
    const withoutTenant = {
      ...makeTask(),
      context: { ...makeTask().context, tenant_id: undefined },
    };
    expect(contextFingerprint(withTenant)).not.toBe(contextFingerprint(withoutTenant));
  });

  it('different expected_output -> different fingerprint', () => {
    const t1 = makeTask();
    const t2 = {
      ...makeTask(),
      payload: { ...makeTask().payload, expected_output: 'A different result' },
    };
    expect(contextFingerprint(t1)).not.toBe(contextFingerprint(t2));
  });

  it('different input -> different fingerprint', () => {
    const t1 = makeTask();
    const t2 = {
      ...makeTask(),
      payload: { ...makeTask().payload, input: { topic: 'Q4 earnings' } },
    };
    expect(contextFingerprint(t1)).not.toBe(contextFingerprint(t2));
  });

  it('fingerprint is a fixed-length hex string', () => {
    const fp = contextFingerprint(makeTask());
    expect(fp).toMatch(/^[0-9a-f]{24}$/);
  });
});
