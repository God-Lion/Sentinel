import { describe, it, expect, beforeEach, vi } from 'vitest';
import { A2ADispatcher, type DispatcherOptions } from '../src/core/a2a/dispatcher.js';
import { sealContext, verifySeal } from '../src/core/a2a/seal.js';
import { createContext } from '../src/core/a2a/types.js';
import type { A2ATaskMessage, A2AContext, RegistryEntry } from '../src/core/a2a/types.js';
import type { DelegationService, DelegationReport } from '../src/core/a2a/dispatcher.js';

const SECRET = 'a2a-hop-test-secret';

function makeContext(trace_id: string, overrides: Partial<A2AContext> = {}): A2AContext {
  const base = createContext({
    trace_id,
    tenant_id: 'tenant-alpha',
    principal: { id: 'owner', roles: ['owner'] },
    constraints: { classification: 'internal' },
    ...overrides,
  });
  return sealContext(base, SECRET);
}

function makeTask(overrides: Partial<A2ATaskMessage> = {}): A2ATaskMessage {
  const trace_id = 'tr_0000000000000001';
  const context = makeContext(trace_id);
  return {
    kind: 'task',
    message_id: 'msg_000000000001',
    sender: 'assistant',
    recipient: 'serafort',
    task_id: `${trace_id}:span1`,
    trace_id,
    context,
    status: 'pending',
    created_at: Date.now(),
    payload: {
      instruction: 'Do the thing',
      target: { mode: 'workflow' },
      input: {},
    },
    ...overrides,
  };
}

function makeEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id: 'serafort',
    summary: 'Enterprise profile',
    capabilities: [],
    examples: [],
    agents: [{ name: 'ceo', capabilities: [] }],
    workflow: 'enterprise',
    sla: { typical_seconds: 600, max_seconds: 7200 },
    access: {
      required_roles: ['owner'],
      required_attributes: {},
      classification: 'internal',
      sensitive: true,
      allow_ungated_roles: [],
    },
    can_arbitrate: false,
    ...overrides,
  };
}

function makeService(overrides: Partial<DelegationService> = {}): DelegationService {
  return {
    submit: vi.fn().mockResolvedValue({ status: 'EXECUTED_SUCCESSFULLY', summary: 'done' }),
    cancel: vi.fn(),
    humanApproval: 'required',
    ...overrides,
  };
}

function makeDispatcher(options: Partial<DispatcherOptions> = {}): A2ADispatcher {
  const directory = {
    get: vi.fn((name: string) => ({ service: makeService() })),
  };
  const registry = vi.fn((): any => ({
    get: (id: string) => (id === 'serafort' ? makeEntry() : undefined),
    list: () => [makeEntry()],
  }));
  return new A2ADispatcher({
    directory: directory as any,
    registry: registry as any,
    contextSecret: SECRET,
    ...options,
  });
}

