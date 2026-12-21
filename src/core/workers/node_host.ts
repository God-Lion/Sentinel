/**
 * Remote Node MCP Host (`compute:node-host`).
 *
 * Exposes node-local tools and workspace capabilities over:
 * 1. Mutual-Ed25519 DPoP authenticated `RemoteEd25519WorkerDaemon` (`compute:remote`)
 *    for coordinator <-> remote node RPC (`node.ping`, `mcp.tools.list`, `mcp.tools.call`), and
 * 2. An `@modelcontextprotocol/sdk` `McpServer` facade for direct MCP clients.
 *
 * Security invariants:
 * - Fail-closed path confinement to `workspaceRoot` (blocks `..` traversal and symlink escapes).
 * - Optional per-call signed capability token verification (`verifyCapabilityAction`).
 * - Explicit tool allowlist (`allowedTools`) when restricting exposed node tools.
 * - Strict output byte caps, deadlines, and `AbortSignal` propagation.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  verifyCapabilityAction,
  type SignedCapabilityToken,
} from '../security/capabilities.js';
import type { DeviceKeyPair, DpopKey } from '../security/dpop.js';
import {
  LocalWorkerTransport,
  RemoteEd25519WorkerDaemon,
  type ArtifactDelta,
  type WorkerTaskHandler,
  type WorkerTaskRequest,
  type WorkerTransport,
} from './transport.js';

export type NodeToolActionKind = 'none' | 'fs_read' | 'fs_write';

export interface NodeToolContext {
  nodeId: string;
  workspaceRoot?: string;
  signal: AbortSignal;
  artifactDeltas?: ArtifactDelta[];
}

export interface NodeToolDefinition {
  name: string;
  description: string;
  /** Capability check kind enforced when `requireCapability` is enabled (default `'none'`). */
  requiredAction?: NodeToolActionKind;
  /** Optional Zod shape for MCP server registration. */
  inputSchema?: Record<string, z.ZodTypeAny>;
  execute: (args: Record<string, unknown>, ctx: NodeToolContext) => Promise<unknown>;
}

export interface NodeToolDescriptor {
  name: string;
  description: string;
  requiredAction: NodeToolActionKind;
}

export interface RemoteNodeHostOptions {
  nodeId?: string;
  workspaceRoot?: string;
  /** When true, every tool call must carry a valid signed capability token. */
  requireCapability?: boolean;
  /** Shared HMAC secret used to verify capability tokens when `requireCapability` is true. */
  capabilitySecret?: string;
  /** Optional allowlist of tool names permitted to run on this node. */
  allowedTools?: readonly string[];
  /** Maximum UTF-8 byte length returned by built-in file reads (default 256 KiB). */
  maxOutputBytes?: number;
  /** Default per-call timeout in ms (default 15s). */
  defaultTimeoutMs?: number;
  /** Whether to register default read-only node tools (`node_info`, `node_read_file`, `node_list_dir`). Default `true`. */
  registerDefaultTools?: boolean;
}

