/**
 * Core contracts for the Microkernel + Capability-Scoped Lego Brick architecture.
 *
 * Every brick declares its dependencies, capabilities, activation mode (`eager` | `lazy`),
 * least-privilege permissions, Zod v4 config schema, and optional `envKeys` (for env validation).
 */
import type { z } from 'zod';

export type BrickActivation = 'eager' | 'lazy';

export type BrickPermission =
  | { kind: 'fs'; mode: 'read' | 'write'; globs: string[] }
  | { kind: 'egress'; hosts: string[]; allowLoopback?: boolean }
  | { kind: 'db'; tables: string[] }
  | { kind: 'capability'; name: string }
  | { kind: 'event'; topics: string[] };

export interface BrickHealth {
  status: 'ok' | 'degraded' | 'error';
  detail?: string;
}

export interface BrickHandle {
  /** Cleanly unmounts the brick, releasing handles/timers/sockets and aborting its AbortController. */
  dispose(): Promise<void> | void;
  /** Optional health probe for `/api/health` and `agentp doctor`. */
  health?(): Promise<BrickHealth> | BrickHealth;
  /** Optional capability instance exposed to dependent bricks via `ctx.getCapability(name)`. */
  exports?: Record<string, unknown>;
}

export interface KernelEventEnvelope<TPayload = unknown> {
  topic: string;
  seq: number;
  traceId: string;
  tenantId: string;
  principal: string;
  timestamp: number;
  payload: TPayload;
}

export type KernelEventListener<TPayload = unknown> = (
  event: KernelEventEnvelope<TPayload>,
  signal: AbortSignal
) => Promise<void> | void;

export interface BrickStepHandler {
  readonly kind: string;
  parse(raw: unknown, ctx: any): any;
  exec(step: any, ctx: any): Promise<any>;
  validate?: (step: any) => string[];
}

export interface BrickContext<TConfig = unknown> {
  readonly brickId: string;
  readonly config: TConfig;
  readonly signal: AbortSignal;
  /** Capability-scoped HTTP fetch enforcing manifest egress hosts, SSRF CIDR blocks, and redirect hops. */
  readonly fetch: typeof globalThis.fetch;
  /** Resolves a capability provided by an already-mounted brick (enforcing declared permissions). */
  getCapability<T = unknown>(name: string): Promise<T>;
  /** Checks whether a capability is registered (without activating lazy bricks). */
  hasCapability(name: string): boolean;
  /** Publishes a typed event onto the kernel's bounded ring-buffer bus. */
  publish<TPayload = unknown>(topic: string, payload: TPayload, meta?: { traceId?: string; tenantId?: string; principal?: string }): KernelEventEnvelope<TPayload>;
  /** Subscribes to a kernel event topic (auto-unsubscribed when the brick disposes). */
  subscribe<TPayload = unknown>(topic: string, listener: KernelEventListener<TPayload>): () => void;
  /** Verifies whether this brick's manifest allows a specific permission check. */
  assertPermission(check: { kind: 'fs'; mode: 'read' | 'write'; path: string } | { kind: 'egress'; host: string } | { kind: 'db'; table: string }): void;
  /** Registers an agent-callable tool owned by this brick (automatically removed on dispose). */
  registerTool(name: string, tool: unknown): () => void;
  /** Registers a workflow step handler owned by this brick (automatically unregistered on dispose). */
  registerStepHandler(handler: BrickStepHandler): () => void;
  /** Structured brick-scoped logger. */
  log(level: 'info' | 'warn' | 'error', message: string): void;
}

export interface LegoBrick<TConfig = unknown> {
  id: string;
  version: string;
  /** Hard dependency brick IDs (topologically booted before this brick). */
  requires?: string[];
  /** Soft dependency brick IDs (attached if present in the active kit, skipped otherwise). */
  optionalRequires?: string[];
  /** Capability strings this brick provides (e.g. `"memory"`, `"channel:discord"`, `"proto:lsp"`). */
  provides?: string[];
  /** `lazy` bricks incur zero boot cost until a route, tool, command, or capability lookup activates them. */
  activation: BrickActivation;
  /** Least-privilege manifest enforced by the kernel's Capability Guard. */
  permissions: BrickPermission[];
  /** Environment variable names this brick uses (for `env_documented` checks). */
  envKeys?: string[];
  /** Zod v4 schema for validating brick configuration (single source of truth). */
  configSchema: z.ZodType<TConfig>;
  /** Mounts the brick using its scoped context. */
  mount(ctx: BrickContext<TConfig>): Promise<BrickHandle>;
}

/** Lazy brick descriptor: defers `import()` until activation. */
export interface LazyBrickDescriptor<TConfig = unknown> {
  id: string;
  version: string;
  requires?: string[];
  optionalRequires?: string[];
  provides?: string[];
  activation: 'lazy';
  permissions: BrickPermission[];
  envKeys?: string[];
  load: () => Promise<LegoBrick<TConfig>>;
}
