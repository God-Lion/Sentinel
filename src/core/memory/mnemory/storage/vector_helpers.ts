import crypto from 'node:crypto';
import type { MemoryItem, MemoryMetadata } from '../types.js';

export function sha256(data: string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function buildOwnerScopeCondition(userId?: string | null, ownerId?: string | null): any {
  if (!ownerId) {
    if (!userId) return null;
    return {
      key: 'user_id',
      match: { value: userId },
    };
  }
  return {
    should: [
      { key: 'owner_id', match: { value: ownerId } },
      {
        must: [
          { is_empty: { key: 'owner_id' } },
          { key: 'user_id', match: { value: ownerId } },
        ],
      },
    ],
  };
}

export function activeRevisionCondition(): any {
  return {
    should: [
      { key: 'revision_state', match: { value: 'active' } },
      { is_empty: { key: 'revision_state' } },
    ],
  };
}

export function collapseActiveRevisions(memories: MemoryItem[]): MemoryItem[] {
  const selected = new Map<string, MemoryItem>();
  const order: string[] = [];

  for (const memory of memories) {
    const lineageId = memory.metadata?.lineage_id || memory.id;
    const current = selected.get(lineageId);
    if (!current) {
      selected.set(lineageId, memory);
      order.push(lineageId);
      continue;
    }

    const currentRev = Number(current.metadata?.revision) || 1;
    const rev = Number(memory.metadata?.revision) || 1;
    if (rev > currentRev) {
      selected.set(lineageId, memory);
    }
  }

  return order.map((id) => selected.get(id)!);
}

const MEMORY_METADATA_DEFAULTS: Partial<MemoryMetadata> = {
  agent_id: null,
  memory_type: 'fact',
  categories: [],
  importance: 'normal',
  role: 'user',
  artifacts: [],
  event_date: null,
  ttl_days: null,
  expires_at: null,
  decayed_at: null,
  labels: {},
  last_accessed_at: null,
  access_count: 0,
  checked_at: null,
  memory_layer: 'consolidated',
  superseded_by: null,
  derived_from: null,
  revision_state: 'active',
  supersedes: null,
  revision_successor_id: null,
  revision_operation_id: null,
  provenance_quality: 'exact',
  validation_state: 'unverified',
  last_validated_at: null,
  source_session_id: null,
};

export function pointToMemoryItem(point: any): MemoryItem {
  const payload = point.payload || {};
  const definedEntries = Object.fromEntries(
    Object.entries(payload).filter(([, value]) => value !== undefined && value !== null)
  );
  const metadata: MemoryMetadata = {
    ...MEMORY_METADATA_DEFAULTS,
    user_id: payload.user_id,
    owner_id: payload.owner_id ?? payload.user_id,
    pinned: Boolean(payload.pinned),
    created_at_utc: payload.created_at_utc || payload.created_at,
    lineage_id: payload.lineage_id || String(point.id),
    revision: Number(payload.revision) || 1,
    validation_count: Number(payload.validation_count) || 0,
    ...definedEntries,
    ...payload,
  };

  return {
    id: String(point.id),
    text: payload.data || '',
    score: point.score,
    metadata,
    created_at: payload.created_at,
  };
}
