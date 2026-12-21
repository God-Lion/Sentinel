/**
 * Vector store using Qdrant directly.
 * Handles all vector operations: insert, search, update, delete, scroll, and hybrid search.
 */
import crypto from 'node:crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import { LocalVectorClient } from './local_vector.js';
import { recordMnemoryStorageError } from './error_counters.js';
import type { Config } from '../config.js';
import { EmbeddingClient } from '../embeddings.js';
import { SparseEmbeddingClient } from '../sparse.js';
import type {
  MemoryItem,
  MemoryMetadata,
  MemoryRecord,
  SearchOptions,
  ListOptions,
  SparseVector,
} from '../types.js';

function sha256(data: string): string {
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

export class VectorStore {
  private config: Config;
  public readonly client: QdrantClient;
  private embeddingClient: EmbeddingClient;
  private sparseClient: SparseEmbeddingClient;
  private _collectionName: string;

  constructor(config: Config) {
    this.config = config;
    this.embeddingClient = new EmbeddingClient(config.embed);
    this.sparseClient = new SparseEmbeddingClient(config.memory.search_sparse_model);
    this._collectionName = config.vector.collection_name;

    const vc = config.vector;
    if (vc.is_remote) {
      const url = `http://${vc.qdrant_host}:${vc.qdrant_port}`;
      this.client = new QdrantClient({
        url,
        apiKey: vc.qdrant_api_key || undefined,
        checkCompatibility: false,
      });
    } else {
      // No Qdrant configured: an in-process store with the same surface, persisted to a SQLite file
      this.client = new LocalVectorClient() as unknown as QdrantClient;
    }
  }

  get collectionName(): string {
    return this._collectionName;
  }

  get embedding(): EmbeddingClient {
    return this.embeddingClient;
  }

  get sparse(): SparseEmbeddingClient {
    return this.sparseClient;
  }

  async ensureCollection(): Promise<void> {
    try {
      const collections = await this.client.getCollections();
      const exists = collections.collections.some((c) => c.name === this._collectionName);

      if (!exists) {
        await this.client.createCollection(this._collectionName, {
          vectors: {
            size: this.embeddingClient.dims,
            distance: 'Cosine',
          },
          sparse_vectors: {
            bm25: {
              modifier: 'idf',
            },
          },
        });
      }

      await this.ensureIndexes();
    } catch (err: any) {
      // Ignore if collection already exists or local mock
    }
  }

  private async ensureIndexes(): Promise<void> {
    const fields = [
      'user_id',
      'owner_id',
      'agent_id',
      'memory_type',
      'lineage_id',
      'revision_state',
      'supersedes',
      'derived_from',
      'source_session_id',
      'transition_token',
      'revision_operation_key_hash',
    ];

    for (const field of fields) {
      try {
        await this.client.createPayloadIndex(this._collectionName, {
          field_name: field,
          field_schema: 'keyword',
        });
      } catch (err) { recordMnemoryStorageError('vector', 'createPayloadIndex', err); }
    }

    try {
      await this.client.createPayloadIndex(this._collectionName, {
        field_name: 'pinned',
        field_schema: 'bool',
      });
    } catch (err) { recordMnemoryStorageError('vector', 'createPayloadIndex', err); }

    for (const dtField of ['created_at', 'expires_at']) {
      try {
        await this.client.createPayloadIndex(this._collectionName, {
          field_name: dtField,
          field_schema: 'datetime',
        });
      } catch (err) { recordMnemoryStorageError('vector', 'createPayloadIndex', err); }
    }

    try {
      await this.client.createPayloadIndex(this._collectionName, {
        field_name: 'event_date',
        field_schema: 'keyword',
      });
    } catch (err) { recordMnemoryStorageError('vector', 'createPayloadIndex', err); }

    for (const labelField of this.config.memory.labels_indexes || []) {
      try {
        await this.client.createPayloadIndex(this._collectionName, {
          field_name: `labels.${labelField}`,
          field_schema: 'keyword',
        });
      } catch (err) { recordMnemoryStorageError('vector', 'createPayloadIndex', err); }
    }
  }

  pointToMemory(point: any): MemoryItem {
    const payload = point.payload || {};
    const text = payload.data || '';

    const metadata: MemoryMetadata = {
      user_id: payload.user_id,
      owner_id: payload.owner_id ?? payload.user_id,
      agent_id: payload.agent_id ?? null,
      memory_type: payload.memory_type || 'fact',
      categories: payload.categories || [],
      importance: payload.importance || 'normal',
      pinned: Boolean(payload.pinned),
      role: payload.role || 'user',
      artifacts: payload.artifacts || [],
      event_date: payload.event_date ?? null,
      created_at_utc: payload.created_at_utc || payload.created_at,
      ttl_days: payload.ttl_days ?? null,
      expires_at: payload.expires_at ?? null,
      decayed_at: payload.decayed_at ?? null,
      labels: payload.labels ?? {},
      last_accessed_at: payload.last_accessed_at ?? null,
      access_count: payload.access_count ?? 0,
      checked_at: payload.checked_at ?? null,
      memory_layer: payload.memory_layer || 'consolidated',
      superseded_by: payload.superseded_by ?? null,
      derived_from: payload.derived_from ?? null,
      lineage_id: payload.lineage_id || String(point.id),
      revision: Number(payload.revision) || 1,
      revision_state: payload.revision_state || 'active',
      supersedes: payload.supersedes ?? null,
      revision_successor_id: payload.revision_successor_id ?? null,
      revision_operation_id: payload.revision_operation_id ?? null,
      provenance_quality: payload.provenance_quality || 'exact',
      validation_state: payload.validation_state || 'unverified',
      validation_count: Number(payload.validation_count) || 0,
      last_validated_at: payload.last_validated_at ?? null,
      source_session_id: payload.source_session_id ?? null,
      ...payload,
    };

    return {
      id: String(point.id),
      text,
      score: point.score,
      metadata,
      created_at: payload.created_at,
    };
  }

  async insert(options: {
    text: string;
    vector: number[];
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
    metadata: Record<string, any>;
    role?: 'user' | 'assistant';
    sparseVector?: SparseVector | null;
    memoryId?: string;
  }): Promise<string> {
    const memoryId = options.memoryId || crypto.randomUUID();
    const now = new Date().toISOString();

    const payload: Record<string, any> = {
      data: options.text,
      hash: sha256(options.text),
      created_at: now,
      user_id: options.userId,
      owner_id: options.ownerId || options.userId,
      role: options.role || 'user',
      ...options.metadata,
      fact_hash: sha256(options.text.trim().toLowerCase()),
      consumed_evidence_root_ids: options.metadata.consumed_evidence_root_ids || [],
    };

    if (options.agentId) {
      payload.agent_id = options.agentId;
      payload.agentId = options.agentId;
    }

    if (!payload.lineage_id) {
      payload.lineage_id = memoryId;
      payload.revision = 1;
      payload.revision_state = 'active';
    }

    const vectors: any = options.sparseVector
      ? {
          '': options.vector,
          bm25: {
            indices: options.sparseVector.indices,
            values: options.sparseVector.values,
          },
        }
      : options.vector;

    await this.client.upsert(this._collectionName, {
      points: [
        {
          id: memoryId,
          vector: vectors,
          payload,
        },
      ],
      wait: true,
    });

    return memoryId;
  }

  async insertBatch(
    points: Array<{
      text: string;
      vector: number[];
      userId: string;
      ownerId?: string | null;
      agentId?: string | null;
      metadata: Record<string, any>;
      role?: 'user' | 'assistant';
      sparseVector?: SparseVector | null;
      memoryId?: string;
    }>
  ): Promise<string[]> {
    if (!points || points.length === 0) return [];

    const now = new Date().toISOString();
    const pointStructs: any[] = [];
    const memoryIds: string[] = [];

    for (const p of points) {
      const memoryId = p.memoryId || crypto.randomUUID();
      memoryIds.push(memoryId);

      const payload: Record<string, any> = {
        data: p.text,
        hash: sha256(p.text),
        created_at: now,
        user_id: p.userId,
        owner_id: p.ownerId || p.userId,
        role: p.role || 'user',
        ...p.metadata,
        fact_hash: sha256(p.text.trim().toLowerCase()),
        consumed_evidence_root_ids: p.metadata?.consumed_evidence_root_ids || [],
      };

      if (p.agentId) {
        payload.agent_id = p.agentId;
      }

      if (!payload.lineage_id) {
        payload.lineage_id = memoryId;
        payload.revision = 1;
        payload.revision_state = 'active';
      }

      const vectors: any = p.sparseVector
        ? {
            '': p.vector,
            bm25: {
              indices: p.sparseVector.indices,
              values: p.sparseVector.values,
            },
          }
        : p.vector;

      pointStructs.push({
        id: memoryId,
        vector: vectors,
        payload,
      });
    }

    await this.client.upsert(this._collectionName, {
      points: pointStructs,
      wait: true,
    });

    return memoryIds;
  }

  async search(options: SearchOptions & { queryVector?: number[]; querySparseVector?: SparseVector | null }): Promise<{
    results: MemoryItem[];
    used_hybrid: boolean;
    search_mode: string;
  }> {
    const {
      userId,
      query,
      ownerId,
      agentId,
      limit = 100,
      categories,
      memoryType,
      pinned,
      includeDecayed,
      dateStart,
      dateEnd,
      labels,
      role,
      memoryLayer,
      activeOnly = true,
      queryVector,
      querySparseVector,
    } = options as any;

    const denseVector = queryVector || (await this.embeddingClient.embed(query));
    const sparseVec =
      querySparseVector !== undefined ? querySparseVector : this.sparseClient.embed(query);

    const ownerCond = buildOwnerScopeCondition(userId, ownerId);
    const mustConditions: any[] = ownerCond ? [ownerCond] : [];
    if (activeOnly) {
      mustConditions.push(activeRevisionCondition());
    }

    if (agentId) {
      mustConditions.push({ key: 'agent_id', match: { value: agentId } });
    }

    if (role) {
      mustConditions.push({ key: 'role', match: { value: role } });
    }

    if (memoryLayer) {
      mustConditions.push({ key: 'memory_layer', match: { value: memoryLayer } });
    }

    if (pinned !== undefined) {
      mustConditions.push({ key: 'pinned', match: { value: pinned } });
    }

    if (memoryType) {
      if (Array.isArray(memoryType)) {
        mustConditions.push({ key: 'memory_type', match: { any: memoryType } });
      } else {
        mustConditions.push({ key: 'memory_type', match: { value: memoryType } });
      }
    }

    if (categories && categories.length > 0) {
      mustConditions.push({ key: 'categories', match: { any: categories } });
    }

    if (labels) {
      for (const [k, v] of Object.entries(labels)) {
        if (Array.isArray(v)) {
          mustConditions.push({ key: `labels.${k}`, match: { any: v } });
        } else {
          mustConditions.push({ key: `labels.${k}`, match: { value: v } });
        }
      }
    }

    if (!includeDecayed) {
      const now = new Date().toISOString();
      mustConditions.push({
        should: [
          { is_empty: { key: 'expires_at' } },
          { key: 'expires_at', range: { gt: now } },
          { key: 'pinned', match: { value: true } },
        ],
      });
    }

    if (dateStart || dateEnd) {
      const rangeCond: any = {};
      if (dateStart) rangeCond.gte = dateStart;
      if (dateEnd) rangeCond.lte = dateEnd;
      mustConditions.push({ key: 'event_date', range: rangeCond });
    }

    const filter = { must: mustConditions };
    let results: any = null;
    let usedHybrid = false;
    let searchMode = 'dense-simple';

    if (sparseVec && sparseVec.indices.length > 0) {
      try {
        results = await this.client.query(this._collectionName, {
          prefetch: [
            {
              query: denseVector,
              filter,
              limit,
            },
            {
              query: {
                indices: sparseVec.indices,
                values: sparseVec.values,
              },
              using: 'bm25',
              filter,
              limit,
            },
          ],
          query: { fusion: 'rrf' },
          limit,
          with_payload: true,
        });
        usedHybrid = true;
        searchMode = 'hybrid';
      } catch (err: any) {
        recordMnemoryStorageError('vector', 'search_hybrid_fallback', err);
      }
    }

    if (!results) {
      results = await this.client.query(this._collectionName, {
        query: denseVector,
        filter,
        limit,
        with_payload: true,
      });
      searchMode = 'dense-simple';
    }

    const points = results.points || [];
    let memories = points.map((p: any) => this.pointToMemory(p));

    if (activeOnly) {
      memories = collapseActiveRevisions(memories).slice(0, limit);
    }

    return {
      results: memories,
      used_hybrid: usedHybrid,
      search_mode: searchMode,
    };
  }

  async searchSimilar(options: {
    vector: number[];
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
    limit?: number;
    excludeLayers?: string[];
  }): Promise<Array<{ id: string; text: string; score: number; type: string; categories: string[]; lineage_id: string; revision: number }>> {
    const { userId, ownerId, agentId, vector, limit = 5, excludeLayers } = options;

    const mustConditions: any[] = [
      buildOwnerScopeCondition(userId, ownerId),
      activeRevisionCondition(),
    ];

    if (agentId) {
      mustConditions.push({ key: 'agent_id', match: { value: agentId } });
    }

    const now = new Date().toISOString();
    mustConditions.push({
      should: [
        { is_empty: { key: 'expires_at' } },
        { key: 'expires_at', range: { gt: now } },
        { key: 'pinned', match: { value: true } },
      ],
    });

    const mustNotConditions: any[] = [];
    if (excludeLayers && excludeLayers.length > 0) {
      for (const layer of excludeLayers) {
        mustNotConditions.push({ key: 'memory_layer', match: { value: layer } });
      }
      if (excludeLayers.includes('consolidated')) {
        mustNotConditions.push({ is_empty: { key: 'memory_layer' } });
      }
    }

    const filter: any = { must: mustConditions };
    if (mustNotConditions.length > 0) {
      filter.must_not = mustNotConditions;
    }

    const response = await this.client.query(this._collectionName, {
      query: vector,
      filter,
      limit,
      with_payload: true,
    });

    const points = response.points || [];
    const memories = points.map((p: any) => ({
      id: String(p.id),
      text: p.payload?.data || '',
      score: p.score ?? 0,
      type: p.payload?.memory_type || '',
      categories: p.payload?.categories || [],
      lineage_id: p.payload?.lineage_id || String(p.id),
      revision: Number(p.payload?.revision) || 1,
    }));

    const selected = new Map<string, any>();
    for (const mem of memories) {
      const current = selected.get(mem.lineage_id);
      if (!current || mem.revision > current.revision) {
        selected.set(mem.lineage_id, mem);
      }
    }

    return Array.from(selected.values()).slice(0, limit);
  }

  async getById(memoryId: string): Promise<MemoryItem | null> {
    try {
      const res = await this.client.retrieve(this._collectionName, {
        ids: [memoryId],
        with_payload: true,
        with_vector: false,
      });
      if (res && res.length > 0) {
        return this.pointToMemory(res[0]);
      }
      return null;
    } catch (err) { recordMnemoryStorageError('vector', 'getById', err); return null; }
  }

  async getByIds(memoryIds: string[]): Promise<MemoryItem[]> {
    if (!memoryIds || memoryIds.length === 0) return [];
    try {
      const res = await this.client.retrieve(this._collectionName, {
        ids: memoryIds,
        with_payload: true,
        with_vector: false,
      });
      return res.map((p) => this.pointToMemory(p));
    } catch (err) { recordMnemoryStorageError('vector', 'getByIds', err); return []; }
  }

  async getAll(options: ListOptions): Promise<{ results: MemoryItem[]; next_offset?: string | number | Record<string, unknown> | null }> {
    const userId = options.userId || options.user_id || '';
    const ownerId = options.ownerId || options.owner_id;
    const agentId = options.agentId || options.agent_id;
    const limit = options.limit ?? 100;
    const offset = options.offset;
    const categories = options.categories;
    const memoryType = options.memoryType || options.memory_type;
    const pinned = options.pinned;
    const includeDecayed = options.includeDecayed || options.include_decayed;
    const labels = options.labels;
    const role = options.role;
    const memoryLayer = options.memoryLayer || options.memory_layer;
    const activeOnly = options.activeOnly ?? options.active_only ?? true;
    const lineageId = options.lineageId || options.lineage_id;
    const revisionState = options.revisionState || options.revision_state;

    const mustConditions: any[] = [buildOwnerScopeCondition(userId, ownerId)];

    if (activeOnly) {
      mustConditions.push(activeRevisionCondition());
    }

    if (lineageId) {
      mustConditions.push({ key: 'lineage_id', match: { value: lineageId } });
    }

    if (revisionState) {
      if (Array.isArray(revisionState)) {
        mustConditions.push({ key: 'revision_state', match: { any: revisionState } });
      } else {
        mustConditions.push({ key: 'revision_state', match: { value: revisionState } });
      }
    }

    if (agentId) {
      mustConditions.push({ key: 'agent_id', match: { value: agentId } });
    }

    if (role) {
      mustConditions.push({ key: 'role', match: { value: role } });
    }

    if (memoryLayer) {
      mustConditions.push({ key: 'memory_layer', match: { value: memoryLayer } });
    }

    if (pinned !== undefined) {
      mustConditions.push({ key: 'pinned', match: { value: pinned } });
    }

    if (memoryType) {
      if (Array.isArray(memoryType)) {
        mustConditions.push({ key: 'memory_type', match: { any: memoryType } });
      } else {
        mustConditions.push({ key: 'memory_type', match: { value: memoryType } });
      }
    }

    if (categories && categories.length > 0) {
      mustConditions.push({ key: 'categories', match: { any: categories } });
    }

    if (labels) {
      for (const [k, v] of Object.entries(labels)) {
        if (Array.isArray(v)) {
          mustConditions.push({ key: `labels.${k}`, match: { any: v } });
        } else {
          mustConditions.push({ key: `labels.${k}`, match: { value: v } });
        }
      }
    }

    if (!includeDecayed) {
      const now = new Date().toISOString();
      mustConditions.push({
        should: [
          { is_empty: { key: 'expires_at' } },
          { key: 'expires_at', range: { gt: now } },
          { key: 'pinned', match: { value: true } },
        ],
      });
    }

    const scrollRes = await this.client.scroll(this._collectionName, {
      filter: { must: mustConditions },
      limit,
      offset: offset as any,
      with_payload: true,
      with_vector: false,
    });

    let memories = (scrollRes.points || []).map((p) => this.pointToMemory(p));

    if (activeOnly) {
      memories = collapseActiveRevisions(memories).slice(0, limit);
    }

    return {
      results: memories,
      next_offset: scrollRes.next_page_offset ?? null,
    };
  }

  async update(options: {
    memoryId: string;
    text?: string;
    vector?: number[];
    sparseVector?: SparseVector | null;
    metadata?: Record<string, any>;
  }): Promise<void> {
    const { memoryId, text, vector, sparseVector, metadata } = options;

    if (text) {
      const point = await this.getById(memoryId);
      if (!point) {
        throw new Error(`Memory ${memoryId} not found`);
      }

      const denseVec = vector || (await this.embeddingClient.embed(text));
      const sparseVec =
        sparseVector !== undefined ? sparseVector : this.sparseClient.embed(text);

      const payload: Record<string, any> = {
        ...point.metadata,
        data: text,
        hash: sha256(text),
        fact_hash: sha256(text.trim().toLowerCase()),
        ...(metadata || {}),
      };

      const vectors: any = sparseVec
        ? {
            '': denseVec,
            bm25: {
              indices: sparseVec.indices,
              values: sparseVec.values,
            },
          }
        : denseVec;

      await this.client.upsert(this._collectionName, {
        points: [
          {
            id: memoryId,
            vector: vectors,
            payload,
          },
        ],
        wait: true,
      });
    } else if (metadata) {
      await this.setPayload(memoryId, metadata);
    }
  }

  async setPayload(memoryId: string, payload: Record<string, any>): Promise<void> {
    await this.client.setPayload(this._collectionName, {
      points: [memoryId],
      payload,
      wait: true,
    });
  }

  async updateMetadata(memoryId: string, metadata: Record<string, any>): Promise<void> {
    return this.setPayload(memoryId, metadata);
  }

  async deletePayloadKeys(memoryId: string, keys: string[]): Promise<void> {
    await this.client.deletePayload(this._collectionName, {
      points: [memoryId],
      keys,
      wait: true,
    });
  }

  async deleteById(memoryId: string): Promise<void> {
    await this.client.delete(this._collectionName, {
      points: [memoryId],
      wait: true,
    });
  }

  async deleteByIds(memoryIds: string[]): Promise<void> {
    if (!memoryIds || memoryIds.length === 0) return;
    await this.client.delete(this._collectionName, {
      points: memoryIds,
      wait: true,
    });
  }

  async deleteAllForUser(userId: string): Promise<void> {
    await this.client.delete(this._collectionName, {
      filter: {
        must: [{ key: 'user_id', match: { value: userId } }],
      },
      wait: true,
    });
  }

  async count(filter?: any): Promise<number> {
    const res = await this.client.count(this._collectionName, {
      filter,
      exact: true,
    });
    return res.count;
  }
}