export interface RemoteNodeDaemonAuth {
  workerIdentity: DeviceKeyPair;
  coordinatorIssuerPublicKey: DpopKey;
  maxBodyBytes?: number;
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Resolves `relPath` strictly inside `workspaceRoot`, rejecting path traversal
 * and symlink escapes outside the root.
 */
export async function resolveConfinedWorkspacePath(
  workspaceRoot: string,
  relPath: string
): Promise<string> {
  if (!relPath || relPath.includes('\0')) {
    throw new Error('Invalid path');
  }
  const realRoot = await fs.realpath(path.resolve(workspaceRoot));
  const candidate = path.resolve(realRoot, relPath);
  const rel = path.relative(realRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${relPath}" escapes workspaceRoot`);
  }
  const realTarget = await fs.realpath(candidate);
  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Resolved path "${relPath}" escapes workspaceRoot via symlink`);
  }
  return realTarget;
}

function checkNodeCapability(
  options: { requireCapability: boolean; capabilitySecret?: string },
  actionKind: NodeToolActionKind,
  token: SignedCapabilityToken | undefined,
  targetPath?: string
): { ok: true } | { ok: false; error: string } {
  if (!options.requireCapability) return { ok: true };
  if (!options.capabilitySecret) return { ok: false, error: 'NodeHost capabilitySecret is not configured' };
  if (!token) return { ok: false, error: 'Missing required signed capabilityToken' };

  const kind = actionKind === 'fs_write' ? 'fs_write' : 'fs_read';
  const verdict = verifyCapabilityAction(token, { kind, path: targetPath }, options.capabilitySecret);
  return verdict.ok ? { ok: true } : { ok: false, error: `${verdict.code}: ${verdict.error}` };
}

/**
 * Hosts node-local MCP tools and serves them over both `RemoteEd25519WorkerDaemon`
 * and an `@modelcontextprotocol/sdk` `McpServer`.
 */
export class RemoteNodeHost {
  readonly nodeId: string;
  readonly workspaceRoot?: string;
  private readonly requireCapability: boolean;
  private readonly capabilitySecret?: string;
  private readonly allowedTools?: ReadonlySet<string>;
  private readonly maxOutputBytes: number;
  private readonly defaultTimeoutMs: number;
  private readonly tools = new Map<string, NodeToolDefinition>();
  private daemon: RemoteEd25519WorkerDaemon | null = null;
  private readonly startedAt = Date.now();

  constructor(options: RemoteNodeHostOptions = {}) {
    this.nodeId = options.nodeId ?? `node-${os.hostname()}`;
    this.workspaceRoot = options.workspaceRoot;
    this.requireCapability = options.requireCapability ?? false;
    this.capabilitySecret = options.capabilitySecret;
    this.allowedTools = options.allowedTools ? new Set(options.allowedTools) : undefined;
    this.maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    this.defaultTimeoutMs = Math.max(200, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);

    if (options.registerDefaultTools !== false) {
      this.registerBuiltInTools();
    }
  }

  private registerBuiltInTools(): void {
    this.registerTool({
      name: 'node_info',
      description: 'Returns remote node identity, platform info, uptime, and available tools.',
      requiredAction: 'none',
      inputSchema: {},
      execute: async () => ({
        nodeId: this.nodeId,
        platform: process.platform,
        arch: process.arch,
        uptimeMs: Date.now() - this.startedAt,
        hasWorkspaceRoot: Boolean(this.workspaceRoot),
        tools: this.listTools().map((t) => t.name),
      }),
    });

    this.registerTool({
      name: 'node_read_file',
      description: 'Reads a UTF-8 file confined strictly inside the remote node workspaceRoot.',
      requiredAction: 'fs_read',
      inputSchema: {
        path: z.string().min(1),
        maxBytes: z.number().int().min(1).max(this.maxOutputBytes).optional(),
      },
      execute: async (args) => {
        if (!this.workspaceRoot) {
          throw new Error('node_read_file is unavailable: workspaceRoot is not configured');
        }
        const relPath = String(args.path ?? '');
        const resolved = await resolveConfinedWorkspacePath(this.workspaceRoot, relPath);
        const cap = Math.min(
          typeof args.maxBytes === 'number' && args.maxBytes > 0 ? Math.floor(args.maxBytes) : this.maxOutputBytes,
          this.maxOutputBytes
        );
        const buf = await fs.readFile(resolved);
        const truncated = buf.length > cap;
        const slice = truncated ? buf.subarray(0, cap) : buf;
        return {
          path: relPath,
          byteLength: slice.length,
          truncated,
          content: slice.toString('utf8'),
        };
      },
    });

    this.registerTool({
      name: 'node_list_dir',
      description: 'Lists directory entries confined strictly inside the remote node workspaceRoot.',
      requiredAction: 'fs_read',
      inputSchema: {
        path: z.string().default('.'),
      },
      execute: async (args) => {
        if (!this.workspaceRoot) {
          throw new Error('node_list_dir is unavailable: workspaceRoot is not configured');
        }
        const relPath = String(args.path ?? '.');
        const resolved = await resolveConfinedWorkspacePath(this.workspaceRoot, relPath);
        const entries = await fs.readdir(resolved, { withFileTypes: true });
        return {
          path: relPath,
          entries: entries
            .slice(0, 200)
            .map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other' })),
        };
      },
    });
  }

  registerTool(tool: NodeToolDefinition): void {
    this.tools.set(tool.name, {
      ...tool,
      requiredAction: tool.requiredAction ?? 'none',
    });
  }

  unregisterTool(name: string): boolean {
    return this.tools.delete(name);
  }

  listTools(): NodeToolDescriptor[] {
    const out: NodeToolDescriptor[] = [];
    for (const tool of this.tools.values()) {
      if (this.allowedTools && !this.allowedTools.has(tool.name)) continue;
      out.push({
        name: tool.name,
        description: tool.description,
        requiredAction: tool.requiredAction ?? 'none',
      });
    }
    return out;
  }

  async invokeTool(
    name: string,
    args: Record<string, unknown> = {},
    options: {
      capabilityToken?: SignedCapabilityToken;
      signal?: AbortSignal;
      artifactDeltas?: ArtifactDelta[];
    } = {}
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
    if (this.allowedTools && !this.allowedTools.has(name)) {
      return { ok: false, error: `Tool "${name}" is not permitted by node allowlist` };
    }
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, error: `Unknown node tool: "${name}"` };
    }

    const targetPath = typeof args.path === 'string' ? args.path : undefined;
    const gate = checkNodeCapability(
      { requireCapability: this.requireCapability, capabilitySecret: this.capabilitySecret },
      tool.requiredAction ?? 'none',
      options.capabilityToken,
      targetPath
    );
    if (!gate.ok) {
      return { ok: false, error: gate.error };
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error(`Node tool "${name}" timed out after ${this.defaultTimeoutMs}ms`)),
      this.defaultTimeoutMs
    );

    try {
      const result = await tool.execute(args, {
        nodeId: this.nodeId,
        workspaceRoot: this.workspaceRoot,
        signal: controller.signal,
        artifactDeltas: options.artifactDeltas,
      });
      return { ok: true, result };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? String(err) };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Creates a `WorkerTaskHandler` compatible with `LocalWorkerTransport` and `RemoteEd25519WorkerDaemon`. */
  createWorkerHandler(): WorkerTaskHandler {
    return async (req: WorkerTaskRequest, signal: AbortSignal) => {
      switch (req.kind) {
        case 'node.ping':
          return {
            output: {
              ok: true,
              nodeId: this.nodeId,
              platform: process.platform,
              arch: process.arch,
              toolCount: this.listTools().length,
              timestamp: Date.now(),
            },
          };

        case 'mcp.tools.list':
          return {
            output: {
              nodeId: this.nodeId,
              tools: this.listTools(),
            },
          };

        case 'mcp.tools.call': {
          const toolName = String(req.payload.name ?? '');
          const args = (req.payload.args && typeof req.payload.args === 'object'
            ? req.payload.args
            : {}) as Record<string, unknown>;
          const capabilityToken = req.payload.capabilityToken as SignedCapabilityToken | undefined;
          const res = await this.invokeTool(toolName, args, {
            capabilityToken,
            signal,
            artifactDeltas: req.artifactDeltas,
          });
          if (!res.ok) {
            throw new Error(res.error);
          }
          return { output: res.result };
        }

        default:
          throw new Error(`Unsupported node-host task kind: "${req.kind}"`);
      }
    };
  }

  /** Creates a zero-hop in-process `LocalWorkerTransport` backed by this node host. */
  createLocalTransport(): LocalWorkerTransport {
    return new LocalWorkerTransport(this.createWorkerHandler(), this.nodeId);
  }

  /** Starts a mutual-Ed25519 DPoP `RemoteEd25519WorkerDaemon` serving this node host. */
  async startDaemon(auth: RemoteNodeDaemonAuth, port = 0): Promise<string> {
    if (this.daemon) return this.daemon.baseUrl;
    this.daemon = new RemoteEd25519WorkerDaemon({
      workerIdentity: auth.workerIdentity,
      coordinatorIssuerPublicKey: auth.coordinatorIssuerPublicKey,
      handler: this.createWorkerHandler(),
      maxBodyBytes: auth.maxBodyBytes,
    });
    return this.daemon.start(port);
  }

  get daemonBaseUrl(): string | undefined {
    try {
      return this.daemon?.baseUrl;
    } catch {
      return undefined;
    }
  }

  async stop(): Promise<void> {
    if (this.daemon) {
      await this.daemon.stop();
      this.daemon = null;
    }
  }

  /** Creates an `@modelcontextprotocol/sdk` `McpServer` exposing all allowed tools on this node. */
  createMcpServer(): McpServer {
    const server = new McpServer({
      name: `agent_pipline-node-${this.nodeId}`,
      version: '1.0.0',
    });

    for (const desc of this.listTools()) {
      const def = this.tools.get(desc.name)!;
      server.registerTool(
        def.name,
        {
          description: def.description,
          inputSchema: def.inputSchema ?? {},
        },
        async (args: Record<string, unknown>) => {
          const res = await this.invokeTool(def.name, args);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(res.ok ? res.result : { error: res.error }) }],
            ...(res.ok ? {} : { isError: true }),
          };
        }
      );
    }

    return server;
  }
}

/**
 * Typed MCP client over any `WorkerTransport` (`RemoteEd25519WorkerClient` or `LocalWorkerTransport`).
 */
export class RemoteNodeClient {
  private seq = 0;

  constructor(private readonly transport: WorkerTransport) {}

  async ping(signal?: AbortSignal): Promise<{
    ok: boolean;
    nodeId?: string;
    platform?: string;
    arch?: string;
    toolCount?: number;
    error?: string;
  }> {
    const res = await this.transport.dispatch(
      {
        taskId: `node-ping-${++this.seq}`,
        runId: 'node-host',
        kind: 'node.ping',
        payload: {},
      },
      signal
    );
    if (!res.ok) return { ok: false, error: res.error };
    return (res.output as any) ?? { ok: true };
  }

  async listTools(signal?: AbortSignal): Promise<NodeToolDescriptor[]> {
    const res = await this.transport.dispatch(
      {
        taskId: `node-list-${++this.seq}`,
        runId: 'node-host',
        kind: 'mcp.tools.list',
        payload: {},
      },
      signal
    );
    if (!res.ok) {
      throw new Error(res.error ?? 'Failed to list remote node tools');
    }
    const payload = res.output as { tools?: NodeToolDescriptor[] } | undefined;
    return payload?.tools ?? [];
  }

  async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
    options: {
      capabilityToken?: SignedCapabilityToken;
      artifactDeltas?: ArtifactDelta[];
      deadlineMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<{ ok: true; output: T; workerId: string; durationMs: number } | { ok: false; error: string; workerId: string; durationMs: number }> {
    const res = await this.transport.dispatch(
      {
        taskId: `node-call-${++this.seq}`,
        runId: 'node-host',
        kind: 'mcp.tools.call',
        payload: {
          name,
          args,
          ...(options.capabilityToken ? { capabilityToken: options.capabilityToken } : {}),
        },
        artifactDeltas: options.artifactDeltas,
        deadlineMs: options.deadlineMs,
      },
      options.signal
    );
    if (!res.ok) {
      return { ok: false, error: res.error ?? 'Remote node tool call failed', workerId: res.workerId, durationMs: res.durationMs };
    }
    return { ok: true, output: res.output as T, workerId: res.workerId, durationMs: res.durationMs };
  }

  async close(): Promise<void> {
    await this.transport.close();
  }
}
