import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { StepRegistry, defaultStepRegistry } from '../step_registry.js';
import { ensureBuiltinStepsRegistered } from '../steps/index.js';
import { KernelRegistry } from '../../kernel/registry.js';

describe('Pluggable StepRegistry (Phase 3)', () => {
  it('registers all 17 built-in step kinds in defaultStepRegistry', () => {
    ensureBuiltinStepsRegistered();
    const kinds = defaultStepRegistry.listKinds();
    expect(kinds).toEqual(
      expect.arrayContaining([
        'stage', 'parallel', 'let', 'set', 'if', 'branch', 'finish',
        'approval', 'guard', 'repeat', 'verify', 'track_changes',
        'rollback', 'discard_changes', 'sla', 'call', 'reroute',
      ])
    );
    expect(kinds.length).toBeGreaterThanOrEqual(17);
  });

  it('rejects duplicate step kind registrations and supports clean unregister', () => {
    const reg = new StepRegistry();
    const handler = {
      kind: 'ext:custom',
      parse: () => ({ kind: 'ext:custom' as const }),
      exec: async () => undefined,
    };
    const unregister = reg.register(handler);
    expect(reg.get('ext:custom')).toBe(handler);
    expect(() => reg.register(handler)).toThrow(/already registered/);

    unregister();
    expect(reg.get('ext:custom')).toBeUndefined();
  });

  it('allows bricks to register step kinds via BrickContext and auto-unregisters on disposal', async () => {
    const reg = new StepRegistry();
    const kernel = new KernelRegistry({ stepRegistry: reg });

    kernel.register({
      id: 'test:step-brick',
      version: '1.0.0',
      activation: 'eager',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount(ctx) {
        ctx.registerStepHandler({
          kind: 'ext:hello',
          parse: () => ({ kind: 'ext:hello' }),
          exec: async () => ({ done: true, value: 'hello' }),
        });
        return { dispose: () => {} };
      },
    });

    await kernel.boot();
    expect(reg.has('ext:hello')).toBe(true);

    await kernel.shutdown();
    expect(reg.has('ext:hello')).toBe(false);
  });
});
