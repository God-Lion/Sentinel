import * as http from 'node:http';
import { resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import {
  BrickPermissionError,
  computeBootPlan,
  KernelRegistry,
  loadAgentpProfile,
  type LegoBrick,
} from '../src/core/kernel/index.js';
import { registerServerDisposer } from '../src/core/subsystems/registry.js';
import { Entity } from '../src/core/entity/index.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { getWorkspaceRoot } from '../src/core/runtime/tools.js';

describe('Microkernel Phase 0: Kernel in Place + Colab Lifecycle Fixes', () => {
  describe('Colab Bug Fixes', () => {
    it('registerServerDisposer attaches at most 1 close listener even with 15 disposers (no MaxListenersExceededWarning)', async () => {
      const server = http.createServer();
      const called: number[] = [];
      for (let i = 0; i < 15; i++) {
        registerServerDisposer(server, `brick-${i}`, () => {
          called.push(i);
        }, 'feature');
      }
      expect(server.listenerCount('close')).toBe(1);
      server.emit('close');
      await new Promise((r) => setTimeout(r, 20));
      expect(called.length).toBe(15);
    });

    it('Entity.failedWorkspace falls back to getWorkspaceRoot() when a failed run worktree was reaped', () => {
      const store = new ImprovementStore(':memory:');
      useImprovementStore(store);
      store.recordRun({
        initiativeId: 'TASK-REAPED',
        profile: 'godlion',
        workspace: resolve(process.cwd(), '.pipeline', 'worktrees', 'run-does-not-exist-999999'),
        archetype: 'ENGINEERING_FEATURE',
        activeAgents: [],
        status: 'FAILED_EXECUTION',
        durationMs: 10,
        error: 'failed before worktree reap',
      });

      const entity = new Entity();
      const ws = (entity as any).failedWorkspace();
      expect(ws).toBe(getWorkspaceRoot());
    });
  });

  describe('Topological Boot Planner', () => {
    it('groups independent bricks into parallel waves and rejects cycles', () => {
      const plan = computeBootPlan([
        { id: 'core:runtime' },
        { id: 'store:sqlite', requires: ['core:runtime'] },
        { id: 'sec:guard', requires: ['core:runtime'] },
        { id: 'mem:hybrid', requires: ['store:sqlite'], optionalRequires: ['missing:opt'] },
      ]);

      expect(plan.waves).toEqual([
        ['core:runtime'],
        ['sec:guard', 'store:sqlite'],
        ['mem:hybrid'],
      ]);

      expect(() =>
        computeBootPlan([
          { id: 'a', requires: ['b'] },
          { id: 'b', requires: ['a'] },
        ])
      ).toThrow(/Circular dependency/);
    });
  });

  describe('KernelRegistry: Lazy Activation, Capability Guard, Bus & Disposal', () => {
    it('boots eager bricks in order, defers lazy bricks until requested, enforces permissions, and cleans up on dispose', async () => {
      const kernel = new KernelRegistry({
        configs: { 'store:kv': { prefix: 'app:' } },
      });

      const disposed: string[] = [];
      const lazyLoaded = vi.fn();
      const receivedEvents: unknown[] = [];

      const storeBrick: LegoBrick<{ prefix: string }> = {
        id: 'store:kv',
        version: '1.0.0',
        provides: ['kv'],
        activation: 'eager',
        permissions: [{ kind: 'db', tables: ['kv_records'] }],
        configSchema: z.object({ prefix: z.string().default('') }),
        async mount(ctx) {
          ctx.assertPermission({ kind: 'db', table: 'kv_records' });
          ctx.subscribe('item.created', (ev) => {
            receivedEvents.push(ev.payload);
          });
          return {
            exports: { kv: { prefix: ctx.config.prefix } },
            dispose: () => {
              disposed.push('store:kv');
            },
          };
        },
      };

      kernel.register(storeBrick);
      kernel.register({
        id: 'proto:lazy-tool',
        version: '1.0.0',
        requires: ['store:kv'],
        provides: ['lazy-tool'],
        activation: 'lazy',
        permissions: [{ kind: 'fs', mode: 'read', globs: ['src/**'] }],
        load: async () => {
          lazyLoaded();
          return {
            id: 'proto:lazy-tool',
            version: '1.0.0',
            requires: ['store:kv'],
            provides: ['lazy-tool'],
            activation: 'lazy',
            permissions: [{ kind: 'fs', mode: 'read', globs: ['src/**'] }],
            configSchema: z.object({}),
            async mount(ctx) {
              const kv = await ctx.getCapability<{ prefix: string }>('kv');
              ctx.assertPermission({ kind: 'fs', mode: 'read', path: 'src/index.ts' });
              expect(() => ctx.assertPermission({ kind: 'fs', mode: 'write', path: 'src/index.ts' })).toThrow(
                BrickPermissionError
              );
              ctx.publish('item.created', { from: ctx.brickId, prefix: kv.prefix });
              return {
                exports: { 'lazy-tool': { ok: true, prefix: kv.prefix } },
                dispose: () => {
                  disposed.push('proto:lazy-tool');
                },
              };
            },
          };
        },
      });

      const bootRes = await kernel.boot();
      expect(bootRes.mounted).toEqual(['store:kv']);
      expect(bootRes.deferred).toEqual(['proto:lazy-tool']);
      expect(lazyLoaded).not.toHaveBeenCalled();

      // Resolving lazy capability triggers dynamic load + mount
      const tool = await kernel.getCapability<{ ok: boolean; prefix: string }>('lazy-tool');
      expect(lazyLoaded).toHaveBeenCalledTimes(1);
      expect(tool).toEqual({ ok: true, prefix: 'app:' });
      expect(receivedEvents).toEqual([{ from: 'proto:lazy-tool', prefix: 'app:' }]);

      // Shutdown disposes in reverse boot order and unsubscribes bus listeners
      await kernel.shutdown();
      expect(disposed).toEqual(['proto:lazy-tool', 'store:kv']);
      kernel.bus.publish('item.created', { afterShutdown: true });
      expect(receivedEvents).toHaveLength(1);
    });
  });

  describe('agentp.profile.json Lego Kit Loader', () => {
    it('loads and validates all 3 kits from agentp.profile.json', () => {
      const profilePath = resolve(process.cwd(), 'agentp.profile.json');
      const colab = loadAgentpProfile(profilePath, { AGENTP_KIT: 'lean-colab' });
      expect(colab.activeKit).toBe('lean-colab');
      expect(colab.bricks).toContain('mem:hybrid');
      expect(colab.bricks).not.toContain('store:postgres');

      const dist = loadAgentpProfile(profilePath, { AGENTP_KIT: 'distributed' });
      expect(dist.activeKit).toBe('distributed');
      expect(dist.bricks).toContain('store:postgres');
      expect(dist.bricks).toContain('compute:remote');
      expect(dist.bricks).toContain('proto:acp');
    });
  });
});
