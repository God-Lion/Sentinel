/**
 * Lazy LegoBrick descriptors for protocol & edge leaf subsystems:
 * `proto:mcp-server`, `proto:lsp`, `proto:acp`, `voice:duplex`, and `home:actuator`.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';

export const mcpClientBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'proto:mcp-client',
  version: '1.0.0',
  provides: ['proto:mcp-client'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const bridgeMod = await import('../../tools/mcp/bridge.js');
    return {
      id: 'proto:mcp-client',
      version: '1.0.0',
      provides: ['proto:mcp-client'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'proto:mcp-client': bridgeMod },
          health: () => ({ status: 'ok', detail: 'mcp-bridge' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const mcpServerBrick: LazyBrickDescriptor<{
  requireCapability: boolean;
  capabilitySecret?: string;
  workspaceRoot?: string;
}> = {
  id: 'proto:mcp-server',
  version: '1.0.0',
  provides: ['proto:mcp-server'],
  activation: 'lazy',
  permissions: [{ kind: 'fs', mode: 'read', globs: ['src/**'] }],
  envKeys: ['PIPELINE_A2A_CONTEXT_SECRET'],
  load: async (): Promise<LegoBrick<any>> => {
    const { createAgentPipelineMcpServer } = await import('../../tools/mcp/server.js');
    return {
      id: 'proto:mcp-server',
      version: '1.0.0',
      provides: ['proto:mcp-server'],
      activation: 'lazy',
      permissions: [{ kind: 'fs', mode: 'read', globs: ['src/**'] }],
      envKeys: ['PIPELINE_A2A_CONTEXT_SECRET'],
      configSchema: z
        .object({
          requireCapability: z.boolean().default(false),
          capabilitySecret: z.string().optional(),
          workspaceRoot: z.string().optional(),
        })
        .default({ requireCapability: false }),
      async mount(ctx) {
        const server = createAgentPipelineMcpServer(ctx.config);
        return {
          exports: { 'proto:mcp-server': server },
          health: () => ({ status: 'ok' }),
          dispose: async () => {
            await server.close();
          },
        };
      },
    };
  },
};

export const lspBrick: LazyBrickDescriptor<{ requestTimeoutMs: number }> = {
  id: 'proto:lsp',
  version: '1.0.0',
  provides: ['proto:lsp'],
  activation: 'lazy',
  permissions: [{ kind: 'fs', mode: 'read', globs: ['**'] }],
  load: async (): Promise<LegoBrick<any>> => {
    const { LspClient } = await import('../../tools/lsp/client.js');
    return {
      id: 'proto:lsp',
      version: '1.0.0',
      provides: ['proto:lsp'],
      activation: 'lazy',
      permissions: [{ kind: 'fs', mode: 'read', globs: ['**'] }],
      configSchema: z.object({ requestTimeoutMs: z.number().int().positive().default(10_000) }).default({ requestTimeoutMs: 10_000 }),
      async mount(ctx) {
        const activeClients: Array<{ shutdown(): Promise<void> }> = [];
        const factory = {
          spawn(command: string, args: string[], cwd?: string) {
            const client = LspClient.spawn(command, args, cwd, ctx.config.requestTimeoutMs);
            activeClients.push(client);
            return client;
          },
        };
        return {
          exports: { 'proto:lsp': factory },
          health: () => ({ status: 'ok', detail: `${activeClients.length} active LSP client(s)` }),
          dispose: async () => {
            await Promise.all(activeClients.splice(0).map((c) => c.shutdown()));
          },
        };
      },
    };
  },
};

export const acpLedgerBrick: LazyBrickDescriptor<{ dbPath: string }> = {
  id: 'proto:acp',
  version: '1.0.0',
  provides: ['proto:acp'],
  activation: 'lazy',
  permissions: [{ kind: 'db', tables: ['acp_events'] }],
  load: async (): Promise<LegoBrick<any>> => {
    const { AcpReplayLedger } = await import('../../acp/ledger.js');
    return {
      id: 'proto:acp',
      version: '1.0.0',
      provides: ['proto:acp'],
      activation: 'lazy',
      permissions: [{ kind: 'db', tables: ['acp_events'] }],
      configSchema: z.object({ dbPath: z.string().default(':memory:') }).default({ dbPath: ':memory:' }),
      async mount(ctx) {
        ctx.assertPermission({ kind: 'db', table: 'acp_events' });
        const ledger = new AcpReplayLedger(ctx.config.dbPath);
        return {
          exports: { 'proto:acp': ledger },
          health: () => ({ status: 'ok' }),
          dispose: () => {
            ledger.close();
          },
        };
      },
    };
  },
};

export const voiceDuplexBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'voice:duplex',
  version: '1.0.0',
  provides: ['voice:duplex'],
  activation: 'lazy',
  permissions: [],
  envKeys: ['PIPELINE_VOICE_STT', 'PIPELINE_VOICE_TTS'],
  load: async (): Promise<LegoBrick<any>> => {
    const voiceMod = await import('../../voice/index.js');
    return {
      id: 'voice:duplex',
      version: '1.0.0',
      provides: ['voice:duplex'],
      activation: 'lazy',
      permissions: [],
      envKeys: ['PIPELINE_VOICE_STT', 'PIPELINE_VOICE_TTS'],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'voice:duplex': voiceMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const homeActuatorBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'home:actuator',
  version: '1.0.0',
  provides: ['home:actuator'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<any>> => {
    const homeMod = await import('../../home/index.js');
    return {
      id: 'home:actuator',
      version: '1.0.0',
      provides: ['home:actuator'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'home:actuator': homeMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const daemonBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'proc:daemon',
  version: '1.0.0',
  provides: ['proc:daemon'],
  activation: 'lazy',
  permissions: [],
  envKeys: ['PIPELINE_DAEMON', 'GITHUB_REPOSITORY', 'EMAIL_HOST'],
  load: async (): Promise<LegoBrick<any>> => {
    const daemonMod = await import('../../daemon/index.js');
    return {
      id: 'proc:daemon',
      version: '1.0.0',
      provides: ['proc:daemon'],
      activation: 'lazy',
      permissions: [],
      envKeys: ['PIPELINE_DAEMON', 'GITHUB_REPOSITORY', 'EMAIL_HOST'],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'proc:daemon': daemonMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const teachingBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'ext:teaching',
  version: '1.0.0',
  provides: ['ext:teaching'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<any>> => {
    const teachingMod = await import('../../teaching/index.js');
    return {
      id: 'ext:teaching',
      version: '1.0.0',
      provides: ['ext:teaching'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'ext:teaching': teachingMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const skillsLoaderBrick: LazyBrickDescriptor<{ roots: string[] }> = {
  id: 'ext:skills',
  version: '1.0.0',
  provides: ['skills', 'ext:skills'],
  activation: 'lazy',
  permissions: [{ kind: 'fs', mode: 'read', globs: ['**/SKILL.md'] }],
  load: async (): Promise<LegoBrick<any>> => {
    const { ProgressiveSkillLoader } = await import('../../skills/loader.js');
    return {
      id: 'ext:skills',
      version: '1.0.0',
      provides: ['skills', 'ext:skills'],
      activation: 'lazy',
      permissions: [{ kind: 'fs', mode: 'read', globs: ['**/SKILL.md'] }],
      configSchema: z.object({ roots: z.array(z.string()).default([]) }).default({ roots: [] }),
      async mount(ctx) {
        const loader = new ProgressiveSkillLoader();
        if (ctx.config.roots.length > 0) {
          await loader.indexSkills(ctx.config.roots);
        }
        ctx.registerTool('load_skill', {
          name: 'load_skill',
          execute: async ({ id }: { id: string }) => loader.hydrateSkill(id),
        });
        return {
          exports: { skills: loader, 'ext:skills': loader },
          health: () => ({ status: 'ok', detail: `${loader.listIndex().length} indexed skill(s)` }),
          dispose: () => {},
        };
      },
    };
  },
};

