/**
 * Microkernel Brick Registry — O(1) lookup, O(V + E) parallel topological boot,
 * lazy dynamic activation, capability-scoped BrickContext, and clean disposal.
 */
import { KernelEventBus } from './bus.js';
import type {
  BrickContext,
  BrickHandle,
  BrickHealth,
  LazyBrickDescriptor,
  LegoBrick,
} from './contracts.js';
import { assertBrickPermission } from './guard.js';
import { computeBootPlan } from './topo_boot.js';

export type RegisteredBrick = LegoBrick<any> | LazyBrickDescriptor<any>;

interface BrickEntry {
  descriptor: RegisteredBrick;
  loaded?: LegoBrick<any>;
  state: 'registered' | 'booting' | 'mounted' | 'disposed';
  handle?: BrickHandle;
  controller?: AbortController;
  unsubscribers: Array<() => void>;
}

export interface KernelOptions {
  configs?: Record<string, unknown>;
  bus?: KernelEventBus;
  log?: (brickId: string, level: 'info' | 'warn' | 'error', message: string) => void;
}

export class KernelRegistry {
  private readonly entries = new Map<string, BrickEntry>();
  private readonly capabilityIndex = new Map<string, string>(); // capability -> brickId
  private readonly tools = new Map<string, { brickId: string; tool: unknown }>();
  private readonly configs: Record<string, unknown>;
  readonly bus: KernelEventBus;
  private readonly logger: (brickId: string, level: 'info' | 'warn' | 'error', message: string) => void;
  private bootOrder: string[] = [];

  constructor(options: KernelOptions = {}) {
    this.configs = { ...(options.configs ?? {}) };
    this.bus = options.bus ?? new KernelEventBus();
    this.logger =
      options.log ??
      ((brickId, level, msg) => {
        const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
        fn(`[Kernel:${brickId}] ${msg}`);
      });
  }

  /** Registers an eager or lazy brick and indexes its provided capabilities in O(1). */
  register(brick: RegisteredBrick): this {
    if (this.entries.has(brick.id)) {
      throw new Error(`Brick "${brick.id}" is already registered`);
    }
    const isLazy = brick.activation === 'lazy' && 'load' in brick;
    this.entries.set(brick.id, {
      descriptor: brick,
      loaded: isLazy ? undefined : (brick as LegoBrick<any>),
      state: 'registered',
      unsubscribers: [],
    });
    for (const cap of brick.provides ?? []) {
      if (this.capabilityIndex.has(cap)) {
        throw new Error(`Capability "${cap}" is already provided by "${this.capabilityIndex.get(cap)}"`);
      }
      this.capabilityIndex.set(cap, brick.id);
    }
    return this;
  }

  hasBrick(id: string): boolean {
    return this.entries.has(id);
  }

  isMounted(id: string): boolean {
    return this.entries.get(id)?.state === 'mounted';
  }

  hasCapability(capability: string): boolean {
    return this.capabilityIndex.has(capability);
  }

  /** Lists all tools currently registered by mounted bricks. */
  listTools(): Array<{ name: string; brickId: string; tool: unknown }> {
    return [...this.tools.entries()].map(([name, entry]) => ({ name, brickId: entry.brickId, tool: entry.tool }));
  }

  /** Looks up a tool registered by a mounted brick in O(1). */
  getTool<T = unknown>(name: string): T | undefined {
    return this.tools.get(name)?.tool as T | undefined;
  }

  /**
   * Validates the full dependency graph via O(V + E) topological sort and boots
   * all `eager` bricks in parallel waves. `lazy` bricks remain unmounted (0 boot cost).
   */
  async boot(): Promise<{ waves: string[][]; mounted: string[]; deferred: string[] }> {
    const plan = computeBootPlan(
      [...this.entries.values()].map((e) => ({
        id: e.descriptor.id,
        requires: e.descriptor.requires,
        optionalRequires: e.descriptor.optionalRequires,
      }))
    );

    const mounted: string[] = [];
    const deferred: string[] = [];

    for (const wave of plan.waves) {
      const eagerIds: string[] = [];
      for (const id of wave) {
        const entry = this.entries.get(id)!;
        if (entry.descriptor.activation === 'lazy') {
          deferred.push(id);
        } else {
          eagerIds.push(id);
        }
      }
      await Promise.all(eagerIds.map((id) => this.mountBrick(id)));
      mounted.push(...eagerIds);
    }

    return { waves: plan.waves, mounted, deferred };
  }

