/** Every category a memory can be filed under; the UI offers exactly these. */
export const MEMORY_CATEGORIES = [
  'architectural_decision',
  'security_policy',
  'user_preference',
  'system_fact',
  'codebase_convention',
  'milestone',
  'business_rule',
  'general',
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export type MemoryLayer = 'raw' | 'consolidated';

export interface MnemoryEntry {
  id: string;
  content: string;
  category: MemoryCategory;
  agentId: string;
  memoryLayer: MemoryLayer;
  confidence: number;
  metadata: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

export interface MnemoryArtifactEdit {
  agentId: string;
  editedAt: string;
  changeSummary?: string;
}

export interface MnemoryArtifact {
  artifactId: string;
  title: string;
  content: string;
  tags: string[];
  agentId: string;
  createdBy?: string;
  createdAt: string;
  lastEditedBy?: string;
  updatedAt?: string;
  version?: number;
  editHistory?: MnemoryArtifactEdit[];
  /** The initiative (Board task) whose run produced this artifact; unset for artifacts made by hand. */
  taskId?: string;
}

export interface StoreArtifactInput {
  artifactId?: string;
  title: string;
  content: string;
  tags?: string[];
  agentId?: string;
  createdBy?: string;
  lastEditedBy?: string;
  changeSummary?: string;
  createdAt?: string;
  taskId?: string;
}

export interface MnemoryRecallQuery {
  query: string;
  agentId?: string;
  category?: MemoryCategory;
  limit?: number;
  temporalContext?: string;
  memoryLayer?: 'raw' | 'consolidated' | 'all';
}

export interface MnemoryRecallResult {
  query: string;
  memories: MnemoryEntry[];
  totalFound: number;
  latencyMs: number;
  source: 'live_mnemory_service' | 'local_resilient_store';
}

export interface MnemoryRememberInput {
  content: string;
  category?: MemoryCategory;
  agentId?: string;
  metadata?: Record<string, any>;
  memoryLayer?: MemoryLayer;
}

export interface MnemoryHealthCheckResult {
  passed: boolean;
  duplicateCount: number;
  contradictionCount: number;
  promptInjectionDetected: boolean;
  totalMemories: number;
  issues: string[];
  auditTimestamp: string;
}

export interface MnemoryServerConfig {
  baseUrl: string;
  mcpEndpoint: string;
  apiKey?: string;
  defaultAgentId: string;
  instructionMode: 'proactive' | 'passive' | 'personality';
  timeoutMs: number;
}
