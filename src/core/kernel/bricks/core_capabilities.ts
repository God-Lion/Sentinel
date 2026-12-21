/**
 * Core Capability Bricks — replaces eager module singletons (`use*()`) and
 * monolithic `APP_TOOLS` bundles with capability-scoped, disposable Lego bricks.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';
import { SqliteStorageAdapter, PostgresRlsStorageAdapter, type PgPoolLike } from '../../storage/adapter.js';
import { LocalVectorClient } from '../../memory/mnemory/storage/local_vector.js';
import { TurnBus } from '../../channels/turn_bus.js';

export const sqliteStoreBrick: LegoBrick<{ dbPath: string }> = {
  id: 'store:sqlite',
  version: '1.0.0',
  provides: ['storage', 'store:sqlite'],
  activation: 'eager',
  permissions: [{ kind: 'db', tables: ['kv_records'] }],
  envKeys: ['PIPELINE_DB_DIR', 'PIPELINE_DATA_DIR_MODE', 'PIPELINE_DB_KEY'],
  configSchema: z.object({ dbPath: z.string().default(':memory:') }).default({ dbPath: ':memory:' }),
  async mount(ctx) {
    ctx.assertPermission({ kind: 'db', table: 'kv_records' });
    const adapter = new SqliteStorageAdapter(ctx.config.dbPath);
    return {
      exports: { storage: adapter, 'store:sqlite': adapter },
      health: () => ({ status: 'ok', detail: `sqlite:${ctx.config.dbPath}` }),
      dispose: async () => {
        await adapter.close();
      },
    };
  },
};

export const postgresStoreBrick: LazyBrickDescriptor<{ pool?: PgPoolLike }> = {
  id: 'store:postgres',
  version: '1.0.0',
  provides: ['store:postgres'],
  activation: 'lazy',
  permissions: [{ kind: 'db', tables: ['kv_records'] }],
  envKeys: ['DATABASE_URL'],
  load: async () => ({
    id: 'store:postgres',
    version: '1.0.0',
    provides: ['store:postgres'],
    activation: 'lazy',
    permissions: [{ kind: 'db', tables: ['kv_records'] }],
    envKeys: ['DATABASE_URL'],
    configSchema: z.object({ pool: z.custom<PgPoolLike>().optional() }).default({}),
    async mount(ctx) {
      if (!ctx.config.pool) {
        throw new Error('NOT_CONFIGURED: store:postgres requires a PgPoolLike instance in brickConfigs["store:postgres"].pool');
      }
      ctx.assertPermission({ kind: 'db', table: 'kv_records' });
      const adapter = new PostgresRlsStorageAdapter(ctx.config.pool);
      return {
        exports: { 'store:postgres': adapter },
        health: () => ({ status: 'ok', detail: 'postgres-rls' }),
        dispose: async () => {
          await adapter.close();
        },
      };
    },
  }),
};

export const hybridMemoryBrick: LegoBrick<{ dbPath: string }> = {
  id: 'mem:hybrid',
  version: '1.0.0',
  requires: ['store:sqlite'],
  provides: ['memory', 'mem:hybrid'],
  activation: 'eager',
  permissions: [{ kind: 'db', tables: ['vector_points', 'vector_points_fts'] }],
  envKeys: ['PIPELINE_VECTOR_DB'],
  configSchema: z.object({ dbPath: z.string().default(':memory:') }).default({ dbPath: ':memory:' }),
  async mount(ctx) {
    ctx.assertPermission({ kind: 'db', table: 'vector_points' });
    const client = new LocalVectorClient(ctx.config.dbPath);
    ctx.registerTool('memory_hybrid_search', {
      name: 'memory_hybrid_search',
      execute: async (args: { collection?: string; text?: string; vector?: number[]; limit?: number }) =>
        client.hybridSearch(args.collection ?? 'memories', {
          text: args.text,
          vector: args.vector,
          limit: args.limit ?? 5,
        }),
    });
    return {
      exports: { memory: client, 'mem:hybrid': client },
      health: () => ({ status: 'ok', detail: 'fts5+int8+rrf' }),
      dispose: () => {
        client.close();
      },
    };
  },
};

export const turnBusBrick: LegoBrick<{ maxInflight: number; defaultDeadlineMs: number }> = {
  id: 'chan:bus',
  version: '1.0.0',
  provides: ['turn-bus', 'chan:bus'],
  activation: 'eager',
  permissions: [{ kind: 'event', topics: ['board.task.running', 'slm.busy'] }],
  configSchema: z
    .object({
      maxInflight: z.number().int().positive().default(64),
      defaultDeadlineMs: z.number().int().positive().default(30_000),
    })
    .default({ maxInflight: 64, defaultDeadlineMs: 30_000 }),
  async mount(ctx) {
    const bus = new TurnBus(ctx.config);
    // Decouples board <-> slm_dispatcher via kernel event indirection (no circular imports)
    let slmBusy = false;
    ctx.subscribe<{ busy: boolean }>('board.task.running', (ev) => {
      slmBusy = Boolean(ev.payload?.busy);
      ctx.publish('slm.busy', { busy: slmBusy }, { traceId: ev.traceId, tenantId: ev.tenantId });
    });
    return {
      exports: {
        'turn-bus': bus,
        'chan:bus': { bus, isSlmBusy: () => slmBusy },
      },
      health: () => ({ status: 'ok', detail: `inflight=${bus.stats.inflight}/${bus.stats.maxInflight}` }),
      dispose: () => {},
    };
  },
};

export const identityBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'sec:identity',
  version: '1.0.0',
  provides: ['identity', 'sec:identity'],
  activation: 'lazy',
  permissions: [],
  load: async () => {
    const dpop = await import('../../security/dpop.js');
    return {
      id: 'sec:identity',
      version: '1.0.0',
      provides: ['identity', 'sec:identity'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        const replayCache = new dpop.DpopReplayCache();
        const api = { ...dpop, replayCache };
        return {
          exports: { identity: api, 'sec:identity': api },
          health: () => ({ status: 'ok', detail: 'ed25519+dpop' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const egressProxyBrick: LazyBrickDescriptor<{ autoStart: boolean; port: number }> = {
  id: 'sec:egress-proxy',
  version: '1.0.0',
  provides: ['egress-proxy', 'sec:egress-proxy'],
  activation: 'lazy',
  permissions: [],
  load: async () => {
    const { CredentialEgressProxy } = await import('../../security/egress_proxy.js');
    return {
      id: 'sec:egress-proxy',
      version: '1.0.0',
      provides: ['egress-proxy', 'sec:egress-proxy'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({ autoStart: z.boolean().default(false), port: z.number().int().nonnegative().default(0) }).default({ autoStart: false, port: 0 }),
      async mount(ctx) {
        const proxy = new CredentialEgressProxy();
        if (ctx.config.autoStart) await proxy.start(ctx.config.port);
        return {
          exports: { 'egress-proxy': proxy, 'sec:egress-proxy': proxy },
          health: () => ({ status: 'ok' }),
          dispose: async () => {
            await proxy.stop();
          },
        };
      },
    };
  },
};

export const remoteComputeBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'compute:remote',
  version: '1.0.0',
  requires: ['sec:identity'],
  provides: ['worker-transport', 'compute:remote'],
  activation: 'lazy',
  permissions: [],
  load: async () => {
    const workers = await import('../../workers/transport.js');
    return {
      id: 'compute:remote',
      version: '1.0.0',
      requires: ['sec:identity'],
      provides: ['worker-transport', 'compute:remote'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'worker-transport': workers, 'compute:remote': workers },
          health: () => ({ status: 'ok', detail: 'mutual-ed25519' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const secPairingBrick: LazyBrickDescriptor<{ dbPath: string }> = {
  id: 'sec:pairing',
  version: '1.0.0',
  requires: ['sec:identity'],
  provides: ['pairing', 'sec:pairing'],
  activation: 'lazy',
  permissions: [{ kind: 'db', tables: ['paired_devices'] }],
  load: async (): Promise<LegoBrick<{ dbPath: string }>> => {
    const { DevicePairingService } = await import('../../security/pairing.js');
    return {
      id: 'sec:pairing',
      version: '1.0.0',
      requires: ['sec:identity'],
      provides: ['pairing', 'sec:pairing'],
      activation: 'lazy',
      permissions: [{ kind: 'db', tables: ['paired_devices'] }],
      configSchema: z.object({ dbPath: z.string().default(':memory:') }).default({ dbPath: ':memory:' }),
      async mount(ctx) {
        ctx.assertPermission({ kind: 'db', table: 'paired_devices' });
        const service = new DevicePairingService({
          dbPath: ctx.config.dbPath,
          onAudit: (ev) => ctx.publish('security.pairing.audit', ev),
        });
        return {
          exports: { pairing: service, 'sec:pairing': service },
          health: () => ({ status: 'ok', detail: `${service.listDevices().length} paired device(s)` }),
          dispose: () => {
            service.close();
          },
        };
      },
    };
  },
};

export const nodeHostBrick: LazyBrickDescriptor<{
  nodeId?: string;
  workspaceRoot?: string;
  requireCapability: boolean;
  capabilitySecret?: string;
  allowedTools?: string[];
  maxOutputBytes: number;
  defaultTimeoutMs: number;
}> = {
  id: 'compute:node-host',
  version: '1.0.0',
  requires: ['sec:identity', 'compute:remote'],
  provides: ['node-host', 'compute:node-host'],
  activation: 'lazy',
  permissions: [],
  envKeys: ['PIPELINE_A2A_CONTEXT_SECRET'],
  load: async () => {
    const mod = await import('../../workers/node_host.js');
    return {
      id: 'compute:node-host',
      version: '1.0.0',
      requires: ['sec:identity', 'compute:remote'],
      provides: ['node-host', 'compute:node-host'],
      activation: 'lazy',
      permissions: [],
      envKeys: ['PIPELINE_A2A_CONTEXT_SECRET'],
      configSchema: z
        .object({
          nodeId: z.string().optional(),
          workspaceRoot: z.string().optional(),
          requireCapability: z.boolean().default(false),
          capabilitySecret: z.string().optional(),
          allowedTools: z.array(z.string()).optional(),
          maxOutputBytes: z.number().int().positive().default(256 * 1024),
          defaultTimeoutMs: z.number().int().positive().default(15_000),
        })
        .default({
          requireCapability: false,
          maxOutputBytes: 256 * 1024,
          defaultTimeoutMs: 15_000,
        }),
      async mount(ctx) {
        const host = new mod.RemoteNodeHost({
          nodeId: ctx.config.nodeId,
          workspaceRoot: ctx.config.workspaceRoot,
          requireCapability: ctx.config.requireCapability,
          capabilitySecret: ctx.config.capabilitySecret ?? process.env.PIPELINE_A2A_CONTEXT_SECRET,
          allowedTools: ctx.config.allowedTools,
          maxOutputBytes: ctx.config.maxOutputBytes,
          defaultTimeoutMs: ctx.config.defaultTimeoutMs,
        });
        ctx.registerTool('node_host_list_tools', {
          name: 'node_host_list_tools',
          execute: async () => ({ nodeId: host.nodeId, tools: host.listTools() }),
        });
        ctx.registerTool('node_host_call_tool', {
          name: 'node_host_call_tool',
          execute: async ({ name, args }: { name: string; args?: Record<string, unknown> }) =>
            host.invokeTool(name, args ?? {}, { signal: ctx.signal }),
        });
        const api = {
          host,
          RemoteNodeHost: mod.RemoteNodeHost,
          RemoteNodeClient: mod.RemoteNodeClient,
          resolveConfinedWorkspacePath: mod.resolveConfinedWorkspacePath,
        };
        return {
          exports: { 'node-host': api, 'compute:node-host': api },
          health: () => ({ status: 'ok', detail: `${host.nodeId} (${host.listTools().length} tool(s))` }),
          dispose: async () => {
            await host.stop();
          },
        };
      },
    };
  },
};

export const CORE_CAPABILITY_BRICKS = [
  sqliteStoreBrick,
  postgresStoreBrick,
  hybridMemoryBrick,
  turnBusBrick,
  identityBrick,
  secPairingBrick,
  egressProxyBrick,
  remoteComputeBrick,
  nodeHostBrick,
] as const;
