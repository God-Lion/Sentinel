import { describe, it, expect } from 'vitest';
import {
  A2AAuditLog,
  A2ADispatcher,
  CapabilityRegistry,
  RegistryEntrySchema,
  createContext,
  createTask,
  evaluateAccess,
  evaluateDepartmentRouting,
  evaluateTierGate,
  inferActorIdentity,
  sealContext,
  verifySeal,
  type DelegationService,
  type RegistryEntry,
} from '../src/core/a2a/index.js';
import { DelegationManager } from '../src/core/delegation/delegation_protocol.js';

const entry = (id: string, extra: Record<string, unknown> = {}): RegistryEntry =>
  RegistryEntrySchema.parse({
    id,
    summary: `${id} summary`,
    capabilities: [`${id}-cap`],
    sla: { typical_seconds: 1, max_seconds: 60 },
    ...extra,
  });

const okService = (humanApproval: 'required' | 'none' = 'required'): DelegationService & { calls: number } => {
  const svc = {
    humanApproval,
    calls: 0,
    async submit() {
      svc.calls++;
      return { status: 'EXECUTED_SUCCESSFULLY', summary: 'ok' };
    },
    cancel() {},
  };
  return svc;
};

describe('A2A Departmental Isolation (Strict Intra-Department Routing)', () => {
  const godlion = entry('godlion', { department: 'engineering', fallback_to: 'software-engineering' });
  const swe = entry('software-engineering', { department: 'engineering' });
  const serafort = entry('serafort', { department: 'governance' });
  const gov = entry('corporate-governance', { department: 'governance' });
  const accounting = entry('accounting', { department: 'finance' });

  it('allows control-plane senders to route into any department', () => {
    for (const sender of ['assistant', 'sentinel-core', 'orchestrator']) {
      expect(evaluateDepartmentRouting({ sender, recipientEntry: serafort })).toEqual({
        allowed: true,
        via: 'control_plane',
        department: 'governance',
      });
    }
  });

  it('allows intra-department A2A routing and denies cross-department or unknown senders', () => {
    expect(
      evaluateDepartmentRouting({ sender: 'godlion', senderEntry: godlion, recipientEntry: swe })
    ).toEqual({ allowed: true, via: 'intra_department', department: 'engineering' });
    expect(
      evaluateDepartmentRouting({ sender: 'serafort', senderEntry: serafort, recipientEntry: gov })
    ).toEqual({ allowed: true, via: 'intra_department', department: 'governance' });

    const cross = evaluateDepartmentRouting({
      sender: 'godlion',
      senderEntry: godlion,
      recipientEntry: serafort,
    });
    expect(cross).toMatchObject({ allowed: false, rule: 'cross_department' });

    const unknown = evaluateDepartmentRouting({
      sender: 'rogue-peer',
      recipientEntry: serafort,
    });
    expect(unknown).toMatchObject({ allowed: false, rule: 'cross_department' });
  });

  it('enforces departmental boundaries in A2ADispatcher and records guard_block audit entries', async () => {
    const services: Record<string, ReturnType<typeof okService>> = {
      godlion: okService('required'),
      'software-engineering': okService('required'),
      serafort: okService('required'),
      accounting: okService('required'),
    };
    const registry = new CapabilityRegistry([godlion, swe, serafort, accounting]);
    const audit = new A2AAuditLog();
    const dispatcher = new A2ADispatcher({
      directory: { get: (id) => ({ service: services[id] }) },
      registry: () => registry,
      audit,
    });
    const ownerCtx = createContext({ principal: { id: 'owner-1', roles: ['owner'], attributes: {} } });

    // Allowed intra-department: godlion -> software-engineering
    const intra = await dispatcher.send(
      createTask({ sender: 'godlion', recipient: 'software-engineering', instruction: 'Review PR', context: ownerCtx })
    );
    expect(intra.kind).toBe('result');
    expect(services['software-engineering'].calls).toBe(1);

    // Denied cross-department: godlion -> serafort, accounting -> godlion, unknown -> serafort
    for (const [sender, recipient] of [
      ['godlion', 'serafort'],
      ['accounting', 'godlion'],
      ['external-agent', 'serafort'],
    ] as const) {
      const task = createTask({ sender, recipient, instruction: 'Bypass dept', context: ownerCtx });
      const res = await dispatcher.send(task);
      expect(res).toMatchObject({ kind: 'error', payload: { code: 'denied', retryable: false } });
      const block = audit.trace(task.trace_id).find((r) => r.task_id === task.task_id && r.kind === 'guard_block');
      expect(block?.detail).toMatchObject({ rule: 'cross_department' });
    }
    expect(services.serafort.calls).toBe(0);
    expect(services.godlion.calls).toBe(0);
  });

  it('enforces departmental isolation on fallback redirection as well', async () => {
    const primary = entry('alpha', { department: 'ops', fallback_to: 'beta' });
    const crossFallback = entry('beta', { department: 'finance' });
    const failingAlpha: DelegationService = {
      humanApproval: 'required',
      async submit() {
        const err = new Error('down') as Error & { code?: string };
        err.code = 'ECONNREFUSED';
        throw err;
      },
      cancel() {},
    };
    const betaSvc = okService('required');
    const registry = new CapabilityRegistry([primary, crossFallback]);
    const dispatcher = new A2ADispatcher({
      directory: { get: (id) => ({ service: id === 'alpha' ? failingAlpha : betaSvc }) },
      registry: () => registry,
      retry: { maxAttempts: 1, baseMs: 0, maxMs: 0 },
    });
    const ctx = createContext({ principal: { id: 'owner', roles: ['owner'], attributes: {} } });

    // Same-dept sender alpha -> alpha fails -> fallback to beta (finance) is blocked
    const res = await dispatcher.send(
      createTask({ sender: 'alpha', recipient: 'alpha', instruction: 'Run', context: ctx })
    );
    expect(res).toMatchObject({ kind: 'error', payload: { code: 'denied' } });
    expect(betaSvc.calls).toBe(0);
  });
});

