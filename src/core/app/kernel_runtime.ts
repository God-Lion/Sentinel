/**
 * Live Server Microkernel Bridge.
 *
 * Composes and boots the active `agentp.profile.json` / `AGENTP_KIT` Microkernel
 * when the API server starts, exposing its `KernelRegistry` to `agent_setup.ts`
 * and registering clean disposal on server shutdown.
 */
import type * as http from 'node:http';
import { composeKernel } from '../kernel/bricks/index.js';
import { loadAgentpProfile } from '../kernel/kits.js';
import type { KernelRegistry } from '../kernel/registry.js';
import { registerServerDisposer } from '../subsystems/registry.js';

let activeServerKernel: KernelRegistry | undefined;
let activeServerKernelReady: Promise<void> | undefined;

export function getActiveServerKernel(): KernelRegistry | undefined {
  return activeServerKernel;
}

/** Resolves once the active server kernel's eager bricks have finished booting (never rejects loudly for sync callers). */
export function getActiveServerKernelReady(): Promise<void> | undefined {
  return activeServerKernelReady;
}

export function setActiveServerKernel(kernel: KernelRegistry | undefined): void {
  activeServerKernel = kernel;
  if (!kernel) activeServerKernelReady = undefined;
}

/**
 * Composes the Microkernel for the active kit profile, kicks off eager brick boot,
 * and binds its lifecycle to `server` when provided.
 */
export function attachServerKernel(server?: http.Server): KernelRegistry {
  if (activeServerKernel) {
    if (server) {
      const existing = activeServerKernel;
      registerServerDisposer(
        server,
        'microkernel-bridge',
        async () => {
          if (activeServerKernel === existing) {
            activeServerKernel = undefined;
            activeServerKernelReady = undefined;
          }
          await existing.shutdown();
        },
        'server'
      );
    }
    return activeServerKernel;
  }

  const profile = loadAgentpProfile();
  const { kernel } = composeKernel(profile.bricks, {
    configs: profile.brickConfigs,
    server,
  });
  activeServerKernel = kernel;

  if (server) {
    registerServerDisposer(
      server,
      'microkernel-clear',
      () => {
        if (activeServerKernel === kernel) {
          activeServerKernel = undefined;
          activeServerKernelReady = undefined;
        }
      },
      'server'
    );
  }

  // Boot eager bricks asynchronously without blocking synchronous http.Server return;
  // callers that want to wait before accepting traffic can await `getActiveServerKernelReady()`.
  const ready = kernel.boot().then(() => undefined);
  activeServerKernelReady = ready;
  void ready.catch((err) => {
    console.warn(`[Kernel] Eager boot warning (${profile.activeKit}): ${err?.message ?? err}`);
  });

  return kernel;
}
