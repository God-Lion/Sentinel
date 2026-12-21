/**
 * Dual-Role MCP Server Mode for `agent_pipline`.
 *
 * Exposes `agent_pipline`'s memory, blast-radius graph, and board tools over
 * loopback stdio (or any MCP SDK Transport) so external editors (Claude Code,
 * Cursor, VS Code) and peer agents can invoke them with attenuated capability
 * tokens enforced on every call.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  verifyCapabilityAction,
  type SignedCapabilityToken,
} from '../../security/capabilities.js';
import { calculateBlastRadius } from '../graphify/synapses.js';

export interface McpServerToolDeps {
  /** Shared HMAC secret used to verify capability tokens when `requireCapability` is true. */
  capabilitySecret?: string;
  /** When true, every tool call must present a valid signed capability token. */
  requireCapability?: boolean;
  /** Memory search handler (defaults to empty array when no store is wired). */
  searchMemory?: (query: string, limit: number) => Promise<Array<{ id: string; text: string; score?: number }>>;
  /** Board task lister (defaults to empty array when no board is wired). */
  listBoardTasks?: (status?: string, limit?: number) => Promise<Array<{ id: string; title: string; status: string }>>;
  /** Workspace root for blast-radius queries. */
  workspaceRoot?: string;
}

const CapabilityArgSchema = z
  .object({
    v: z.literal(2),
    tokenId: z.string(),
    parentTokenId: z.string().optional(),
    agentId: z.string(),
    fsGlobs: z.array(z.string()),
    egressDomains: z.array(z.string()),
    mode: z.enum(['read', 'write']),
    maxTokens: z.number(),
    issuedAt: z.number(),
    expiresAt: z.number(),
    stepUpVerifiedAt: z.number().optional(),
    signature: z.string(),
  })
  .optional();

function checkCapabilityGate(
  deps: McpServerToolDeps,
  token: SignedCapabilityToken | undefined,
  path?: string
): { ok: true } | { ok: false; error: string } {
  if (!deps.requireCapability) return { ok: true };
  if (!deps.capabilitySecret) return { ok: false, error: 'MCP server capabilitySecret is not configured' };
  if (!token) return { ok: false, error: 'Missing required signed capabilityToken' };
  const verdict = verifyCapabilityAction(token, { kind: 'fs_read', path }, deps.capabilitySecret);
  return verdict.ok ? { ok: true } : { ok: false, error: `${verdict.code}: ${verdict.error}` };
}

function textResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Creates an `McpServer` instance wired to `agent_pipline` tools with optional capability gating. */
export function createAgentPipelineMcpServer(deps: McpServerToolDeps = {}): McpServer {
  const server = new McpServer({
    name: 'agent_pipline',
    version: '1.0.0',
  });

  server.registerTool(
    'memory_search',
    {
      description: 'Search agent_pipline hybrid memory (FTS5 + vector RRF).',
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).default(5),
        capabilityToken: CapabilityArgSchema,
      },
    },
    async ({ query, limit, capabilityToken }) => {
      const gate = checkCapabilityGate(deps, capabilityToken);
      if (!gate.ok) return textResult({ error: gate.error }, true);
      const hits = deps.searchMemory ? await deps.searchMemory(query, limit) : [];
      return textResult({ query, count: hits.length, hits });
    }
  );

  server.registerTool(
    'blast_radius',
    {
      description: 'Compute bounded O(V_local + E_local) AST blast radius for target files or symbols.',
      inputSchema: {
        targets: z.array(z.string().min(1)).min(1).max(20),
        maxDepth: z.number().int().min(1).max(4).default(2),
        capabilityToken: CapabilityArgSchema,
      },
    },
    async ({ targets, maxDepth, capabilityToken }) => {
      for (const t of targets) {
        const gate = checkCapabilityGate(deps, capabilityToken, t);
        if (!gate.ok) return textResult({ error: gate.error }, true);
      }
      const assessment = await calculateBlastRadius(targets, {
        root: deps.workspaceRoot,
        maxDepth,
      });
      return textResult(assessment);
    }
  );

  server.registerTool(
    'board_list_tasks',
    {
      description: 'List tasks from the agent_pipline board.',
      inputSchema: {
        status: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
        capabilityToken: CapabilityArgSchema,
      },
    },
    async ({ status, limit, capabilityToken }) => {
      const gate = checkCapabilityGate(deps, capabilityToken);
      if (!gate.ok) return textResult({ error: gate.error }, true);
      const tasks = deps.listBoardTasks ? await deps.listBoardTasks(status, limit) : [];
      return textResult({ count: tasks.length, tasks });
    }
  );

  return server;
}

/** Starts the `agent_pipline` MCP server on stdio (for Claude Code, Cursor, VS Code, or local agents). */
export async function startStdioMcpServer(deps: McpServerToolDeps = {}): Promise<McpServer> {
  const server = createAgentPipelineMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