describe('A2A Dual-Identity Tier Gates (Observer Tier 0/1 vs Operator Tier 2/3)', () => {
  it('infers actor identity fail-closed to observer', () => {
    expect(inferActorIdentity({ id: 'a', roles: ['viewer'], attributes: {} })).toBe('observer');
    expect(inferActorIdentity({ id: 'b', roles: ['owner'], attributes: {} })).toBe('operator');
    expect(inferActorIdentity({ id: 'c', roles: ['owner'], attributes: { actor_identity: 'observer' } })).toBe('observer');
    expect(inferActorIdentity({ id: 'd', roles: ['viewer'], attributes: { actor_identity: 'operator' } })).toBe('operator');
  });

  it('allows observer for tier-0/1 and denies observer for tier-2/3', () => {
    const target = entry('serafort', { access: { max_tier: 'tier-3' } });
    const observer = { id: 'obs-1', roles: ['observer'], attributes: {} };
    const operator = { id: 'op-1', roles: ['operator'], attributes: {} };

    expect(
      evaluateTierGate({ principal: observer, constraints: { requested_tier: 'tier-0' }, entry: target, profileHasGate: true })
    ).toMatchObject({ allowed: true, identity: 'observer', tier: 'tier-0' });
    expect(
      evaluateTierGate({ principal: observer, constraints: { requested_tier: 'tier-1' }, entry: target, profileHasGate: true })
    ).toMatchObject({ allowed: true, identity: 'observer', tier: 'tier-1' });
    expect(
      evaluateTierGate({ principal: observer, constraints: { requested_tier: 'tier-2' }, entry: target, profileHasGate: true })
    ).toMatchObject({ allowed: false, rule: 'tier_gate' });
    expect(
      evaluateTierGate({ principal: observer, constraints: { requested_tier: 'tier-3' }, entry: target, profileHasGate: true })
    ).toMatchObject({ allowed: false, rule: 'tier_gate' });

    expect(
      evaluateTierGate({ principal: operator, constraints: { requested_tier: 'tier-3' }, entry: target, profileHasGate: true })
    ).toMatchObject({ allowed: true, identity: 'operator', tier: 'tier-3' });
  });

  it('enforces max_tier ceiling and integrates with evaluateAccess and A2ADispatcher', async () => {
    const eng = entry('godlion', {
      department: 'engineering',
      access: { max_tier: 'tier-2', allow_ungated_roles: ['owner'] },
    });
    const operator = { id: 'op-1', roles: ['owner'], attributes: {} };

    expect(
      evaluateAccess({
        principal: operator,
        entry: eng,
        classification: 'internal',
        profileHasGate: false,
        constraints: { requested_tier: 'tier-2' },
      })
    ).toMatchObject({ allowed: true });

    const denied = evaluateAccess({
      principal: operator,
      entry: eng,
      classification: 'internal',
      profileHasGate: false,
      constraints: { requested_tier: 'tier-3' },
    });
    expect(denied).toMatchObject({ allowed: false, rule: 'tier_gate' });

    const svc = okService('none');
    const dispatcher = new A2ADispatcher({
      directory: { get: () => ({ service: svc }) },
      registry: () => new CapabilityRegistry([eng]),
    });
    const observerCtx = createContext({
      principal: { id: 'obs-1', roles: ['observer'], attributes: {} },
      constraints: { requested_tier: 'tier-2' },
    });
    const reply = await dispatcher.send(
      createTask({ sender: 'assistant', recipient: 'godlion', instruction: 'Write patch', context: observerCtx })
    );
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'denied' } });
    expect(svc.calls).toBe(0);
  });

  it('binds constraints.requested_tier into the HMAC context seal', () => {
    const secret = 'tier-seal-secret-12345';
    const ctx = createContext({
      principal: { id: 'op-1', roles: ['owner'], attributes: {} },
      constraints: { classification: 'internal', requested_tier: 'tier-1' },
    });
    const sealed = sealContext(ctx, secret);
    expect(verifySeal(sealed, secret)).toBe(true);

    const escalated = {
      ...sealed,
      constraints: { ...sealed.constraints, requested_tier: 'tier-3' as const },
    };
    expect(verifySeal(escalated, secret)).toBe(false);
  });
});

describe('DelegationManager Intra-Department Peer Routing', () => {
  it('allows same-department peer delegation and denies cross-department or unknown departments', async () => {
    const manager = new DelegationManager({
      agentDepartments: {
        'software-engineer': 'engineering',
        'code-reviewer': 'engineering',
        ciso: 'governance',
      },
      enforceDepartments: true,
      agentExecutor: async (agent, task) => ({ agent, task }),
    });

    const sameDept = await manager.delegateTask({
      fromAgent: 'software-engineer',
      toAgent: 'code-reviewer',
      task: 'Review diff',
    });
    expect(sameDept.success).toBe(true);

    const crossDept = await manager.delegateTask({
      fromAgent: 'software-engineer',
      toAgent: 'ciso',
      task: 'Approve policy',
    });
    expect(crossDept.success).toBe(false);
    expect(crossDept.error).toMatch(/Cross-department peer delegation denied/i);

    const unknownDept = await manager.delegateTask({
      fromAgent: 'software-engineer',
      toAgent: 'unassigned-agent',
      task: 'Run unknown',
    });
    expect(unknownDept.success).toBe(false);
    expect(unknownDept.error).toMatch(/unknown department/i);
  });
});
