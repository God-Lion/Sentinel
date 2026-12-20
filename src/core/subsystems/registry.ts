/**
 * Single-owner Supporting Subsystems Registry & HTTP Server Lifecycle Disposer.
 *
 * Replaces scattered `server.on('close', ...)` and `server.on('listening', ...)`
 * registrations across core modules with one idempotent control-plane registry
 * per `http.Server`, keeping `server.listenerCount('close') <= 2` across restarts
 * and eliminating `MaxListenersExceededWarning`.
 */
import type * as http from 'node:http';

export type SubsystemKind =
  | 'telemetry'
  | 'security'
  | 'trust'
  | 'tenancy'
  | 'workspace'
  | 'runtime'
  | 'server'
  | 'feature';

export interface SubsystemHealth {
  ok: boolean;
  status: 'ready' | 'degraded' | 'draining' | 'disposed' | 'stopped';
  detail?: string;
}

export interface SubsystemDescriptor {
  readonly name: string;
  readonly kind: SubsystemKind;
  readonly requiredDb?: string;
  start?: () => void | Promise<void>;
  drain?: (signal?: AbortSignal) => void | Promise<void>;
  health?: () => SubsystemHealth | Promise<SubsystemHealth>;
  dispose?: () => void | Promise<void>;
}

export interface SubsystemRegistryHealth {
  ok: boolean;
  draining: boolean;
  disposed: boolean;
  subsystems: Record<string, SubsystemHealth>;
}

const SERVER_REGISTRIES = new WeakMap<http.Server, SubsystemRegistry>();

export class SubsystemRegistry {
  private readonly descriptors = new Map<string, SubsystemDescriptor>();
  private readonly order: string[] = [];
  private started = false;
  private draining = false;
  private disposed = false;
  private attachedServer: http.Server | null = null;

  /** Registers a subsystem descriptor idempotently by `name`. Returns an idempotent disposer. */
  register(descriptor: SubsystemDescriptor): () => void {
    const existing = this.descriptors.get(descriptor.name);
    if (!existing) {
      this.order.push(descriptor.name);
    }
    this.descriptors.set(descriptor.name, descriptor);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      if (this.descriptors.get(descriptor.name) === descriptor) {
        this.descriptors.delete(descriptor.name);
        const idx = this.order.indexOf(descriptor.name);
        if (idx >= 0) this.order.splice(idx, 1);
      }
    };
  }

  /** Convenience helper for registering a single-owner teardown hook without attaching a new `server.on('close')`. */
  registerDisposer(name: string, dispose: () => void | Promise<void>, kind: SubsystemKind = 'server'): () => void {
    return this.register({ name, kind, dispose });
  }

  /** Convenience helper for registering a startup + teardown pair under one descriptor name. */
  registerLifecycle(
    name: string,
    hooks: Pick<SubsystemDescriptor, 'start' | 'drain' | 'dispose' | 'health' | 'requiredDb'>,
    kind: SubsystemKind = 'feature'
  ): () => void {
    return this.register({ name, kind, ...hooks });
  }

  list(): SubsystemDescriptor[] {
    return this.order
      .map((name) => this.descriptors.get(name))
      .filter((d): d is SubsystemDescriptor => d !== undefined);
  }

  get(name: string): SubsystemDescriptor | undefined {
    return this.descriptors.get(name);
  }

  get size(): number {
    return this.descriptors.size;
  }

  /** Starts all registered subsystems once (idempotent). */
  async startAll(): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;
    for (const descriptor of this.list()) {
      if (!descriptor.start) continue;
      try {
        await descriptor.start();
      } catch {
        // Individual subsystem startup errors are isolated; fail-closed checks run synchronously before listen().
      }
    }
  }

  /** Runs all registered `drain()` hooks once (idempotent). */
  async drainAll(signal?: AbortSignal): Promise<void> {
    if (this.draining || this.disposed) return;
    this.draining = true;
    const reversed = [...this.list()].reverse();
    for (const descriptor of reversed) {
      if (!descriptor.drain) continue;
      if (signal?.aborted) break;
      try {
        await descriptor.drain(signal);
      } catch {
        // Never allow one drain hook to block the remaining subsystems.
      }
    }
  }

  /** Runs all registered `dispose()` hooks in reverse order (idempotent). */
  async disposeAll(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const reversed = [...this.list()].reverse();
    for (const descriptor of reversed) {
      if (!descriptor.dispose) continue;
      try {
        await descriptor.dispose();
      } catch {
        // Every disposer gets a chance to run even if one throws.
      }
    }
  }

  /** Evaluates health of all registered subsystems. */
  async health(): Promise<SubsystemRegistryHealth> {
    const subsystems: Record<string, SubsystemHealth> = {};
    let allOk = !this.disposed;
    for (const descriptor of this.list()) {
      if (this.disposed) {
        subsystems[descriptor.name] = { ok: false, status: 'disposed' };
        continue;
      }
      if (this.draining) {
        subsystems[descriptor.name] = { ok: false, status: 'draining' };
        allOk = false;
        continue;
      }
      if (!descriptor.health) {
        subsystems[descriptor.name] = { ok: true, status: this.started ? 'ready' : 'stopped' };
        continue;
      }
      try {
        const res = await descriptor.health();
        subsystems[descriptor.name] = res;
        if (!res.ok) allOk = false;
      } catch (err) {
        allOk = false;
        subsystems[descriptor.name] = {
          ok: false,
          status: 'degraded',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return { ok: allOk, draining: this.draining, disposed: this.disposed, subsystems };
  }

  /**
   * Attaches this registry to an `http.Server` using at most ONE `listening` listener
   * and ONE `close` listener. Calling `attachToServer` more than once is a no-op.
   */
  attachToServer(server: http.Server): this {
    if (this.attachedServer === server) return this;
    this.attachedServer = server;
    SERVER_REGISTRIES.set(server, this);
    server.once('listening', () => {
      void this.startAll();
    });
    server.once('close', () => {
      void this.disposeAll();
    });
    return this;
  }
}

/** Returns (or creates and attaches) the single-owner `SubsystemRegistry` for `server`. */
export function ensureServerSubsystemRegistry(server: http.Server): SubsystemRegistry {
  const existing = SERVER_REGISTRIES.get(server);
  if (existing) return existing;
  return new SubsystemRegistry().attachToServer(server);
}

/** Returns the `SubsystemRegistry` attached to `server`, if any. */
export function getServerSubsystemRegistry(server: http.Server): SubsystemRegistry | undefined {
  return SERVER_REGISTRIES.get(server);
}

/**
 * Registers a teardown callback against `server`'s single-owner `SubsystemRegistry` when present,
 * or falls back to a single `server.once('close', ...)` listener for standalone test servers.
 */
export function registerServerDisposer(
  server: http.Server,
  name: string,
  dispose: () => void | Promise<void>,
  kind: SubsystemKind = 'server'
): () => void {
  const registry = SERVER_REGISTRIES.get(server);
  if (registry) {
    return registry.registerDisposer(name, dispose, kind);
  }
  const fn = () => {
    void dispose();
  };
  server.once('close', fn);
  return () => {
    server.removeListener('close', fn);
  };
}