export const webFetchBrick: LazyBrickDescriptor<{ maxBytes: number; timeoutMs: number }> = {
  id: 'web:fetch',
  version: '1.0.0',
  provides: ['web:fetch'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<any>> => {
    const { fetchWebMarkdown } = await import('../../tools/web/fetch_markdown.js');
    return {
      id: 'web:fetch',
      version: '1.0.0',
      provides: ['web:fetch'],
      activation: 'lazy',
      permissions: [],
      configSchema: z
        .object({
          maxBytes: z.number().int().positive().default(512 * 1024),
          timeoutMs: z.number().int().positive().default(10_000),
        })
        .default({ maxBytes: 512 * 1024, timeoutMs: 10_000 }),
      async mount(ctx) {
        const fetchFn = (url: string) =>
          fetchWebMarkdown(url, { maxBytes: ctx.config.maxBytes, timeoutMs: ctx.config.timeoutMs, signal: ctx.signal });
        ctx.registerTool('web_fetch_markdown', {
          name: 'web_fetch_markdown',
          execute: async ({ url }: { url: string }) => fetchFn(url),
        });
        return {
          exports: { 'web:fetch': { fetchWebMarkdown: fetchFn } },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const webLinksBrick: LazyBrickDescriptor<{
  maxBytes: number;
  timeoutMs: number;
  maxUrls: number;
  maxRedirects: number;
  cacheTtlMs: number;
}> = {
  id: 'web:links',
  version: '1.0.0',
  provides: ['web:links'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<any>> => {
    const {
      LinkUnfurler,
      extractUrlsFromText,
      stripMarkdownLinkSpans,
      parseLinkMetadata,
      resolveLinkUnfurlScope,
      formatUnfurledLinksBlock,
      enrichInboundLinks,
    } = await import('../../tools/web/links.js');
    return {
      id: 'web:links',
      version: '1.0.0',
      provides: ['web:links'],
      activation: 'lazy',
      permissions: [],
      configSchema: z
        .object({
          maxBytes: z.number().int().positive().default(128 * 1024),
          timeoutMs: z.number().int().positive().default(8_000),
          maxUrls: z.number().int().min(1).max(25).default(5),
          maxRedirects: z.number().int().min(0).max(10).default(5),
          cacheTtlMs: z.number().int().min(0).default(5 * 60 * 1000),
        })
        .default({
          maxBytes: 128 * 1024,
          timeoutMs: 8_000,
          maxUrls: 5,
          maxRedirects: 5,
          cacheTtlMs: 5 * 60 * 1000,
        }),
      async mount(ctx) {
        const unfurler = new LinkUnfurler({
          maxBytes: ctx.config.maxBytes,
          timeoutMs: ctx.config.timeoutMs,
          maxUrls: ctx.config.maxUrls,
          maxRedirects: ctx.config.maxRedirects,
          cacheTtlMs: ctx.config.cacheTtlMs,
          signal: ctx.signal,
        });
        ctx.registerTool('web_unfurl', {
          name: 'web_unfurl',
          execute: async ({ url, text, maxUrls }: { url?: string; text?: string; maxUrls?: number }) => {
            if (url) return unfurler.unfurlUrl(url);
            if (text) return unfurler.unfurlLinksInText(text, { maxUrls });
            return { ok: false, error: 'Provide either a `url` or `text` containing URLs to unfurl.' };
          },
        });
        const api = {
          unfurlUrl: (url: string, opts?: Parameters<typeof unfurler.unfurlUrl>[1]) => unfurler.unfurlUrl(url, opts),
          unfurlLinksInText: (text: string, opts?: Parameters<typeof unfurler.unfurlLinksInText>[1]) =>
            unfurler.unfurlLinksInText(text, opts),
          extractUrlsFromText,
          stripMarkdownLinkSpans,
          parseLinkMetadata,
          resolveLinkUnfurlScope,
          formatUnfurledLinksBlock,
          enrichInboundLinks: (
            ctxArg: Parameters<typeof enrichInboundLinks>[0],
            policy: Parameters<typeof enrichInboundLinks>[1],
            overrides?: Parameters<typeof enrichInboundLinks>[3]
          ) => enrichInboundLinks(ctxArg, policy, unfurler, overrides),
          clearCache: () => unfurler.clearCache(),
          cacheSize: () => unfurler.cacheSize(),
        };
        return {
          exports: { 'web:links': api },
          health: () => ({ status: 'ok', detail: `${unfurler.cacheSize()} cached link(s)` }),
          dispose: () => {
            unfurler.clearCache();
          },
        };
      },
    };
  },
};

export const PROTOCOL_AND_EDGE_LEAF_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  mcpClientBrick,
  mcpServerBrick,
  lspBrick,
  acpLedgerBrick,
  voiceDuplexBrick,
  homeActuatorBrick,
  daemonBrick,
  teachingBrick,
  skillsLoaderBrick,
  webFetchBrick,
  webLinksBrick,
];
