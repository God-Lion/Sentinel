/**
 * Leaf Brick Catalog & Profile-Driven Kernel Composer.
 *
 * Registers ONLY the leaf bricks enabled by the active `agentp.profile.json` kit
 * and optionally attaches `kernel.shutdown()` to an `http.Server`'s single-owner
 * `SubsystemRegistry` (`registerServerDisposer`).
 */
import type * as http from 'node:http';
import { registerServerDisposer } from '../../subsystems/registry.js';
import type { LazyBrickDescriptor } from '../contracts.js';
import { KernelRegistry, type KernelOptions, type RegisteredBrick } from '../registry.js';
import { AGENT_LEAF_BRICKS } from './agent.js';
import { CHANNEL_LEAF_BRICKS } from './channels.js';
import { CORE_FOUNDATION_BRICKS } from './core.js';
import { CORE_CAPABILITY_BRICKS } from './core_capabilities.js';
import { mediaIngestBrick } from './media.js';
import { PROTOCOL_AND_EDGE_LEAF_BRICKS } from './protocols.js';
import { RUNTIME_LEAF_BRICKS } from './runtime.js';
import { SECURITY_LEAF_BRICKS } from './security.js';
import { UI_LEAF_BRICKS } from './ui.js';

export * from './agent.js';
export * from './channels.js';
export * from './core.js';
export * from './media.js';
export * from './protocols.js';
export * from './core_capabilities.js';
export * from './runtime.js';
export * from './security.js';
export * from './ui.js';

export const ALL_LEAF_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  ...CORE_FOUNDATION_BRICKS,
  ...SECURITY_LEAF_BRICKS,
  ...AGENT_LEAF_BRICKS,
  ...CHANNEL_LEAF_BRICKS,
  ...PROTOCOL_AND_EDGE_LEAF_BRICKS,
  mediaIngestBrick,
  ...RUNTIME_LEAF_BRICKS,
  ...UI_LEAF_BRICKS,
];

export const LEAF_BRICK_MAP: ReadonlyMap<string, LazyBrickDescriptor<any>> = new Map(
  ALL_LEAF_BRICKS.map((b) => [b.id, b])
);

export const ALL_BRICKS: readonly RegisteredBrick[] = [
  ...CORE_CAPABILITY_BRICKS,
  ...ALL_LEAF_BRICKS,
];

export const BRICK_MAP: ReadonlyMap<string, RegisteredBrick> = new Map(
  ALL_BRICKS.map((b) => [b.id, b])
);

export interface ComposeKernelOptions extends KernelOptions {
  server?: http.Server;
  /** Fail-closed mode: throws if any requested brick ID is missing from the brick map. */
  strict?: boolean;
}

/**
 * Creates a `KernelRegistry` populated ONLY with leaf bricks present in `enabledBrickIds`.
 * Unlisted bricks are never registered and never imported.
 */
export function composeLeafKernel(
  enabledBrickIds: readonly string[],
  options: ComposeKernelOptions = {}
): { kernel: KernelRegistry; registered: string[]; skipped: string[] } {
  const kernel = new KernelRegistry(options);
  const registered: string[] = [];
  const skipped: string[] = [];

  for (const id of new Set(enabledBrickIds)) {
    const brick = LEAF_BRICK_MAP.get(id);
    if (brick) {
      kernel.register(brick);
      registered.push(id);
    } else {
      skipped.push(id);
    }
  }

  if (options.strict && skipped.length > 0) {
    throw new Error(`Strict kernel composition failed: unknown leaf brick ID(s): ${skipped.join(', ')}`);
  }

  if (options.server) {
    registerServerDisposer(options.server, 'microkernel', () => kernel.shutdown(), 'server');
  }

  return { kernel, registered, skipped };
}

/**
 * Composes a full `KernelRegistry` (core capabilities + leaf bricks) strictly for the
 * brick IDs enabled by `agentp.profile.json` / `AGENTP_KIT`.
 */
export function composeKernel(
  enabledBrickIds: readonly string[],
  options: ComposeKernelOptions = {}
): { kernel: KernelRegistry; registered: string[]; skipped: string[] } {
  const kernel = new KernelRegistry(options);
  const registered: string[] = [];
  const skipped: string[] = [];

  for (const id of new Set(enabledBrickIds)) {
    const brick = BRICK_MAP.get(id);
    if (brick) {
      kernel.register(brick);
      registered.push(id);
    } else {
      skipped.push(id);
    }
  }

  if (options.strict && skipped.length > 0) {
    throw new Error(`Strict kernel composition failed: unknown brick ID(s): ${skipped.join(', ')}`);
  }

  if (options.server) {
    registerServerDisposer(options.server, 'microkernel', () => kernel.shutdown(), 'server');
  }

  return { kernel, registered, skipped };
}
