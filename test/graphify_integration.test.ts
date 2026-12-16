import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  graphifyClient,
  graphifyClientFor,
  setWorkspaceRoot,
  getWorkspaceRoot,
  graphifyQueryTool,
  graphifyFindDependenciesTool,
  graphifyInterfaceContractsTool,
  graphifyExplainNodeTool,
  graphifyPathTool,
  graphifyStatsTool,
} from '../src/core/index.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';
import { godlion } from './support/apps.js'; // the application whose agents these tests use

const { getAgent } = godlion;
const workspaceAnalystAgent = getAgent('workspace-analyst');
const systemArchitectAgent = getAgent('system-architect');
const softwareEngineerAgent = getAgent('software-engineer');
const uxUiDesignerAgent = getAgent('ux-ui-designer');

describe('Graphify Deterministic AST Knowledge Graph & ADK 2.0 Integration', () => {
  beforeAll(async () => {
    await graphifyClient.loadGraph();
  });

  describe('GraphifyClient Deterministic AST Capabilities', () => {
    it('loads the extracted AST graph with nodes, links, and communities', async () => {
      const stats = await graphifyClient.getStats();
      expect(stats.totalNodes).toBeGreaterThan(50);
      expect(stats.totalEdges).toBeGreaterThan(50);
      expect(stats.totalCommunities).toBeGreaterThan(0);
      expect(stats.godNodes.length).toBeGreaterThan(0);
      expect(stats.latencyMs).toBeLessThan(180); // Strict SLA < 180ms
    });

    it('resolves code symbols to AST nodes accurately', () => {
      const resolved = graphifyClient.resolveSymbol('readAgentDefinition');
      expect(resolved.length).toBeGreaterThan(0);
      expect(resolved[0].label).toContain('readAgentDefinition');
      expect(resolved[0].source_file).toContain('pipelines/agents.ts');
    });

    it('queries code symbols with high semantic precision under 180ms SLA', async () => {
      const start = performance.now();
      const res = await graphifyClient.queryGraph('MnemoryClient');
      const latency = performance.now() - start;

      expect(res.matchedNodes.length).toBeGreaterThan(0);
      expect(res.matchedNodes.some((n) => n.label.toLowerCase().includes('mnemory'))).toBe(true);
      expect(latency).toBeLessThan(180);
    });

    it('traces inbound callers and outbound downstream dependencies', async () => {
      const deps = await graphifyClient.findDependencies('getAgent', 'both');

      expect(deps.symbol).toBe('getAgent');
      expect(deps.targetNode).toBeDefined();
      expect(deps.latencyMs).toBeLessThan(180);
    });

    it('extracts interface contracts and schema boundaries of a subsystem', async () => {
      const contracts = await graphifyClient.getInterfaceContracts('src/core/pipelines');

      expect(contracts.subsystem).toBe('src/core/pipelines');
      expect(contracts.totalContracts).toBeGreaterThan(0);
      expect(contracts.contracts.some((c) => c.name.includes('Initiative') || c.name.includes('Brief') || c.name.includes('Spec'))).toBe(true);
      expect(contracts.latencyMs).toBeLessThan(180);
    });

    it('explains a node with its file location, community cluster, and neighbor edges', async () => {
      const explanation = await graphifyClient.explainNode('discoverAgentNames');

      expect(explanation.node).toBeDefined();
      expect(explanation.summary).toContain('discoverAgentNames');
      expect(explanation.summary).toContain('pipelines/agents.ts');
      expect(explanation.communityName).toBeDefined();
      expect(explanation.latencyMs).toBeLessThan(180);
    });

    it('finds shortest call hop path between two distant components', async () => {
      const pathRes = await graphifyClient.findShortestPath('loadAgent', 'validateWidgetDsl');

      expect(pathRes.startSymbol).toBe('loadAgent');
      expect(pathRes.endSymbol).toBe('validateWidgetDsl');
      expect(pathRes.latencyMs).toBeLessThan(180);
      if (pathRes.found) {
        expect(pathRes.hops).toBeGreaterThanOrEqual(1);
        expect(pathRes.path.length).toBe(pathRes.hops + 1);
      }
    });
  });

  describe('ADK 2.0 FunctionTools Suite Execution', () => {
    // The tools read the graph of the workspace a run is bound to; these tests use this repository's own graph
    const previousRoot = getWorkspaceRoot();
    beforeAll(() => setWorkspaceRoot(process.cwd()));
    afterAll(() => setWorkspaceRoot(previousRoot));

    it('executes graphify_query tool cleanly via ADK invokeTool', async () => {
      const res = await invokeTool(graphifyQueryTool, {
        query: 'getAgent',
        limit: 5,
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.query).toBe('getAgent');
      expect(res.matchedNodes).toBeInstanceOf(Array);
      expect(res.latencyMs).toBeLessThan(180);
    });

    it('executes graphify_find_dependencies tool cleanly', async () => {
      const res = await invokeTool(graphifyFindDependenciesTool, {
        symbol: 'getAgent',
        direction: 'both',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.found).toBe(true);
      expect(res.totalInbound).toBeGreaterThanOrEqual(0);
      expect(res.totalOutbound).toBeGreaterThanOrEqual(0);
    });

    it('executes graphify_interface_contracts tool cleanly', async () => {
      const res = await invokeTool(graphifyInterfaceContractsTool, {
        subsystem: 'src/core/pipelines',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.contracts).toBeInstanceOf(Array);
      expect(res.totalContracts).toBeGreaterThan(0);
    });

    it('executes graphify_explain_node tool cleanly', async () => {
      const res = await invokeTool(graphifyExplainNodeTool, {
        symbol: 'loadAgents',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.summary).toContain('loadAgents');
    });

    it('executes graphify_find_path tool cleanly', async () => {
      const res = await invokeTool(graphifyPathTool, {
        startSymbol: 'loadAgent',
        endSymbol: 'loadAgents',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.startSymbol).toBe('loadAgent');
      expect(res.endSymbol).toBe('loadAgents');
    });

    it('executes graphify_stats tool cleanly', async () => {
      const res = await invokeTool(graphifyStatsTool, {});

      expect(res.status).toBe('SUCCESS');
      expect(res.totalNodes).toBeGreaterThan(50);
      expect(res.totalEdges).toBeGreaterThan(50);
      expect(res.topGodNodes).toBeInstanceOf(Array);
    });
  });

  describe('Agent Level Tool Assignments & Tier Partitioning', () => {
    it('verifies the Workspace Analyst has codebase integrity & dependency tools', () => {
      const analystToolNames = (workspaceAnalystAgent.tools as any[]).map((t) => t.name);
      expect(analystToolNames).toContain('graphify_query');
      expect(analystToolNames).toContain('graphify_find_dependencies');
      expect(analystToolNames).toContain('graphify_stats');
      expect(analystToolNames).toContain('graphify_explain_node');
    });

    it('verifies Lead System Architect (Tier 2) has modular boundary & schema contract tools', () => {
      const archToolNames = (systemArchitectAgent.tools as any[]).map((t) => t.name);
      expect(archToolNames).toContain('graphify_query');
      expect(archToolNames).toContain('graphify_find_dependencies');
      expect(archToolNames).toContain('graphify_interface_contracts');
      expect(archToolNames).toContain('graphify_find_path');
    });

    it('verifies Software Engineer (Tier 3) has pre-tool AST refactoring discovery tools', () => {
      const seToolNames = (softwareEngineerAgent.tools as any[]).map((t) => t.name);
      expect(seToolNames).toContain('graphify_query');
      expect(seToolNames).toContain('graphify_find_dependencies');
      expect(seToolNames).toContain('graphify_explain_node');
      expect(seToolNames).toContain('graphify_find_path');
    });

    it('verifies UX/UI Designer (Tier 3) has component boundary tools', () => {
      const uiToolNames = (uxUiDesignerAgent.tools as any[]).map((t) => t.name);
      expect(uiToolNames).toContain('graphify_query');
      expect(uiToolNames).toContain('graphify_find_dependencies');
    });
  });

  describe('Graph of the connected workspace', () => {
    const previousRoot = getWorkspaceRoot();
    let dir: string;

    beforeAll(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'graphify-ws-'));
    });
    afterAll(async () => {
      setWorkspaceRoot(previousRoot);
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("answers NO_GRAPH for a workspace without a graph instead of another project's symbols", async () => {
      setWorkspaceRoot(dir);
      for (const [tool, args] of [
        [graphifyQueryTool, { query: 'loadAgents' }],
        [graphifyStatsTool, {}],
        [graphifyExplainNodeTool, { symbol: 'loadAgent' }],
      ] as const) {
        const res = await invokeTool(tool as any, args);
        expect(res.status).toBe('NO_GRAPH');
        expect(res.workspaceRoot).toBe(path.resolve(dir));
        expect(res.message).toContain('list_workspace_directory');
      }
      expect(graphifyClientFor(dir).hasRealGraph).toBe(false);
    });

    it("reads the connected workspace's own graph, not the process directory's", async () => {
      await fs.mkdir(path.join(dir, 'graphify-out'), { recursive: true });
      await fs.writeFile(
        path.join(dir, 'graphify-out', 'graph.json'),
        JSON.stringify({
          nodes: [{ id: 'app_users', label: 'UsersController', source_file: 'app/users.ts', source_location: 'L1', community: 0 }],
          links: [],
        })
      );
      setWorkspaceRoot(dir);

      const res = await invokeTool(graphifyQueryTool as any, { query: 'UsersController' });
      expect(res.status).toBe('SUCCESS');
      expect(res.matchedNodes.map((n: any) => n.label)).toEqual(['UsersController']);
      // this repository's own symbols are not visible from there
      const other = await invokeTool(graphifyQueryTool as any, { query: 'loadAgents' });
      expect(other.matchedNodes).toEqual([]);
    });
  });
});
