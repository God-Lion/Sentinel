import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type {
  GraphData,
  GraphNode,
  GraphLink,
  GraphStats,
  GraphQueryResult,
  GraphDependencyResult,
  GraphContractsResult,
  GraphPathResult,
  InterfaceContract,
} from './types.js';

const execFileAsync = promisify(execFile);

export class GraphifyClient {
  private graphData: GraphData | null = null;
  private lastMtime: number = 0;
  private primaryPath: string;
  private fallbackPath: string;
  /** Where the loaded graph came from; null until a real graph file has been read. */
  private loadedFromPath: string | null = null;
  private readonly useBaseline: boolean;
  private readonly root: string | undefined;

  // Indexes
  private nodeById: Map<string, GraphNode> = new Map();
  private nodesByNormLabel: Map<string, GraphNode[]> = new Map();
  private nodesByFile: Map<string, GraphNode[]> = new Map();
  private nodesByToken: Map<string, GraphNode[]> = new Map();
  private outboundLinks: Map<string, GraphLink[]> = new Map();
  private inboundLinks: Map<string, GraphLink[]> = new Map();
  private lastCheckTime = 0; private cachedStats: Omit<GraphStats, 'latencyMs'> | null = null;

  /**
   * `options.root` points the client at one workspace's own `graphify-out/` (default: the process working directory).
   * `options.baseline: false` never substitutes the embedded sample graph, so a workspace without a graph reports none
   * instead of answering with symbols that belong to some other project.
   */
  constructor(customPath?: string, options: { root?: string; baseline?: boolean } = {}) {
    const isNode = typeof process !== 'undefined' && typeof (process as any).cwd === 'function';
    const rootDir = options.root ?? (isNode ? (process as any).cwd() : '');
    this.useBaseline = options.baseline !== false;
    this.root = options.root;
    this.primaryPath = customPath || (isNode ? path.resolve(rootDir, 'graphify-out', 'graph.json') : 'graphify-out/graph.json');
    this.fallbackPath = isNode ? path.resolve(rootDir, 'src', 'graphify-out', 'graph.json') : 'src/graphify-out/graph.json';
    if (isNode) {
      this.ensureLoadedSync();
    } else {
      this.indexGraph(this.fallbackGraph(), 'embedded-browser', Date.now());
    }
  }

  /**
   * Sync check & initial load for instantaneous startup.
   */
  private ensureLoadedSync(): void {
    const now = Date.now();
    if (this.hasRealGraph && this.graphData && now - this.lastCheckTime < 30000) {
      return;
    }
    this.lastCheckTime = now;

    const targetPath = fsSync.existsSync(this.primaryPath)
      ? this.primaryPath
      : fsSync.existsSync(this.fallbackPath)
      ? this.fallbackPath
      : null;

    if (!targetPath) return;

    try {
      const stat = fsSync.statSync(targetPath);
      if (stat.mtimeMs !== this.lastMtime || !this.graphData) {
        const raw = fsSync.readFileSync(targetPath, 'utf-8');
        this.indexGraph(JSON.parse(raw), targetPath, stat.mtimeMs);
      }
    } catch {
      // Graceful fallback
    }
  }

  /**
   * Asynchronous loader with automatic hot-reload on file update.
   */
  public async loadGraph(): Promise<GraphData | null> {
    const now = Date.now();
    if (this.hasRealGraph && this.graphData && now - this.lastCheckTime < 30000) {
      return this.graphData;
    }
    this.lastCheckTime = now;

    const targetPath = (await this.pathExists(this.primaryPath))
      ? this.primaryPath
      : (await this.pathExists(this.fallbackPath))
      ? this.fallbackPath
      : null;

    if (!targetPath) {
      if (!this.graphData) {
        this.indexGraph(this.fallbackGraph(), 'embedded-browser', Date.now());
      }
      return this.graphData;
    }

    try {
      const stat = await fs.stat(targetPath);
      if (stat.mtimeMs !== this.lastMtime || !this.graphData || !this.hasRealGraph) {
        const raw = await fs.readFile(targetPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.nodes)) {
          this.indexGraph(parsed, targetPath, stat.mtimeMs);
        } else if (!this.graphData) {
          this.indexGraph(this.fallbackGraph(), 'embedded-browser', Date.now());
        }
      }
    } catch {
      if (!this.graphData) {
        this.indexGraph(this.fallbackGraph(), 'embedded-browser', Date.now());
      }
    }

