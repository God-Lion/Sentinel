import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { graphifyClientFor, type GraphifyClient } from './client.js';
import { getWorkspaceRoot } from '../../runtime/tools.js';

/**
 * Runs a graph query against the graph of the workspace this run is bound to. A workspace with no graph answers
 * `NO_GRAPH` and says so, rather than showing the agent another project's code as if it were the one it is working on.
 */
async function withWorkspaceGraph<T>(use: (graph: GraphifyClient) => Promise<T>): Promise<T | Record<string, unknown>> {
  const root = getWorkspaceRoot();
  const graph = graphifyClientFor(root);
  await graph.loadGraph();
  if (!graph.hasRealGraph) {
    return {
      status: 'NO_GRAPH',
      workspaceRoot: root,
      message: `No Graphify code graph exists for the connected workspace (${root}), so there is nothing to query. Do not guess from this: inspect the code directly with list_workspace_directory and read_workspace_file.`,
    };
  }
  return use(graph);
}

export const graphifyQueryTool = new FunctionTool({
  name: 'graphify_query',
  description: 'Queries the local deterministic Graphify AST knowledge graph. Returns matched code nodes, file paths, line locations, and induced edges without blind filesystem reads.',
  parameters: z.object({
    query: z.string().describe('Search query for symbol, function, class, or subsystem name'),
    limit: z.number().default(20).describe('Max results to return'),
    community: z.number().optional().describe('Filter by specific community cluster ID'),
  }),
  execute: async ({ query, limit, community }: { query: string; limit?: number; community?: number }) => {
    try {
      return await withWorkspaceGraph(async (graph) => {
      const res = await graph.queryGraph(query, { limit, community });
      return {
        status: 'SUCCESS',
        query: res.query,
        totalMatches: res.totalMatches,
        matchedNodes: res.matchedNodes.map((n) => ({
          label: n.label,
          file: n.source_file,
          location: n.source_location,
          community: n.community,
        })),
        edgesCount: res.inducedEdges.length,
        latencyMs: res.latencyMs,
      };
      });
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const graphifyFindDependenciesTool = new FunctionTool({
  name: 'graphify_find_dependencies',
  description: 'Traces incoming callers (inbound) and outbound downstream references for any symbol or file in the AST graph.',
  parameters: z.object({
    symbol: z.string().describe('Target class, function, interface, or file path'),
    direction: z.enum(['inbound', 'outbound', 'both']).default('both').describe('Direction of dependencies to trace'),
  }),
  execute: async ({ symbol, direction }: { symbol: string; direction?: 'inbound' | 'outbound' | 'both' }) => {
    try {
      return await withWorkspaceGraph(async (graph) => {
      const res = await graph.findDependencies(symbol, direction);
      return {
        status: 'SUCCESS',
        symbol: res.symbol,
        found: Boolean(res.targetNode),
        targetLocation: res.targetNode ? `${res.targetNode.source_file}:${res.targetNode.source_location || 'L1'}` : null,
        totalInbound: res.totalInbound,
        totalOutbound: res.totalOutbound,
        inbound: res.inboundDependencies.slice(0, 15).map((d) => ({
          caller: d.source.label,
          file: d.source.source_file,
          relation: d.relation,
        })),
        outbound: res.outboundDependencies.slice(0, 15).map((d) => ({
          target: d.target.label,
          file: d.target.source_file,
          relation: d.relation,
        })),
        latencyMs: res.latencyMs,
      };
      });
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const graphifyInterfaceContractsTool = new FunctionTool({
  name: 'graphify_interface_contracts',
  description: 'Extracts all interfaces, schemas, types, and exported contracts within a target subsystem to ensure zero architectural drift.',
  parameters: z.object({
    subsystem: z.string().describe('Subsystem path or directory (e.g., "src/pipelines", "src/ui")'),
  }),
  execute: async ({ subsystem }: { subsystem: string }) => {
    try {
      return await withWorkspaceGraph(async (graph) => {
      const res = await graph.getInterfaceContracts(subsystem);
      return {
        status: 'SUCCESS',
        subsystem: res.subsystem,
        totalContracts: res.totalContracts,
        contracts: res.contracts.slice(0, 25).map((c) => ({
          name: c.name,
          kind: c.kind,
          file: c.sourceFile,
          location: c.location,
          consumerCount: c.consumers.length,
          consumers: c.consumers.slice(0, 5),
        })),
        latencyMs: res.latencyMs,
      };
      });
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const graphifyExplainNodeTool = new FunctionTool({
  name: 'graphify_explain_node',
  description: 'Provides architectural explanation, location, and connections for any node in the codebase AST.',
  parameters: z.object({
    symbol: z.string().describe('Symbol or node ID to explain'),
  }),
  execute: async ({ symbol }: { symbol: string }) => {
    try {
      return await withWorkspaceGraph(async (graph) => {
      const res = await graph.explainNode(symbol);
      return {
        status: 'SUCCESS',
        symbol,
        summary: res.summary,
        communityName: res.communityName,
        inboundCalls: res.inboundCalls,
        outboundCalls: res.outboundCalls,
        latencyMs: res.latencyMs,
      };
      });
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const graphifyPathTool = new FunctionTool({
  name: 'graphify_find_path',
  description: 'Finds the shortest dependency hop path between two symbols across the codebase AST.',
  parameters: z.object({
    startSymbol: z.string().describe('Source symbol or component'),
    endSymbol: z.string().describe('Target symbol or component'),
  }),
  execute: async ({ startSymbol, endSymbol }: { startSymbol: string; endSymbol: string }) => {
    try {
      return await withWorkspaceGraph(async (graph) => {
      const res = await graph.findShortestPath(startSymbol, endSymbol);
      return {
        status: 'SUCCESS',
        startSymbol: res.startSymbol,
        endSymbol: res.endSymbol,
        found: res.found,
        hops: res.hops,
        path: res.path.map((n) => ({
          label: n.label,
          file: n.source_file,
          location: n.source_location,
        })),
        latencyMs: res.latencyMs,
      };
      });
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const graphifyStatsTool = new FunctionTool({
  name: 'graphify_stats',
  description: 'Returns topology health metrics and God Node rankings for the entire codebase AST graph.',
  parameters: z.object({}),
  execute: async () => {
    try {
      return await withWorkspaceGraph(async (graph) => {
      const stats = await graph.getStats();
      return {
        status: 'SUCCESS',
        totalNodes: stats.totalNodes,
        totalEdges: stats.totalEdges,
        totalCommunities: stats.totalCommunities,
        topGodNodes: stats.godNodes.slice(0, 5),
        latencyMs: stats.latencyMs,
      };
      });
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const graphifyRebuildTool = new FunctionTool({
  name: 'graphify_rebuild',
  description: 'Triggers background deterministic AST re-extraction for a given workspace folder.',
  parameters: z.object({
    targetPath: z.string().default('.').describe('Target path to re-extract (defaults to workspace root)'),
  }),
  execute: async ({ targetPath }: { targetPath?: string }) => {
    try {
      const res = await graphifyClientFor(getWorkspaceRoot()).rebuildGraph(targetPath || '.');
      return { status: res.success ? 'SUCCESS' : 'ERROR', output: res.output };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});
