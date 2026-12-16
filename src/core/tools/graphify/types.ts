export interface GraphNode {
  id: string;
  label: string;
  norm_label?: string;
  file_type?: string;
  source_file: string;
  source_location?: string;
  community: number;
  community_name?: string;
  _callable?: boolean;
  _callable_class?: boolean;
  _origin?: string;
}

export interface GraphLink {
  source: string;
  target: string;
  relation: string;
  confidence?: string;
  confidence_score?: number;
  context?: string;
  source_file?: string;
  source_location?: string;
  weight?: number;
}

export interface GraphData {
  directed: boolean;
  multigraph: boolean;
  graph: Record<string, any>;
  nodes: GraphNode[];
  links: GraphLink[];
  hyperedges?: any[];
  built_at_commit?: string;
}

export interface GraphStats {
  totalNodes: number;
  totalEdges: number;
  totalCommunities: number;
  communities: Record<number, number>;
  godNodes: { id: string; label: string; degree: number; source_file: string }[];
  fileBreakdown: Record<string, number>;
  loadedFrom: string;
  latencyMs: number;
}

export interface GraphQueryResult {
  query: string;
  matchedNodes: GraphNode[];
  inducedEdges: GraphLink[];
  totalMatches: number;
  latencyMs: number;
}

export interface GraphDependencyResult {
  symbol: string;
  targetNode?: GraphNode;
  inboundDependencies: { source: GraphNode; relation: string; location?: string }[];
  outboundDependencies: { target: GraphNode; relation: string; location?: string }[];
  totalInbound: number;
  totalOutbound: number;
  latencyMs: number;
}

export interface InterfaceContract {
  name: string;
  sourceFile: string;
  location?: string;
  kind: 'interface' | 'schema' | 'type' | 'class' | 'function';
  community: number;
  consumers: string[];
}

export interface GraphContractsResult {
  subsystem: string;
  contracts: InterfaceContract[];
  totalContracts: number;
  latencyMs: number;
}

export interface GraphPathResult {
  startSymbol: string;
  endSymbol: string;
  found: boolean;
  path: GraphNode[];
  hops: number;
  latencyMs: number;
}