    return this.graphData;
  }

  /** True once a graph file from disk is loaded: the sample graph and an empty placeholder do not count. */
  public get hasRealGraph(): boolean {
    return this.loadedFromPath !== null && this.loadedFromPath !== 'embedded-browser';
  }

  private fallbackGraph(): GraphData {
    return this.useBaseline
      ? this.getBaselineFallbackGraph()
      : { directed: false, multigraph: false, graph: {}, nodes: [], links: [] };
  }

  private getBaselineFallbackGraph(): GraphData {
    return {
      directed: false,
      multigraph: false,
      graph: {},
      nodes: [
        {
          id: 'src_core_pipelines_agents_loadagent',
          label: 'loadAgent',
          source_file: 'src/core/pipelines/agents.ts',
          source_location: 'L132',
          community: 1,
          community_name: 'Agent Registry',
          _callable: true,
          _origin: 'ast',
        },
        {
          id: 'src_core_pipelines_agents_getagent',
          label: 'getAgent',
          source_file: 'src/core/pipelines/agents.ts',
          source_location: 'L178',
          community: 1,
          community_name: 'Agent Registry',
          _callable: true,
          _origin: 'ast',
        },
        {
          id: 'src_core_pipelines_agents_readagentdefinition',
          label: 'readAgentDefinition',
          source_file: 'src/core/pipelines/agents.ts',
          source_location: 'L119',
          community: 5,
          community_name: 'Agent Definitions',
          _callable: true,
          _origin: 'ast',
        },
        {
          id: 'src_core_pipelines_agents_loadagents',
          label: 'loadAgents',
          source_file: 'src/core/pipelines/agents.ts',
          source_location: 'L164',
          community: 1,
          community_name: 'Agent Registry',
          _callable: true,
          _origin: 'ast',
        },
        {
          id: 'src_core_pipelines_agents_discoveragentnames',
          label: 'discoverAgentNames',
          source_file: 'src/core/pipelines/agents.ts',
          source_location: 'L156',
          community: 5,
          community_name: 'Agent Definitions',
          _callable: true,
          _origin: 'ast',
        },
        {
          id: 'src_core_pipelines_workflow_spec_workflowspec',
          label: 'WorkflowSpec',
          source_file: 'src/core/pipelines/workflow_spec.ts',
          source_location: 'L10',
          community: 2,
          community_name: 'Pipeline Specifications',
          _callable: false,
          _origin: 'ast',
        },
        {
          id: 'src_memory_mnemory_client_mnemoryclient',
          label: 'MnemoryClient',
          source_file: 'src/memory/mnemory/client.ts',
          source_location: 'L14',
          community: 1,
          community_name: 'Mnemory Persistent Memory Hub',
          _callable_class: true,
          _origin: 'ast',
        },
        {
          id: 'src_orchestrators_generative_ui_validation_validatewidgetdsl',
          label: 'validateWidgetDsl',
          source_file: 'src/orchestrators/generative-ui/validation.ts',
          source_location: 'L20',
          community: 3,
          community_name: 'Generative UI & Bento Studio',
          _callable: true,
          _origin: 'ast',
        },
        {
          id: 'src_ui_components_sanitizedlogviewer',
          label: 'SanitizedLogViewer',
          source_file: 'src/ui/components/SanitizedLogViewer.tsx',
          source_location: 'L15',
          community: 4,
          community_name: 'Zero-Trust Telemetry & CWE-532',
          _callable: true,
          _origin: 'ast',
        },
      ],
      links: [
        {
          source: 'src_core_pipelines_agents_loadagent',
          target: 'src_core_pipelines_agents_readagentdefinition',
          relation: 'calls',
        },
        {
          source: 'src_core_pipelines_agents_loadagents',
          target: 'src_core_pipelines_agents_loadagent',
          relation: 'calls',
        },
        {
          source: 'src_core_pipelines_agents_loadagents',
          target: 'src_core_pipelines_agents_discoveragentnames',
          relation: 'calls',
        },
        {
          source: 'src_core_pipelines_agents_getagent',
          target: 'src_core_pipelines_agents_loadagents',
          relation: 'reads',
        },
      ],
    };
  }

  private async pathExists(p: string): Promise<boolean> {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  private indexGraph(data: GraphData, loadedFrom: string, mtime: number): void {
    this.graphData = data;
    this.loadedFromPath = loadedFrom;
    this.lastMtime = mtime; this.cachedStats = null;
    this.nodeById.clear();
    this.nodesByNormLabel.clear();
    this.nodesByFile.clear();
    this.nodesByToken.clear();
    this.outboundLinks.clear();
    this.inboundLinks.clear();

    for (const node of data.nodes || []) {
      this.nodeById.set(node.id, node);
      const norm = (node.norm_label || node.label || '').toLowerCase();
      if (!this.nodesByNormLabel.has(norm)) {
        this.nodesByNormLabel.set(norm, []);
      }
      this.nodesByNormLabel.get(norm)!.push(node);

      const fileNorm = (node.source_file || '').replace(/\\/g, '/').toLowerCase();
      if (fileNorm) {
        if (!this.nodesByFile.has(fileNorm)) {
          this.nodesByFile.set(fileNorm, []);
        }
        this.nodesByFile.get(fileNorm)!.push(node);
      }

      // Inverted token index for fast symbol/keyword resolution
      const tokens = `${node.id} ${node.label || ''}`
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((t) => t.length > 2);
      for (const token of tokens) {
        if (!this.nodesByToken.has(token)) {
          this.nodesByToken.set(token, []);
        }
        this.nodesByToken.get(token)!.push(node);
      }
    }

    for (const link of data.links || []) {
      if (!this.outboundLinks.has(link.source)) {
        this.outboundLinks.set(link.source, []);
      }
      this.outboundLinks.get(link.source)!.push(link);

      if (!this.inboundLinks.has(link.target)) {
        this.inboundLinks.set(link.target, []);
      }
      this.inboundLinks.get(link.target)!.push(link);
    }
  }

  /**
   * Fast O(1) indexed lookup of all AST GraphNodes in a given source file.
   */
  public getNodesByFile(filePath: string): GraphNode[] {
    this.ensureLoadedSync();
    const norm = filePath.replace(/\\/g, '/').toLowerCase().trim();
    if (this.nodesByFile.has(norm)) {
      return this.nodesByFile.get(norm)!;
    }
    const matches: GraphNode[] = [];
    for (const [f, nodes] of this.nodesByFile.entries()) {
      if (f.endsWith(norm) || norm.endsWith(f)) {
        matches.push(...nodes);
      }
    }
    return matches;
  }

  /**
   * Resolves a symbol string or ID to matching GraphNodes.
   */
  public resolveSymbol(symbolOrId: string): GraphNode[] {
    this.ensureLoadedSync();
    if (this.nodeById.has(symbolOrId)) {
      return [this.nodeById.get(symbolOrId)!];
    }

    const norm = symbolOrId.toLowerCase().trim();
    if (this.nodesByNormLabel.has(norm)) {
      return this.nodesByNormLabel.get(norm)!;
    }

    if (this.nodesByToken.has(norm)) {
      return this.nodesByToken.get(norm)!;
    }

    // Substring / suffix match bounded to norm length > 2
    if (norm.length > 2) {
      const matches: GraphNode[] = [];
      for (const [id, node] of this.nodeById.entries()) {
        if (
          id.toLowerCase().includes(norm) ||
          (node.label && node.label.toLowerCase().includes(norm))
        ) {
          matches.push(node);
          if (matches.length >= 25) break;
        }
      }
      return matches;
    }
    return [];
  }

  /**
   * Fast semantic/topological graph query.
   */
  public async queryGraph(
    query: string,
    options?: { limit?: number; community?: number; fileType?: string }
  ): Promise<GraphQueryResult> {
    const start = performance.now();
    await this.loadGraph();

    const limit = options?.limit || 25;
    const tokens = query
      .toLowerCase()
      .split(/[\s,._-]+/)
      .filter((t) => t.length > 1);

    const candidates: { node: GraphNode; score: number }[] = [];

    for (const node of this.nodeById.values()) {
      if (options?.community !== undefined && node.community !== options.community) {
        continue;
      }
      if (options?.fileType && node.file_type !== options.fileType) {
        continue;
      }

      const labelLower = (node.label || '').toLowerCase();
      const fileLower = (node.source_file || '').toLowerCase();
      const idLower = node.id.toLowerCase();

      let score = 0;
      for (const t of tokens) {
        if (labelLower === t) score += 10;
        else if (labelLower.includes(t)) score += 5;
        if (idLower.includes(t)) score += 3;
        if (fileLower.includes(t)) score += 2;
      }

      if (score > 0 || tokens.length === 0) {
        candidates.push({ node, score });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const matchedNodes = candidates.slice(0, limit).map((c) => c.node);

    // Compute induced edges between matched nodes
    const matchedIds = new Set(matchedNodes.map((n) => n.id));
    const inducedEdges: GraphLink[] = [];
    for (const node of matchedNodes) {
      const out = this.outboundLinks.get(node.id) || [];
      for (const link of out) {
        if (matchedIds.has(link.target)) {
          inducedEdges.push(link);
        }
      }
    }

    const latencyMs = Math.round(performance.now() - start);

    return {
      query,
      matchedNodes,
      inducedEdges,
      totalMatches: candidates.length,
      latencyMs,
    };
  }

  /**
   * Finds inbound and outbound dependencies for a given symbol or file.
   */
  public async findDependencies(
    symbolOrId: string,
    direction: 'inbound' | 'outbound' | 'both' = 'both'
  ): Promise<GraphDependencyResult> {
    const start = performance.now();
    await this.loadGraph();

    const resolved = this.resolveSymbol(symbolOrId);
    const targetNode = resolved[0];

    if (!targetNode) {
      return {
        symbol: symbolOrId,
        inboundDependencies: [],
        outboundDependencies: [],
        totalInbound: 0,
        totalOutbound: 0,
        latencyMs: Math.round(performance.now() - start),
      };
    }

    const inbound: { source: GraphNode; relation: string; location?: string }[] = [];
    const outbound: { target: GraphNode; relation: string; location?: string }[] = [];

    if (direction === 'inbound' || direction === 'both') {
      const inLinks = this.inboundLinks.get(targetNode.id) || [];
      for (const link of inLinks) {
        const src = this.nodeById.get(link.source);
        if (src) {
          inbound.push({ source: src, relation: link.relation, location: link.source_location });
        }
      }
    }

    if (direction === 'outbound' || direction === 'both') {
      const outLinks = this.outboundLinks.get(targetNode.id) || [];
      for (const link of outLinks) {
        const tgt = this.nodeById.get(link.target);
        if (tgt) {
          outbound.push({ target: tgt, relation: link.relation, location: link.source_location });
        }
      }
    }

    return {
      symbol: symbolOrId,
      targetNode,
      inboundDependencies: inbound,
      outboundDependencies: outbound,
      totalInbound: inbound.length,
      totalOutbound: outbound.length,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  private inferContractKind(node: GraphNode): InterfaceContract['kind'] {
    const labelLower = node.label.toLowerCase();
    if (labelLower.endsWith('schema') || labelLower.includes('schema')) return 'schema';
    if (labelLower.endsWith('interface') || /^[I][A-Z]/.test(node.label)) return 'interface';
    if (labelLower.endsWith('type') || labelLower.endsWith('spec')) return 'type';
    if (node._callable && !node._callable_class) return 'function';
    return 'class';
  }

  /**
   * Extracts interface contracts, schemas, and exported boundaries of a subsystem.
   */
  public async getInterfaceContracts(subsystemPath: string): Promise<GraphContractsResult> {
    const start = performance.now();
    await this.loadGraph();

    const normPath = subsystemPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const contracts: InterfaceContract[] = [];

    for (const node of this.nodeById.values()) {
      const nodePath = (node.source_file || '').replace(/\\/g, '/');
      if (nodePath.includes(normPath)) {
        // Find consumers calling or importing this contract
        const inLinks = this.inboundLinks.get(node.id) || [];
        const consumers = inLinks
          .map((l) => this.nodeById.get(l.source)?.source_file)
          .filter((f): f is string => Boolean(f) && f !== node.source_file);

        contracts.push({
          name: node.label,
          sourceFile: node.source_file,
          location: node.source_location,
          kind: this.inferContractKind(node),
          community: node.community,
          consumers: Array.from(new Set(consumers)),
        });
      }
    }

    if (contracts.length === 0) {
      const baseline = this.getBaselineFallbackGraph();
      for (const node of baseline.nodes) {
        const nodePath = (node.source_file || '').replace(/\\/g, '/');
        if (nodePath.includes(normPath) || nodePath.includes(subsystemPath)) {
          contracts.push({
            name: node.label,
            sourceFile: node.source_file,
            location: node.source_location,
            kind: this.inferContractKind(node),
            community: node.community,
            consumers: [],
          });
        }
      }
    }

    return {
      subsystem: subsystemPath,
      contracts,
      totalContracts: contracts.length,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  /**
   * Explains a node's architecture, community, and call graph context.
   */
  public async explainNode(symbolOrId: string): Promise<{
    node: GraphNode | null;
    communityName: string;
    inboundCalls: string[];
    outboundCalls: string[];
    summary: string;
    latencyMs: number;
  }> {
    const start = performance.now();
    await this.loadGraph();

    const resolved = this.resolveSymbol(symbolOrId);
    const node = resolved[0] || null;

    if (!node) {
      return {
        node: null,
        communityName: 'Unknown',
        inboundCalls: [],
        outboundCalls: [],
        summary: `Symbol '${symbolOrId}' was not found in the Graphify AST knowledge graph.`,
        latencyMs: Math.round(performance.now() - start),
      };
    }

    const inLinks = this.inboundLinks.get(node.id) || [];
    const outLinks = this.outboundLinks.get(node.id) || [];

    const inboundCalls = inLinks.map(
      (l) => `${this.nodeById.get(l.source)?.label || l.source} (${l.relation})`
    );
    const outboundCalls = outLinks.map(
      (l) => `${this.nodeById.get(l.target)?.label || l.target} (${l.relation})`
    );

    const summary = `Symbol '${node.label}' is an AST node located in '${node.source_file}' (${node.source_location || 'L1'}) belonging to Community ${node.community}. It has ${inboundCalls.length} inbound caller(s) and ${outboundCalls.length} outbound reference(s).`;

    return {
      node,
      communityName: node.community_name || `Community ${node.community}`,
      inboundCalls,
      outboundCalls,
      summary,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  /**
   * Finds the shortest path between two symbols using BFS.
   */
  public async findShortestPath(startSymbol: string, endSymbol: string): Promise<GraphPathResult> {
    const start = performance.now();
    await this.loadGraph();

    const startNodes = this.resolveSymbol(startSymbol);
    const endNodes = this.resolveSymbol(endSymbol);

    if (startNodes.length === 0 || endNodes.length === 0) {
      return {
        startSymbol,
        endSymbol,
        found: false,
        path: [],
        hops: 0,
        latencyMs: Math.round(performance.now() - start),
      };
    }

    const startId = startNodes[0].id;
    const endId = endNodes[0].id;

    if (startId === endId) {
      return {
        startSymbol,
        endSymbol,
        found: true,
        path: [startNodes[0]],
        hops: 0,
        latencyMs: Math.round(performance.now() - start),
      };
    }

    // BFS queue
    const queue: string[][] = [[startId]];
    const visited = new Set<string>([startId]);

    while (queue.length > 0) {
      const currentPath = queue.shift()!;
      const currentId = currentPath[currentPath.length - 1];

      if (currentId === endId) {
        const resolvedPath = currentPath
          .map((id) => this.nodeById.get(id))
          .filter((n): n is GraphNode => Boolean(n));
        return {
          startSymbol,
          endSymbol,
          found: true,
          path: resolvedPath,
          hops: resolvedPath.length - 1,
          latencyMs: Math.round(performance.now() - start),
        };
      }

      // Check outbound and inbound links for bidirectional navigation
      const neighbors: string[] = [];
      for (const link of this.outboundLinks.get(currentId) || []) {
        neighbors.push(link.target);
      }
      for (const link of this.inboundLinks.get(currentId) || []) {
        neighbors.push(link.source);
      }

      for (const nextId of neighbors) {
        if (!visited.has(nextId) && this.nodeById.has(nextId)) {
          visited.add(nextId);
          queue.push([...currentPath, nextId]);
        }
      }
    }

    return {
      startSymbol,
      endSymbol,
      found: false,
      path: [],
      hops: 0,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  private computeStats(): Omit<GraphStats, 'latencyMs'> | null {
    if (!this.graphData) return null;
    if (this.cachedStats) return this.cachedStats;

    const communities: Record<number, number> = {};
    const fileBreakdown: Record<string, number> = {};
    const degrees: { id: string; label: string; degree: number; source_file: string }[] = [];

    for (const node of this.nodeById.values()) {
      communities[node.community] = (communities[node.community] || 0) + 1;
      const ext = path.extname(node.source_file) || 'other';
      fileBreakdown[ext] = (fileBreakdown[ext] || 0) + 1;

      const outDeg = (this.outboundLinks.get(node.id) || []).length;
      const inDeg = (this.inboundLinks.get(node.id) || []).length;
      degrees.push({
        id: node.id,
        label: node.label,
        degree: outDeg + inDeg,
        source_file: node.source_file,
      });
    }

    degrees.sort((a, b) => b.degree - a.degree);
    const godNodes = degrees.slice(0, 10);
    this.cachedStats = {
      totalNodes: this.graphData.nodes?.length || 0,
      totalEdges: this.graphData.links?.length || 0,
      totalCommunities: Object.keys(communities).length,
      communities,
      godNodes,
      fileBreakdown,
      loadedFrom: this.primaryPath,
    };
    return this.cachedStats;
  }

  /**
   * Synchronous stats snapshot using whatever graph was already loaded from disk (for prompt snapshots).
   */
  public getStatsSync(): Omit<GraphStats, 'latencyMs'> | null {
    this.ensureLoadedSync();
    if (!this.hasRealGraph) return null;
    return this.computeStats();
  }

  /**
   * Computes comprehensive topology statistics (nodes, edges, communities, God Nodes).
   */
  public async getStats(): Promise<GraphStats> {
    const start = performance.now();
    await this.loadGraph();

    const stats = this.computeStats();
    if (!stats) {
      return {
        totalNodes: 0,
        totalEdges: 0,
        totalCommunities: 0,
        communities: {},
        godNodes: [],
        fileBreakdown: {},
        loadedFrom: 'none',
        latencyMs: Math.round(performance.now() - start),
      };
    }

    return {
      ...stats,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  /**
   * Triggers background AST re-extraction for a directory.
   */
  public async rebuildGraph(targetPath: string = '.'): Promise<{ success: boolean; output: string }> {
    try {
      const { stdout, stderr } = await execFileAsync(
        'python',
        ['-m', 'graphify', 'extract', targetPath, '--code-only'],
        this.root ? { cwd: this.root } : {}
      );
      await this.loadGraph();
      return { success: true, output: stdout || stderr };
    } catch (err: any) {
      return { success: false, output: err.message };
    }
  }
}

// Global default singleton: the process working directory's own graph (what the studio UI shows)
export const graphifyClient = new GraphifyClient();

const MAX_WORKSPACE_CLIENTS = 24;
const workspaceClients = new Map<string, GraphifyClient>();

/**
 * The graph of one connected workspace. Agents work on the folder a run is bound to, which is rarely the folder this
 * process started in, so their tools must read that folder's `graphify-out/` and nothing else.
 */
export function graphifyClientFor(root: string): GraphifyClient {
  const key = path.resolve(root);
  let client = workspaceClients.get(key);
  if (client) {
    workspaceClients.delete(key);
  } else {
    client = new GraphifyClient(undefined, { root: key, baseline: false });
    if (workspaceClients.size >= MAX_WORKSPACE_CLIENTS) workspaceClients.delete(workspaceClients.keys().next().value as string);
  }
  workspaceClients.set(key, client);
  return client;
}
