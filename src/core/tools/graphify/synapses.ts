/**
 * Synaptic Graph Navigation & AST Blast Radius Analysis.
 *
 * Provides neural/spatial codebase navigation using the Graphify AST knowledge graph:
 * - Calculates structural blast radius (affected nodes & dependency hops).
 * - Identifies shared interfaces and God Nodes.
 * - Flags cross-synaptic verification checkpoints to safeguard shared contracts.
 */
import { graphifyClientFor, type GraphifyClient } from './client.js';
import { getReverseAdjacencyCache } from './blast_cache.js';
import type { GraphNode, InterfaceContract } from './types.js';
import { getWorkspaceRoot } from '../../runtime/tools.js';

export interface VerificationCheckpoint {
  symbol: string;
  file?: string;
  reason: string;
  callersCount?: number;
}

export interface BlastRadiusAssessment {
  targetSymbols: string[];
  affectedNodeCount: number;
  affectedNodes: Array<{ id: string; label: string; file?: string }>;
  affectedFiles: string[];
  isSharedNode: boolean;
  sharedNodes: string[];
  verificationCheckpoints: VerificationCheckpoint[];
  interfaceContracts: InterfaceContract[];
  riskTier: 'low' | 'medium' | 'high' | 'critical';
}

/** Threshold of inbound callers that defines a shared architectural junction */
const SHARED_NODE_CALLER_THRESHOLD = 3;

/** Common core architectural patterns that constitute critical junctions */
const CRITICAL_JUNCTION_PATTERNS = [
  /context\.ts$/i,
  /schemas?\.ts$/i,
  /types?\.ts$/i,
  /env\.ts$/i,
  /engine\.ts$/i,
  /service\.ts$/i,
];

function resolveBlastSeedNodes(
  targets: string[],
  graph: GraphifyClient,
  graphNodes: readonly GraphNode[],
  sharedNodesSet: Set<string>,
  checkpoints: VerificationCheckpoint[]
): GraphNode[] {
  const seedNodes: GraphNode[] = [];

  for (const target of targets) {
    const normTarget = target.replace(/\\/g, '/');
    const normLower = normTarget.toLowerCase();
    const idFriendly = normLower.replace(/[^a-z0-9]/g, '_');

    const resolved = graph.resolveSymbol(normTarget);
    if (resolved.length > 0) seedNodes.push(...resolved);

    const fileNodes = graph.getNodesByFile(normTarget);
    if (fileNodes.length > 0) {
      seedNodes.push(...fileNodes);
    } else {
      for (const n of graphNodes) {
        if (n.id.toLowerCase().includes(idFriendly) || (n.label && normLower.includes(n.label.toLowerCase()))) {
          seedNodes.push(n);
        }
      }
    }

    const isJunction = CRITICAL_JUNCTION_PATTERNS.some((p) => p.test(normTarget));
    if (seedNodes.length === 0 || isJunction) {
      const syntheticId = normTarget.replace(/[^a-zA-Z0-9]/g, '_');
      const syntheticLabel = normTarget.split('/').pop()?.replace(/\.[^.]+$/, '') || normTarget;
      seedNodes.push({ id: syntheticId, label: syntheticLabel, source_file: normTarget, community: 0 });
      if (isJunction) {
        sharedNodesSet.add(syntheticLabel);
        checkpoints.push({
          symbol: syntheticLabel,
          file: normTarget,
          reason: `Critical shared junction: modifications require cross-synaptic contract validation`,
          callersCount: 1,
        });
      }
    }
  }

  return Array.from(new Map(seedNodes.map((n) => [n.id, n])).values());
}

function computeBlastRiskTier(affectedNodeCount: number, isSharedNode: boolean): 'low' | 'medium' | 'high' | 'critical' {
  if (affectedNodeCount > 15 || (isSharedNode && affectedNodeCount > 10)) return 'critical';
  if (affectedNodeCount > 7 || isSharedNode) return 'high';
  if (affectedNodeCount > 2) return 'medium';
  return 'low';
}

/**
 * Calculates the AST blast radius for a set of target symbols or file paths.
 */