describe('A2A Hop Budget Enforcement', () => {
  beforeEach(() => {
    process.env.PIPELINE_A2A_CONTEXT_SECRET = SECRET;
    vi.restoreAllMocks();
  });

  it('allows a task at hop_index 0 to be dispatched', async () => {
    const dispatcher = makeDispatcher();
    const task = makeTask();
    const reply = await dispatcher.send(task);
    expect(reply.kind).toBe('result');
  });

  it('fails closed when hop_index >= MAX_A2A_HOPS (default 4)', async () => {
    const dispatcher = makeDispatcher();
    const trace_id = 'tr_0000000000000001';
    const baseCtx = makeContext(trace_id);
    const overLimitCtx = sealContext({ ...baseCtx, hop_index: 4 }, SECRET);
    const task = makeTask({ context: overLimitCtx, trace_id });
    const reply = await dispatcher.send(task);
    expect(reply.kind).toBe('error');
    expect(reply.payload.code).toBe('denied');
    expect(reply.payload.message).toMatch(/hop budget/);
  });

  it('fails closed when hop_index exceeds MAX_A2A_HOPS', async () => {
    const dispatcher = makeDispatcher();
    const task = makeTask();
    const overLimitCtx = sealContext({ ...task.context, hop_index: 10 }, SECRET);
    const taskWithHighHop = { ...task, context: overLimitCtx };
    const reply = await dispatcher.send(taskWithHighHop);
    expect(reply.kind).toBe('error');
    expect(reply.payload.code).toBe('denied');
  });

  it('reseals the context after incrementing hop_index: old seal is invalid at new hop', async () => {
    const ctx = createContext({
      tenant_id: 'tenant-alpha',
      principal: { id: 'owner', roles: ['owner'] },
      hop_index: 0,
      constraints: { classification: 'internal' },
    });
    const sealed0 = sealContext(ctx, SECRET);
    expect(verifySeal(sealed0, SECRET)).toBe(true);

    // Hop to 1 and reseal
    const hopped = sealContext({ ...ctx, hop_index: 1 }, SECRET);
    expect(verifySeal(hopped, SECRET)).toBe(true);

    // Old seal (hop 0) does not verify against a context with hop_index 1
    const mismatched = { ...sealed0, hop_index: 1 };
    expect(verifySeal(mismatched, SECRET)).toBe(false);
  });

  it('counts the fallback as a second hop and succeeds within budget', async () => {
    const service1 = makeService();
    const transientErr = new Error('connection refused');
    (transientErr as any).code = 'ECONNREFUSED';
    service1.submit = vi.fn().mockImplementation(() => Promise.reject(transientErr));
    const service2 = makeService();

    const directory = {
      get: vi.fn((name: string) => {
        if (name === 'serafort') return { service: service1 };
        if (name === 'godlion') return { service: service2 };
        return undefined;
      }),
    };
    const registry = vi.fn((): any => ({
      get: (id: string) => {
        if (id === 'serafort') return makeEntry({ id: 'serafort', fallback_to: 'godlion' });
        if (id === 'godlion') return makeEntry({ id: 'godlion' });
        return undefined;
      },
      list: () => [],
    }));
    const dispatcher = new A2ADispatcher({
      directory: directory as any,
      registry: registry as any,
      contextSecret: SECRET,
      retry: { maxAttempts: 1, baseMs: 0, maxMs: 0 },
    });

    const task = makeTask();
    const reply = await dispatcher.send(task);
    // serafort fails (hop 1), falls back to godlion (hop 2) which succeeds
    expect(reply.kind).toBe('result');
    expect(service2.submit).toHaveBeenCalledTimes(1);
  });

  it('fails closed when fallback would exceed the hop budget', async () => {
    const service1 = makeService();
    const transientErr = new Error('connection refused');
    (transientErr as any).code = 'ECONNREFUSED';
    service1.submit = vi.fn().mockImplementation(() => Promise.reject(transientErr));
    const service2 = makeService();

    // Start at hop_index 3: first hop to serafort makes it 4, fallback would make it 5 -> blocked
    const baseTask = makeTask();
    const baseCtx = sealContext({ ...baseTask.context, hop_index: 3 }, SECRET);
    const task = { ...baseTask, context: baseCtx };

    const directory = {
      get: vi.fn((name: string) => {
        if (name === 'serafort') return { service: service1 };
        if (name === 'godlion') return { service: service2 };
        return undefined;
      }),
    };
    const registry = vi.fn((): any => ({
      get: (id: string) => {
        if (id === 'serafort') return makeEntry({ id: 'serafort', fallback_to: 'godlion' });
        if (id === 'godlion') return makeEntry({ id: 'godlion' });
        return undefined;
      },
      list: () => [],
    }));
    const dispatcher = new A2ADispatcher({
      directory: directory as any,
      registry: registry as any,
      contextSecret: SECRET,
      retry: { maxAttempts: 1, baseMs: 0, maxMs: 0 },
    });

    const reply = await dispatcher.send(task);
    // serafort fails at hop 4; fallback to godlion would be hop 5 -> blocked
    expect(reply.kind).toBe('error');
    expect(reply.payload.code).toBe('denied');
    expect(service2.submit).not.toHaveBeenCalled();
  });

  it('allows custom MAX_A2A_HOPS via env', async () => {
    process.env.PIPELINE_A2A_MAX_HOPS = '2';
    const dispatcher = makeDispatcher();
    const baseTask = makeTask();
    const baseCtx = sealContext({ ...baseTask.context, hop_index: 2 }, SECRET);
    const task = { ...baseTask, context: baseCtx };
    const reply = await dispatcher.send(task);
    expect(reply.kind).toBe('error');
    expect(reply.payload.code).toBe('denied');
    delete process.env.PIPELINE_A2A_MAX_HOPS;
  });
});

describe('A2A Idempotency Key', () => {
  beforeEach(() => {
    process.env.PIPELINE_A2A_CONTEXT_SECRET = SECRET;
    vi.restoreAllMocks();
  });

  it('propagates idempotency_key from context to initiative', async () => {
    let capturedInitiative: Record<string, unknown> | undefined;
    const service = makeService();
    service.submit = vi.fn().mockImplementation((initiative: Record<string, unknown>) => {
      capturedInitiative = initiative;
      return Promise.resolve({ status: 'EXECUTED_SUCCESSFULLY', summary: 'done' });
    });

    const directory = {
      get: vi.fn(() => ({ service })),
    };
    const registry = vi.fn((): any => ({
      get: () => makeEntry(),
      list: () => [],
    }));
    const dispatcher = new A2ADispatcher({
      directory: directory as any,
      registry: registry as any,
      contextSecret: SECRET,
    });

    const baseTask = makeTask();
    const context = sealContext({ ...baseTask.context, idempotency_key: 'idem-abc-123' }, SECRET);
    const task = { ...baseTask, context };
    await dispatcher.send(task);

    expect(capturedInitiative).toBeDefined();
    expect(capturedInitiative!.idempotency_key).toBe('idem-abc-123');
  });

  it('omits idempotency_key from initiative when not set', async () => {
    let capturedInitiative: Record<string, unknown> | undefined;
    const service = makeService();
    service.submit = vi.fn().mockImplementation((initiative: Record<string, unknown>) => {
      capturedInitiative = initiative;
      return Promise.resolve({ status: 'EXECUTED_SUCCESSFULLY', summary: 'done' });
    });

    const directory = { get: vi.fn(() => ({ service })) };
    const registry = vi.fn((): any => ({ get: () => makeEntry(), list: () => [] }));
    const dispatcher = new A2ADispatcher({
      directory: directory as any,
      registry: registry as any,
      contextSecret: SECRET,
    });

    const task = makeTask();
    await dispatcher.send(task);

    expect(capturedInitiative).toBeDefined();
    expect(capturedInitiative!.idempotency_key).toBeUndefined();
  });
});
