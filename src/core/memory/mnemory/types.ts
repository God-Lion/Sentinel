/**
 * Unified types for Mnemory in agent_pipeline.
 * Combines high-level pipeline types with mnemory-ts core engine types.
 */

// High-level pipeline client & UI types
export * from '../../../profiles/shared/mnemory_types.js';

// Core engine domain types
export type MemoryType = 'preference' | 'fact' | 'episodic' | 'procedural' | 'context';
export type ImportanceLevel = 'low' | 'normal' | 'high' | 'critical';
export type Role = 'user' | 'assistant';
export type RevisionState = 'pending' | 'active' | 'superseded' | 'source' | 'retracted' | 'aborted';
export type ProvenanceQuality = 'exact' | 'legacy_batch';
export type ValidationState = 'unverified' | 'confirmed' | 'disputed';

export interface ArtifactMetadata {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  created_at: string;
}

export interface MemoryMetadata {
  user_id: string;
  owner_id?: string | null;
  agent_id?: string | null;
  memory_type: MemoryType;
  categories: string[];
  importance: ImportanceLevel;
  pinned: boolean;
  role: Role;
  artifacts?: ArtifactMetadata[];
  event_date?: string | null;
  created_at_utc: string;
  ttl_days?: number | null;
  expires_at?: string | null;
  decayed_at?: string | null;
  labels?: Record<string, any>;
  last_accessed_at?: string | null;
  access_count?: number;
  checked_at?: string | null;
  memory_layer?: import('../../../profiles/shared/mnemory_types.js').MemoryLayer;
  superseded_by?: string | null;
  derived_from?: string[] | null;
  lineage_id: string;
  revision: number;
  revision_state: RevisionState;
  supersedes?: string | null;
  revision_successor_id?: string | null;
  revision_operation_id?: string | null;
  provenance_quality?: ProvenanceQuality;
  validation_state?: ValidationState;
  validation_count?: number;
  last_validated_at?: string | null;
  source_session_id?: string | null;
  revision_created_at_utc?: string;
  transition_token?: string | null;
  revision_operation_key_hash?: string | null;
  content_hash?: string;
  [key: string]: any;
}

export interface MemoryItem {
  id: string;
  text: string;
  score?: number;
  similarity?: number;
  metadata: MemoryMetadata;
  created_at?: string;
}

export interface MemoryRecord {
  id: string;
  content: string;
  text?: string;
  metadata: MemoryMetadata;
  created_at?: string;
}

export interface SparseVector {
  indices: number[];
  values: number[];
}

export interface SearchOptions {
  userId?: string;
  user_id?: string;
  query: string;
  ownerId?: string | null;
  owner_id?: string | null;
  agentId?: string | null;
  agent_id?: string | null;
  limit?: number;
  categories?: string[];
  memoryType?: MemoryType | MemoryType[];
  memory_type?: MemoryType | MemoryType[];
  pinned?: boolean;
  includeDecayed?: boolean;
  include_decayed?: boolean;
  score_threshold?: number;
  scoreThreshold?: number;
  dateStart?: string | null;
  dateEnd?: string | null;
  date_from?: string | null;
  date_to?: string | null;
  labels?: Record<string, any>;
  role?: Role | null;
  memoryLayer?: import('../../../profiles/shared/mnemory_types.js').MemoryLayer | null;
  memory_layer?: import('../../../profiles/shared/mnemory_types.js').MemoryLayer | null;
  activeOnly?: boolean;
  active_only?: boolean;
}

export interface ListOptions {
  userId?: string;
  user_id?: string;
  ownerId?: string | null;
  owner_id?: string | null;
  agentId?: string | null;
  agent_id?: string | null;
  limit?: number;
  offset?: string | number | Record<string, unknown> | null;
  categories?: string[];
  memoryType?: MemoryType | MemoryType[];
  memory_type?: MemoryType | MemoryType[];
  pinned?: boolean;
  includeDecayed?: boolean;
  include_decayed?: boolean;
  order_by?: 'created_at' | 'event_date' | 'last_accessed_at';
  order_desc?: boolean;
  labels?: Record<string, any>;
  role?: Role | null;
  memoryLayer?: import('../../../profiles/shared/mnemory_types.js').MemoryLayer | null;
  memory_layer?: import('../../../profiles/shared/mnemory_types.js').MemoryLayer | null;
  activeOnly?: boolean;
  active_only?: boolean;
  lineageId?: string | null;
  lineage_id?: string | null;
  revisionState?: RevisionState | RevisionState[] | null;
  revision_state?: RevisionState | RevisionState[] | null;
}

export interface MemorySessionData {
  session_id: string;
  user_id: string;
  agent_id?: string | null;
  created_at: string;
  last_accessed: string;
  ttl_seconds: number;
  known_memory_ids: string[];
  extracted_memories: string[];
  conversation_summary: string;
}

export interface SessionSummary {
  session_id: string;
  user_id: string;
  agent_id?: string | null;
  created_at: string;
  last_accessed: string;
  memory_count: number;
  extracted_count: number;
  summary_preview: string;
}