export async function calculateBlastRadius(
  targetFilesOrSymbols: string[],
  options: { root?: string; maxDepth?: number; maxNodes?: number } = {}
): Promise<BlastRadiusAssessment> {
  const root = options.root ?? getWorkspaceRoot();
  const graph = graphifyClientFor(root);
  const graphData = await graph.loadGraph();
  const adjCache = getReverseAdjacencyCache(root);
  if (graphData) adjCache.syncFromGraph(graphData);

  const maxDepth = options.maxDepth ?? 2;
  const maxNodes = options.maxNodes ?? 250;
  const targets = (targetFilesOrSymbols || []).map((t) => t.trim()).filter(Boolean);

  if (targets.length === 0) {
    return {
      targetSymbols: [],
      affectedNodeCount: 0,
      affectedNodes: [],
      affectedFiles: [],
      isSharedNode: false,
      sharedNodes: [],
      verificationCheckpoints: [],
      interfaceContracts: [],
      riskTier: 'low',
    };
  }

  const visitedNodeIds = new Set<string>();
  const affectedNodes: Array<{ id: string; label: string; file?: string }> = [];
  const affectedFilesSet = new Set<string>();
  const sharedNodesSet = new Set<string>();
  const checkpoints: VerificationCheckpoint[] = [];
  const contracts: InterfaceContract[] = [];

  const uniqueSeeds = resolveBlastSeedNodes(targets, graph, graphData?.nodes || [], sharedNodesSet, checkpoints);
  const seedMap = new Map(uniqueSeeds.map((n) => [n.id, n]));

  const local = adjCache.traverseLocal(
    uniqueSeeds.map((n) => n.id),
    { maxDepth, maxNodes }
  );

  for (const nodeId of local.visitedIds) {
    visitedNodeIds.add(nodeId);
    const node = adjCache.getNode(nodeId) ?? seedMap.get(nodeId);
    if (!node) continue;

    affectedNodes.push({ id: node.id, label: node.label, file: node.source_file });
    if (node.source_file) affectedFilesSet.add(node.source_file);

    const inCount = local.inboundCounts.get(nodeId) ?? 0;
    const isCriticalJunction = Boolean(node.source_file && CRITICAL_JUNCTION_PATTERNS.some((p) => p.test(node.source_file!)));

    if (inCount >= SHARED_NODE_CALLER_THRESHOLD || isCriticalJunction) {
      sharedNodesSet.add(node.label || node.id);
      for (const callerId of local.inboundNeighbors.get(nodeId) ?? []) {
        if (visitedNodeIds.has(callerId)) continue;
        const caller = adjCache.getNode(callerId);
        if (!caller) continue;
        checkpoints.push({
          symbol: caller.label,
          file: caller.source_file,
          reason: `Downstream consumer connected to shared contract "${node.label}"`,
          callersCount: inCount,
        });
      }
    }
  }

  for (const target of targets) {
    try {
      const contractsRes = await graph.getInterfaceContracts(target);
      if (contractsRes.contracts?.length) contracts.push(...contractsRes.contracts);
    } catch {
      // Optional contract scan
    }
  }

  const uniqueCheckpoints = Array.from(
    new Map(checkpoints.map((cp) => [`${cp.symbol}:${cp.file ?? ''}`, cp])).values()
  );

  const affectedNodeCount = affectedNodes.length;
  const isSharedNode = sharedNodesSet.size > 0;

  return {
    targetSymbols: targets,
    affectedNodeCount,
    affectedNodes,
    affectedFiles: Array.from(affectedFilesSet),
    isSharedNode,
    sharedNodes: Array.from(sharedNodesSet),
    verificationCheckpoints: uniqueCheckpoints,
    interfaceContracts: contracts,
    riskTier: computeBlastRiskTier(affectedNodeCount, isSharedNode),
  };
}

/**
 * Validates cross-synaptic boundaries before mutating a set of files.
 */
export async function checkCrossSynapticProtection(
  alteredFiles: string[],
  options: { root?: string } = {}
): Promise<BlastRadiusAssessment> {
  return calculateBlastRadius(alteredFiles, { ...options, maxDepth: 2 });
}
