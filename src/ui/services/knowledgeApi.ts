/**
 * The agents' shared memory and artifact store, read and written through the backend. The server owns the one copy the
 * agents themselves use, so the UI shows exactly what they see; there is no browser-side copy to fall back on.
 * Every call throws an ApiError when the backend cannot be reached or refuses.
 */
import type {
  MemoryCategory,
  MnemoryArtifact,
  MnemoryEntry,
  MnemoryHealthCheckResult,
  MnemoryRecallResult,
} from '../../profiles/shared/mnemory_types.js';
import type { GraphDependencyResult, GraphPathResult, GraphQueryResult, GraphStats } from '../../core/tools/graphify/types.js';
import { apiJson } from './apiClient.js';

export interface MemoryConnection {
  isConnected: boolean;
  endpoint: string;
  latencyMs: number;
}

export interface MemoryResetResult {
  reset: boolean;
  removed: { memories: number; artifacts: number; lessons: number };
}

export interface ArtifactInput {
  artifactId?: string;
  title: string;
  content: string;
  tags?: string[];
  agentId: string;
  changeSummary?: string;
}

export const knowledgeApi = {
  /** The code graph the agents query. It is read on the server (the graph file and CLI live there), never in the browser. */
  graphStats: () => apiJson<GraphStats>('/graphify/stats', undefined, 'GET'),

  graphQuery: (query: string, limit?: number) => apiJson<GraphQueryResult>('/graphify/query', { query, limit }),

  graphDependencies: (symbol: string) => apiJson<GraphDependencyResult>('/graphify/dependencies', { symbol }),

  graphPath: (start: string, end: string) => apiJson<GraphPathResult>('/graphify/path', { start, end }),

  memoryStatus: () => apiJson<{ connection: MemoryConnection; memories: MnemoryEntry[] }>('/mnemory/status', undefined, 'GET'),

  memoryRecall: (query: string, agentId?: string) => apiJson<MnemoryRecallResult>('/mnemory/recall', { query, agentId }),

  memoryRemember: (content: string, category: MemoryCategory, agentId: string) =>
    apiJson<{ entry: MnemoryEntry; memories: MnemoryEntry[] }>('/mnemory/remember', { content, category, agentId }),

  memoryHealth: () => apiJson<MnemoryHealthCheckResult>('/mnemory/health', undefined, 'GET'),

  deleteMemory: (id: string) =>
    apiJson<{ deleted: boolean; memories: MnemoryEntry[] }>(`/mnemory/memories/${encodeURIComponent(id)}`, undefined, 'DELETE'),

  /** Wipes every memory, artifact and lesson the agents have. The backend insists on the confirmation word. */
  hardReset: () => apiJson<MemoryResetResult>('/mnemory/reset', { confirm: 'RESET' }),

  listArtifacts: async () => (await apiJson<{ artifacts: MnemoryArtifact[] }>('/mnemory/artifacts', undefined, 'GET')).artifacts,

  saveArtifact: (input: ArtifactInput) => apiJson<{ artifact: MnemoryArtifact; artifacts: MnemoryArtifact[] }>('/mnemory/artifacts', input),


  deleteArtifact: (artifactId: string) =>
    apiJson<{ deleted: boolean; artifacts: MnemoryArtifact[] }>(`/mnemory/artifacts/${encodeURIComponent(artifactId)}`, undefined, 'DELETE'),
};