  /** Activates a brick (including lazy bricks and any unmounted hard dependencies). */
  async activate(id: string): Promise<BrickHandle> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown brick "${id}"`);
    if (entry.state === 'mounted' && entry.handle) return entry.handle;
    return this.mountBrick(id);
  }

  /** Resolves a capability by name, lazily activating its provider brick if needed. */
  async getCapability<T = unknown>(capability: string): Promise<T> {
    const brickId = this.capabilityIndex.get(capability);
    if (!brickId) throw new Error(`Capability "${capability}" is not registered`);
    const handle = await this.activate(brickId);
    const exported = handle.exports?.[capability] ?? handle.exports?.default ?? handle;
    return exported as T;
  }

  /** Unmounts a single brick, aborts its signal, unsubscribes its bus listeners, and calls `dispose()`. */
  async dispose(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== 'mounted') return;
    entry.controller?.abort(new Error(`Brick "${id}" disposed`));
    for (const unsub of entry.unsubscribers.splice(0)) unsub();
    try {
      await entry.handle?.dispose();
    } finally {
      entry.handle = undefined;
      entry.controller = undefined;
      entry.state = 'disposed';
      this.bootOrder = this.bootOrder.filter((b) => b !== id);
    }
  }

  /** Disposes all mounted bricks in reverse boot order. */
  async shutdown(): Promise<void> {
    const reverse = [...this.bootOrder].reverse();
    for (const id of reverse) {
      await this.dispose(id);
    }
  }

  /** Collects health status from all currently mounted bricks. */
  async health(): Promise<Record<string, BrickHealth>> {
    const out: Record<string, BrickHealth> = {};
    for (const [id, entry] of this.entries) {
      if (entry.state !== 'mounted') continue;
      if (entry.handle?.health) {
        try {
          out[id] = await entry.handle.health();
        } catch (err: any) {
          out[id] = { status: 'error', detail: err?.message ?? String(err) };
        }
      } else {
        out[id] = { status: 'ok' };
      }
    }
    return out;
  }

  private async mountBrick(id: string): Promise<BrickHandle> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown brick "${id}"`);
    if (entry.state === 'mounted' && entry.handle) return entry.handle;
    if (entry.state === 'booting') throw new Error(`Re-entrant boot detected for brick "${id}"`);

    // Ensure hard dependencies are mounted first (e.g. when lazily activating a brick)
    for (const dep of entry.descriptor.requires ?? []) {
      if (!this.isMounted(dep)) await this.mountBrick(dep);
    }

    entry.state = 'booting';
    try {
      if (!entry.loaded && 'load' in entry.descriptor) {
        entry.loaded = await entry.descriptor.load();
      }
      const brick = entry.loaded!;
      const parsedConfig = brick.configSchema.parse(this.configs[id] ?? {});
      const controller = new AbortController();
      entry.controller = controller;

      const ctx: BrickContext<any> = {
        brickId: id,
        config: parsedConfig,
        signal: controller.signal,
        getCapability: async <T = unknown>(name: string) => this.getCapability<T>(name),
        hasCapability: (name: string) => this.hasCapability(name),
        publish: (topic, payload, meta) =>
          this.bus.publish(topic, payload, { ...meta, principal: meta?.principal ?? id }, controller.signal),
        subscribe: (topic, listener) => {
          const unsub = this.bus.subscribe(topic, listener);
          entry.unsubscribers.push(unsub);
          return unsub;
        },
        assertPermission: (check) => assertBrickPermission(id, brick.permissions, check),
        registerTool: (name, tool) => {
          if (this.tools.has(name)) {
            throw new Error(`Tool "${name}" is already registered by brick "${this.tools.get(name)!.brickId}"`);
          }
          this.tools.set(name, { brickId: id, tool });
          const unregister = () => {
            if (this.tools.get(name)?.brickId === id) this.tools.delete(name);
          };
          entry.unsubscribers.push(unregister);
          return unregister;
        },
        log: (level, message) => this.logger(id, level, message),
      };

      const handle = await brick.mount(ctx);
      entry.handle = handle;
      entry.state = 'mounted';
      this.bootOrder.push(id);
      return handle;
    } catch (err) {
      entry.state = 'registered';
      entry.controller?.abort();
      for (const unsub of entry.unsubscribers.splice(0)) unsub();
      throw err;
    }
  }
}
