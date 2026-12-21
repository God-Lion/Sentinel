import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  ALL_BRICKS,
  composeKernel,
  loadAgentpProfile,
} from '../src/core/kernel/index.js';
import type { StorageAdapter } from '../src/core/storage/adapter.js';
import type { LocalVectorClient } from '../src/core/memory/mnemory/storage/local_vector.js';
import type { CredentialEgressProxy } from '../src/core/security/egress_proxy.js';

describe('Microkernel Phase 2: Core Capabilities & Tool Registration Seam', () => {
  it('boots lean-colab core bricks in topological waves, registers tools, and removes tools on dispose', async () => {
    const profile = loadAgentpProfile(resolve(process.cwd(), 'agentp.profile.json'), {
      AGENTP_KIT: 'lean-colab',
    });
    const { kernel } = composeKernel(profile.bricks);
    const boot = await kernel.boot();

    // Eager core bricks booted; lazy leaf bricks deferred
    expect(boot.mounted).toEqual(expect.arrayContaining(['store:sqlite', 'mem:hybrid', 'chan:bus']));
    expect(boot.deferred).toEqual(expect.arrayContaining(['chan:adapter-web', 'proto:lsp']));

    // Storage & hybrid memory capabilities work through ctx.getCapability
    const storage = await kernel.getCapability<StorageAdapter>('storage');
    await storage.put('t1', 'settings', 'theme', { dark: true });
    expect((await storage.get<{ dark: boolean }>('t1', 'settings', 'theme'))?.value.dark).toBe(true);

    const memory = await kernel.getCapability<LocalVectorClient>('memory');
    await memory.upsert('memories', { points: [{ id: 'p1', payload: { content: 'microkernel lego brick' } }] });

    // Dynamic tool registered by mem:hybrid is callable and removed when mem:hybrid disposes
    const searchTool = kernel.getTool<{ execute: (args: any) => Promise<any> }>('memory_hybrid_search');
    expect(searchTool).toBeDefined();
    const res = await searchTool!.execute({ text: 'microkernel', limit: 3 });
    expect(res.points[0].id).toBe('p1');

    await kernel.dispose('mem:hybrid');
    expect(kernel.getTool('memory_hybrid_search')).toBeUndefined();
    expect(kernel.listTools()).toEqual([]);

    await kernel.shutdown();
  });

  it('decouples board -> slm busy signals via kernel event bus without circular imports', async () => {
    const { kernel } = composeKernel(['chan:bus']);
    await kernel.boot();

    const chanBus = await kernel.getCapability<{ isSlmBusy: () => boolean }>('chan:bus');
    expect(chanBus.isSlmBusy()).toBe(false);

    const slmEvents: boolean[] = [];
    kernel.bus.subscribe<{ busy: boolean }>('slm.busy', (ev) => {
      slmEvents.push(ev.payload.busy);
    });

    kernel.bus.publish('board.task.running', { busy: true });
    expect(chanBus.isSlmBusy()).toBe(true);
    expect(slmEvents).toEqual([true]);

    await kernel.shutdown();
  });

  it('lazily activates sec:identity, sec:egress-proxy, and compute:remote in distributed kit and fails loudly on unconfigured store:postgres', async () => {
    const profile = loadAgentpProfile(resolve(process.cwd(), 'agentp.profile.json'), {
      AGENTP_KIT: 'distributed',
    });
    const { kernel } = composeKernel(profile.bricks, {
      configs: { 'sec:egress-proxy': { autoStart: true, port: 0 } },
    });
    await kernel.boot();

    // compute:remote requires sec:identity -> activating compute:remote auto-mounts sec:identity first
    expect(kernel.isMounted('sec:identity')).toBe(false);
    const workers = await kernel.getCapability<any>('compute:remote');
    expect(workers.RemoteEd25519WorkerDaemon).toBeDefined();
    expect(kernel.isMounted('sec:identity')).toBe(true);

    // Egress proxy starts on loopback and stops cleanly on shutdown
    const proxy = await kernel.getCapability<CredentialEgressProxy>('egress-proxy');
    expect(proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // store:postgres fails loudly with NOT_CONFIGURED when no pool is supplied
    await expect(kernel.getCapability('store:postgres')).rejects.toThrow(/NOT_CONFIGURED/);

    await kernel.shutdown();
    expect(() => proxy.baseUrl).toThrow(/not started/);
  });

  it('registers all core + leaf bricks in ALL_BRICKS', () => {
    expect(ALL_BRICKS.length).toBeGreaterThanOrEqual(23);
  });
});
