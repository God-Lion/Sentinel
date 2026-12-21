import { createHash } from 'node:crypto';
import type { GraphData, GraphLink, GraphNode } from './types.js';

export interface LocalTraversalResult {
  visitedIds: string[];
  inboundCounts: Map<string, number>;
  inboundNeighbors: Map<string, string[]>;
  outboundNeighbors: Map<string, string[]>;
  truncated: boolean;
}

/**
 * Cached reverse-dependency adjacency index with incremental per-file hash invalidation.
 * Keeps blast-radius queries bounded to O(V_local + E_local) instead of re-walking the full graph.
 */
export class ReverseAdjacencyCache {
  private graphVersion = '';
  private readonly nodeById = new Map<string, GraphNode>();
  private readonly nodesByFile = new Map<string, Set<string>>();
  private readonly inbound = new Map<string, Set<string>>();
  private readonly outbound = new Map<string, Set<string>>();
  private readonly fileHashes = new Map<string, string>();
  private readonly resultCache = new Map<string, LocalTraversalResult>();

  static computeVersion(graph: GraphData): string {
    const firstId = graph.nodes[0]?.id ?? '';
    const lastId = graph.nodes[graph.nodes.length - 1]?.id ?? '';
    return `${graph.nodes.length}:${graph.links.length}:${firstId}:${lastId}`;
  }

  /** Rebuilds adjacency lists only when the underlying GraphData version changes. */
  syncFromGraph(graph: GraphData): boolean {
    const version = ReverseAdjacencyCache.computeVersion(graph);
    if (version === this.graphVersion && this.nodeById.size === graph.nodes.length) {
      return false;
    }

    this.nodeById.clear();
    this.nodesByFile.clear();
    this.inbound.clear();
    this.outbound.clear();
    this.resultCache.clear();

    for (const node of graph.nodes) {
      this.nodeById.set(node.id, node);
      if (node.source_file) {
        const norm = node.source_file.replace(/\\/g, '/').toLowerCase();
        let set = this.nodesByFile.get(norm);
        if (!set) this.nodesByFile.set(norm, (set = new Set()));
        set.add(node.id);
      }
    }

    for (const link of graph.links) {
      this.addEdge(link);
    }

    this.graphVersion = version;
    return true;
  }

  private addEdge(link: GraphLink): void {
    const src = typeof link.source === 'string' ? link.source : (link.source as any)?.id;
    const dst = typeof link.target === 'string' ? link.target : (link.target as any)?.id;
    if (!src || !dst) return;
    let outSet = this.outbound.get(src);
    if (!outSet) this.outbound.set(src, (outSet = new Set()));
    outSet.add(dst);

    let inSet = this.inbound.get(dst);
    if (!inSet) this.inbound.set(dst, (inSet = new Set()));
    inSet.add(src);
  }

  /**
   * Incrementally updates a single file's nodes & incident edges only if its content hash changed.
   * Returns true if the cache was invalidated/updated, false if hash matched (O(1) no-op).
   */
  invalidateOnFileChange(
    filePath: string,
    contentOrHash: string,
    replacement?: { nodes: GraphNode[]; links: GraphLink[] }
  ): boolean {
    const norm = filePath.replace(/\\/g, '/').toLowerCase();
    const hash = contentOrHash.length === 64 && /^[0-9a-f]+$/i.test(contentOrHash)
      ? contentOrHash
      : createHash('sha256').update(contentOrHash).digest('hex');

    if (this.fileHashes.get(norm) === hash) return false;
    this.fileHashes.set(norm, hash);
    this.resultCache.clear();

    if (replacement) {
      const oldIds = this.nodesByFile.get(norm);
      if (oldIds) {
        for (const id of oldIds) {
          this.removeNodeEdges(id);
          this.nodeById.delete(id);
        }
        oldIds.clear();
      }
      const nextSet = new Set<string>();
      for (const node of replacement.nodes) {
        this.nodeById.set(node.id, node);
        nextSet.add(node.id);
      }
      this.nodesByFile.set(norm, nextSet);
      for (const link of replacement.links) {
        this.addEdge(link);
      }
    }
    return true;
  }

  private removeNodeEdges(id: string): void {
    const outs = this.outbound.get(id);
    if (outs) {
      for (const dst of outs) this.inbound.get(dst)?.delete(id);
      this.outbound.delete(id);
    }
    const ins = this.inbound.get(id);
    if (ins) {
      for (const src of ins) this.outbound.get(src)?.delete(id);
      this.inbound.delete(id);
    }
  }

  getNode(id: string): GraphNode | undefined {
    return this.nodeById.get(id);
  }

  getInboundIds(id: string): string[] {
    return [...(this.inbound.get(id) ?? [])];
  }

  getOutboundIds(id: string): string[] {
    return [...(this.outbound.get(id) ?? [])];
  }

  /**
   * Bounded local BFS in O(V_local + E_local) with explicit maxDepth and maxNodes limits.
   */
  traverseLocal(
    seedIds: readonly string[],
    options: { maxDepth?: number; maxNodes?: number } = {}
  ): LocalTraversalResult {
    const maxDepth = Math.max(0, options.maxDepth ?? 2);
    const maxNodes = Math.max(1, options.maxNodes ?? 250);
    const cacheKey = `${[...seedIds].sort().join(',')}::${maxDepth}::${maxNodes}`;
    const cached = this.resultCache.get(cacheKey);
    if (cached) return cached;

    const visited = new Set<string>();
    const inboundCounts = new Map<string, number>();
    const inboundNeighbors = new Map<string, string[]>();
    const outboundNeighbors = new Map<string, string[]>();
    let truncated = false;

    let frontier: string[] = [...new Set(seedIds)];
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const nextFrontier: string[] = [];
      for (const id of frontier) {
        if (visited.has(id)) continue;
        if (visited.size >= maxNodes) {
          truncated = true;
          break;
        }
        visited.add(id);

        const ins = this.getInboundIds(id);
        const outs = this.getOutboundIds(id);
        inboundCounts.set(id, ins.length);
        inboundNeighbors.set(id, ins);
        outboundNeighbors.set(id, outs);

        for (const src of ins) {
          if (!visited.has(src)) nextFrontier.push(src);
        }
        for (const dst of outs) {
          if (!visited.has(dst)) nextFrontier.push(dst);
        }
      }
      if (truncated) break;
      frontier = nextFrontier;
    }

    const result: LocalTraversalResult = {
      visitedIds: [...visited],
      inboundCounts,
      inboundNeighbors,
      outboundNeighbors,
      truncated,
    };
    if (this.resultCache.size >= 128) {
      const oldest = this.resultCache.keys().next().value;
      if (oldest !== undefined) this.resultCache.delete(oldest);
    }
    this.resultCache.set(cacheKey, result);
    return result;
  }
}

const cachesByRoot = new Map<string, ReverseAdjacencyCache>();

export function getReverseAdjacencyCache(root: string): ReverseAdjacencyCache {
  let cache = cachesByRoot.get(root);
  if (!cache) {
    cache = new ReverseAdjacencyCache();
    cachesByRoot.set(root, cache);
  }
  return cache;
}
