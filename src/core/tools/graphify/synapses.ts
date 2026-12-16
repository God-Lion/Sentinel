/**
 * Synaptic Graph Navigation & AST Blast Radius Analysis.
 *
 * Provides neural/spatial codebase navigation using the Graphify AST knowledge graph:
 * - Calculates structural blast radius (affected nodes & dependency hops).
 * - Identifies shared interfaces and God Nodes.
 * - Flags cross-synaptic verification checkpoints to safeguard shared contracts.
 */
import { graphifyClientFor, type GraphifyClient } from './client.js';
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

/**
 * Calculates the AST blast radius for a set of target symbols or file paths.
 */
export async function calculateBlastRadius(
  targetFilesOrSymbols: string[],
  options: { root?: string; maxDepth?: number } = {}
): Promise<BlastRadiusAssessment> {
  const root = options.root ?? getWorkspaceRoot();
  const graph = graphifyClientFor(root);
  await graph.loadGraph();

  const maxDepth = options.maxDepth ?? 2;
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

  // 1. Resolve initial seed nodes
  const seedNodes: GraphNode[] = [];
  const graphData = await graph.loadGraph();

  for (const target of targets) {
    const normTarget = target.replace(/\\/g, '/');
    const normLower = normTarget.toLowerCase();
    const idFriendly = normLower.replace(/[^a-z0-9]/g, '_');

    // 1a. Direct resolve
    const resolved = graph.resolveSymbol(normTarget);
    if (resolved.length > 0) {
      seedNodes.push(...resolved);
    }

    // 1b. Fast index lookup by source_file
    const fileNodes = graph.getNodesByFile(normTarget);
    if (fileNodes.length > 0) {
      seedNodes.push(...fileNodes);
    } else {
      // Fallback scan only when not found in file index
      for (const n of graphData?.nodes || []) {
        if (
          n.id.toLowerCase().includes(idFriendly) ||
          (n.label && normLower.includes(n.label.toLowerCase()))
        ) {
          seedNodes.push(n);
        }
      }
    }

    // 1c. If target matches critical junction pattern or was not in graph, create structural seed
    const isJunction = CRITICAL_JUNCTION_PATTERNS.some((p) => p.test(normTarget));
    if (seedNodes.length === 0 || isJunction) {
      const syntheticId = normTarget.replace(/[^a-zA-Z0-9]/g, '_');
      const syntheticLabel = normTarget.split('/').pop()?.replace(/\.[^.]+$/, '') || normTarget;
      seedNodes.push({
        id: syntheticId,
        label: syntheticLabel,
        source_file: normTarget,
        community: 0,
      });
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

  // Deduplicate seed nodes
  const uniqueSeeds = Array.from(new Map(seedNodes.map((n) => [n.id, n])).values());

  // 2. Traverse dependencies up to maxDepth
  let currentLayer = uniqueSeeds;
  for (let depth = 0; depth < maxDepth && currentLayer.length > 0; depth++) {
    const nextLayer: GraphNode[] = [];

    for (const node of currentLayer) {
      if (visitedNodeIds.has(node.id)) continue;
      visitedNodeIds.add(node.id);

      affectedNodes.push({ id: node.id, label: node.label, file: node.source_file });
      if (node.source_file) affectedFilesSet.add(node.source_file);

      // Check dependencies
      const deps = await graph.findDependencies(node.id, 'both');
      const inCount = deps.totalInbound;
      const isCriticalJunction = node.source_file && CRITICAL_JUNCTION_PATTERNS.some((p) => p.test(node.source_file!));

      if (inCount >= SHARED_NODE_CALLER_THRESHOLD || isCriticalJunction) {
        sharedNodesSet.add(node.label || node.id);

        // Flag callers as verification checkpoints
        for (const dep of deps.inboundDependencies) {
          if (!visitedNodeIds.has(dep.source.id)) {
            checkpoints.push({
              symbol: dep.source.label,
              file: dep.source.source_file,
              reason: `Downstream consumer connected to shared contract "${node.label}"`,
              callersCount: inCount,
            });
          }
        }
      }

      // Add connected nodes to next layer
      for (const inDep of deps.inboundDependencies) {
        if (!visitedNodeIds.has(inDep.source.id)) nextLayer.push(inDep.source);
      }
      for (const outDep of deps.outboundDependencies) {
        if (!visitedNodeIds.has(outDep.target.id)) nextLayer.push(outDep.target);
      }
    }

    currentLayer = nextLayer;
  }

  // 3. Extract relevant interface contracts
  for (const target of targets) {
    try {
      const contractsRes = await graph.getInterfaceContracts(target);
      if (contractsRes.contracts?.length) {
        contracts.push(...contractsRes.contracts);
      }
    } catch {
      // Optional contract scan
    }
  }

  // Deduplicate checkpoints by symbol
  const uniqueCheckpoints = Array.from(
    new Map(checkpoints.map((cp) => [`${cp.symbol}:${cp.file ?? ''}`, cp])).values()
  );

  const affectedNodeCount = affectedNodes.length;
  const isSharedNode = sharedNodesSet.size > 0;

  // 4. Compute risk tier based on blast radius & shared node impact
  let riskTier: 'low' | 'medium' | 'high' | 'critical' = 'low';
  if (affectedNodeCount > 15 || (isSharedNode && affectedNodeCount > 10)) {
    riskTier = 'critical';
  } else if (affectedNodeCount > 7 || isSharedNode) {
    riskTier = 'high';
  } else if (affectedNodeCount > 2) {
    riskTier = 'medium';
  }

  return {
    targetSymbols: targets,
    affectedNodeCount,
    affectedNodes,
    affectedFiles: Array.from(affectedFilesSet),
    isSharedNode,
    sharedNodes: Array.from(sharedNodesSet),
    verificationCheckpoints: uniqueCheckpoints,
    interfaceContracts: contracts,
    riskTier,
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
