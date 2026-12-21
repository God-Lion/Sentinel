/**
 * Business logic layer for mnemory-ts: orchestrates vector store, artifact store, validation, reranking, and lifecycle.
 */
import crypto from 'node:crypto';
import type { Config } from './config.js';
import { VectorStore } from './storage/vector.js';
import { ArtifactStore } from './storage/artifact.js';
import { recordMnemoryStorageError } from './storage/error_counters.js';
import { RevisionService } from './revisions.js';
import { LLMClient, parseJsonResponse } from './llm.js';
import {
  PREDEFINED_CATEGORIES,
  IMPORTANCE_WEIGHTS,
  validateCategories,
  validateMemoryType,
  validateImportance,
  countCategories,
} from './categories.js';
import {
  buildExtractionPrompt,
  parseExtractionResponse,
  buildRememberExtractionPrompt,
  parseRememberExtractionResponse,
  buildShortenPrompt,
  buildQueryGenerationPrompt,
  buildRerankPrompt,
  buildAnswerPrompt,
  buildSummaryCompactionPrompt,
  buildClassificationPrompt,
} from './prompts.js';
import {
  CORE_MEMORIES_PREAMBLE,
  detectInjectionPatterns,
  wrapMemoryItem,
} from './sanitize.js';
import {
  buildExpiryMetadata,
  buildReinforcementMetadata,
  applyValidationAndDecayScore,
  shouldExclude,
} from './ttl.js';
import { TTLCache } from './cache.js';
import type {
  ArtifactMetadata,
  ImportanceLevel,
  ListOptions,
  MemoryItem,
  MemoryLayer,
  MemoryMetadata,
  MemoryType,
  Role,
  SearchOptions,
} from './types.js';

const MAX_ID_LENGTH = 256;

function validateId(value: string, name: string): string {
  if (!value || !value.trim()) {
    throw new Error(`${name} must not be empty`);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_ID_LENGTH) {
    throw new Error(`${name} too long (max ${MAX_ID_LENGTH} chars)`);
  }
  return trimmed;
}

export interface AddMemoryOptions {
  content: string;
  userId: string;
  ownerId?: string | null;
  agentId?: string | null;
  role?: Role;
  infer?: boolean;
  categories?: string[];
  memoryType?: MemoryType;
  importance?: ImportanceLevel;
  pinned?: boolean;
  ttlDays?: number | null;
  eventDate?: string | null;
  labels?: Record<string, any>;
  context?: string | null;
  memoryLayer?: MemoryLayer;
}

export interface RememberOptions {
  content: string;
  userId: string;
  ownerId?: string | null;
  agentId?: string | null;
  sessionId: string;
  sessionContext?: {
    extracted_memories?: string[];
    conversation_summary?: string;
  };
  context?: string | null;
}

export class MemoryService {
  readonly config: Config;
  readonly vector: VectorStore;
  readonly artifactStore: ArtifactStore;
  readonly revisions: RevisionService;
  readonly llm: LLMClient;
  readonly findLlm: LLMClient;
  private categoriesCache: TTLCache<string, Record<string, number>>;
  private coreCache: TTLCache<string, { text: string; count: number; memory_ids: string[] }>;

  constructor(
    config: Config,
    dependencies?: {
      vector?: VectorStore;
      artifactStore?: ArtifactStore;
      llm?: LLMClient;
    }
  ) {
    this.config = config;
    this.vector = dependencies?.vector || new VectorStore(config);
    this.artifactStore =
      dependencies?.artifactStore ||
      new ArtifactStore(config.artifact, config.memory.max_artifact_size);
    this.revisions = new RevisionService(this.vector);
    this.llm = dependencies?.llm || new LLMClient(config.llm);
    this.categoriesCache = new TTLCache<string, Record<string, number>>(300);
    this.coreCache = new TTLCache<string, { text: string; count: number; memory_ids: string[] }>(60);

    if (config.memory.find_model) {
      this.findLlm = new LLMClient({
        ...config.llm,
        model: config.memory.find_model,
        reasoning_effort: config.memory.find_reasoning_effort,
      });
    } else {
      this.findLlm = this.llm;
    }
  }

  private invalidateCaches(userId: string): void {
    this.categoriesCache.invalidate(userId);
    this.coreCache.invalidatePrefix(userId);
  }

  async initialize(): Promise<void> {
    await this.vector.ensureCollection();
  }

  async addMemory(options: AddMemoryOptions): Promise<Array<Record<string, any>>> {
    const userId = validateId(options.userId, 'user_id');
    const ownerId = options.ownerId ? validateId(options.ownerId, 'owner_id') : userId;
    const agentId = options.agentId ? validateId(options.agentId, 'agent_id') : null;
    const role: Role = options.role || 'user';
    const infer = options.infer ?? true;

    if (role === 'assistant' && !agentId) {
      throw new Error("agent_id is required when role='assistant'");
    }

    if (infer) {
      return await this.addWithInference({ ...options, userId, ownerId, agentId, role });
    } else {
      return await this.addDirect({ ...options, userId, ownerId, agentId, role });
    }
  }

  private async addWithInference(options: AddMemoryOptions): Promise<Array<Record<string, any>>> {
    const { content, userId, ownerId, agentId, role = 'user', context, memoryLayer = 'consolidated' } = options;

    detectInjectionPatterns(content);

    // 1. Fetch similar candidates for deduplication
    const contentVector = await this.vector.embedding.embed(content);
    const candidates = await this.vector.searchSimilar({
      vector: contentVector,
      userId,
      ownerId,
      agentId,
      limit: 10,
    });

    const explicitFields: Record<string, any> = {};
    if (options.categories && options.categories.length > 0) {
      explicitFields.categories = options.categories;
    }
    if (options.memoryType) {
      explicitFields.memory_type = options.memoryType;
    }
    if (options.importance) {
      explicitFields.importance = options.importance;
    }
    if (options.pinned !== undefined) {
      explicitFields.pinned = options.pinned;
    }

    // 2. Build and execute extraction prompt
    const [messages, jsonSchema, idMapping] = buildExtractionPrompt(content, {
      role,
      existingMemories: candidates,
      availableCategories: Object.keys(PREDEFINED_CATEGORIES),
      explicitFields: Object.keys(explicitFields).length > 0 ? explicitFields : undefined,
      maxMemoryLength: this.config.memory.max_memory_length,
      eventDate: options.eventDate,
      context,
    });

    const rawResponse = await this.llm.generate(messages as any, {
      json_schema: jsonSchema,
      operation: 'extract',
    });

    const [actions, storeArtifact] = parseExtractionResponse(rawResponse, idMapping);

    // 3. Shorten any oversized actions if needed
    const validatedActions: Array<Record<string, any>> = [];
    for (const act of actions) {
      if (act.text.length > this.config.memory.max_memory_length) {
        try {
          const [shortenMessages, shortenSchema] = buildShortenPrompt(
            act,
            this.config.memory.max_memory_length
          );
          const shortenRes = await this.llm.generate(shortenMessages as any, {
            json_schema: shortenSchema,
            operation: 'shorten',
          });
          const [splitActions] = parseExtractionResponse(shortenRes, idMapping);
          if (splitActions.length > 0) {
            validatedActions.push(...splitActions);
            continue;
          }
        } catch (err) { recordMnemoryStorageError('memory', 'op', err); }
      }
      validatedActions.push(act);
    }

    // 4. Optionally save artifact
    let artifactMeta: ArtifactMetadata | null = null;
    if (storeArtifact) {
      artifactMeta = await this.artifactStore.save(
        userId,
        content,
        'source_note.md',
        'text/markdown'
      );
    }

    // 5. Execute actions
    const results: Array<Record<string, any>> = [];
    for (const actionItem of validatedActions) {
      const res = await this.executeAction(actionItem, {
        userId,
        ownerId,
        agentId,
        role,
        memoryLayer,
        labels: options.labels,
        ttlDays: options.ttlDays,
        artifactMeta,
      });
      if (res) {
        results.push(res);
      }
    }

    return results;
  }

  private async addDirect(options: AddMemoryOptions): Promise<Array<Record<string, any>>> {
    const { content, userId, ownerId, agentId, role = 'user', memoryLayer = 'consolidated' } = options;

    let memType = options.memoryType;
    let categories = options.categories;
    let importance = options.importance;
    let pinned = options.pinned;

    const missingFields: string[] = [];
    if (!memType) missingFields.push('memory_type');
    if (!categories || categories.length === 0) missingFields.push('categories');
    if (!importance) missingFields.push('importance');
    if (pinned === undefined) missingFields.push('pinned');

    if (missingFields.length > 0 && this.config.memory.auto_classify) {
      try {
        const [messages, jsonSchema] = buildClassificationPrompt(content, missingFields);
        const classificationRes = await this.llm.generate(messages as any, {
          json_schema: jsonSchema,
          operation: 'classify',
        });
        const parsed = parseJsonResponse(classificationRes);
        if (!memType && parsed.memory_type) memType = validateMemoryType(parsed.memory_type);
        if ((!categories || categories.length === 0) && Array.isArray(parsed.categories)) {
          categories = validateCategories(parsed.categories);
        }
        if (!importance && parsed.importance) importance = validateImportance(parsed.importance);
        if (pinned === undefined && parsed.pinned !== undefined) pinned = Boolean(parsed.pinned);
      } catch (err) { recordMnemoryStorageError('memory', 'op', err); }
    }

    const effectiveType = memType || 'fact';
    const effectiveCategories = categories || [];
    const effectiveImportance = importance || 'normal';
    const effectivePinned = pinned ?? false;

    const expiryMeta = buildExpiryMetadata(options.ttlDays, effectiveType, this.config.memory);
    const initialRev = RevisionService.initialMetadata(crypto.randomUUID());

    const metadata: MemoryMetadata = {
      user_id: userId,
      owner_id: ownerId || userId,
      agent_id: agentId,
      memory_type: effectiveType,
      categories: effectiveCategories,
      importance: effectiveImportance,
      pinned: effectivePinned,
      role,
      event_date: options.eventDate || null,
      created_at_utc: new Date().toISOString(),
      labels: options.labels || {},
      memory_layer: memoryLayer,
      lineage_id: initialRev.lineage_id!,
      revision: initialRev.revision!,
      revision_state: initialRev.revision_state!,
      artifacts: [],
      ...expiryMeta,
    };

    const denseVector = await this.vector.embedding.embed(content);
    const sparseVector = this.vector.sparse.embed(content);

    const memoryId = await this.vector.insert({
      memoryId: metadata.lineage_id,
      text: content,
      vector: denseVector,
      sparseVector,
      userId,
      ownerId,
      agentId,
      metadata,
      role,
    });

    this.invalidateCaches(userId);

    return [
      {
        id: memoryId,
        text: content,
        action: 'ADD',
        memory_type: effectiveType,
        categories: effectiveCategories,
        importance: effectiveImportance,
        pinned: effectivePinned,
      },
    ];
  }

  private async executeAction(
    actionItem: Record<string, any>,
    env: {
      userId: string;
      ownerId?: string | null;
      agentId?: string | null;
      role: Role;
      memoryLayer: MemoryLayer;
      labels?: Record<string, any>;
      ttlDays?: number | null;
      artifactMeta?: ArtifactMetadata | null;
    }
  ): Promise<Record<string, any> | null> {
    const { action, text, target_id, memory_type, categories, importance, pinned, event_date } = actionItem;

    if (action === 'SKIP') {
      return null;
    }

    if (action === 'CONFIRM' && target_id) {
      await this.revisions.confirm({
        targetId: target_id,
        userId: env.userId,
        ownerId: env.ownerId,
      });
      return {
        id: target_id,
        text,
        action: 'CONFIRM',
        memory_type,
        categories,
        importance,
        pinned,
      };
    }

    if (action === 'UPDATE' && target_id) {
      const nextId = await this.revisions.revise({
        targetId: target_id,
        newText: text,
        userId: env.userId,
        ownerId: env.ownerId,
        agentId: env.agentId,
        metadata: {
          memory_type,
          categories,
          importance,
          pinned,
          event_date,
          labels: env.labels || {},
          artifacts: env.artifactMeta ? [env.artifactMeta] : [],
        },
      });

      return {
        id: nextId,
        text,
        action: 'UPDATE',
        target_id,
        memory_type,
        categories,
        importance,
        pinned,
      };
    }

    // Default: ADD
    const expiryMeta = buildExpiryMetadata(env.ttlDays, memory_type, this.config.memory);
    const memoryId = crypto.randomUUID();
    const initialRev = RevisionService.initialMetadata(memoryId);

    const metadata: MemoryMetadata = {
      user_id: env.userId,
      owner_id: env.ownerId || env.userId,
      agent_id: env.agentId,
      memory_type,
      categories,
      importance,
      pinned,
      role: env.role,
      event_date: event_date || null,
      created_at_utc: new Date().toISOString(),
      labels: env.labels || {},
      memory_layer: env.memoryLayer,
      lineage_id: initialRev.lineage_id!,
      revision: initialRev.revision!,
      revision_state: initialRev.revision_state!,
      artifacts: env.artifactMeta ? [env.artifactMeta] : [],
      ...expiryMeta,
    };

    const denseVector = await this.vector.embedding.embed(text);
    const sparseVector = this.vector.sparse.embed(text);

    await this.vector.insert({
      memoryId,
      text,
      vector: denseVector,
      sparseVector,
      userId: env.userId,
      ownerId: env.ownerId,
      agentId: env.agentId,
      metadata,
      role: env.role,
    });

    return {
      id: memoryId,
      text,
      action: 'ADD',
      memory_type,
      categories,
      importance,
      pinned,
    };
  }

  async remember(options: RememberOptions): Promise<{
    memories: Array<Record<string, any>>;
    summary: string;
    artifact_saved: boolean;
  }> {
    const userId = validateId(options.userId, 'user_id');
    const ownerId = options.ownerId ? validateId(options.ownerId, 'owner_id') : userId;
    const agentId = options.agentId ? validateId(options.agentId, 'agent_id') : null;

    // Stage 1: Extract candidate facts from conversation with session context
    const [messages, jsonSchema] = buildRememberExtractionPrompt(options.content, {
      sessionContext: options.sessionContext,
      availableCategories: Object.keys(PREDEFINED_CATEGORIES),
      maxMemoryLength: this.config.memory.max_memory_length,
      context: options.context,
    });

    const rawRes = await this.llm.generate(messages as any, {
      json_schema: jsonSchema,
      operation: 'remember_extract',
    });

    const extraction = parseRememberExtractionResponse(rawRes);
    const extractedFacts = extraction.memories;
    const runningSummary = extraction.running_summary;

    let artifactMeta: ArtifactMetadata | null = null;
    if (extraction.store_artifact) {
      artifactMeta = await this.artifactStore.save(
        userId,
        options.content,
        'conversation_artifact.md',
        'text/markdown'
      );
    }

    // Stage 2: Store extracted facts as raw layer memories
    const storedMemories: Array<Record<string, any>> = [];
    for (const fact of extractedFacts) {
      if (fact.role === 'assistant' && !agentId) {
        continue;
      }

      const expiryMeta = buildExpiryMetadata(null, fact.memory_type, this.config.memory);
      const memoryId = crypto.randomUUID();
      const initialRev = RevisionService.initialMetadata(memoryId);

      const metadata: MemoryMetadata = {
        user_id: userId,
        owner_id: ownerId,
        agent_id: fact.role === 'assistant' ? agentId : null,
        memory_type: fact.memory_type,
        categories: fact.categories,
        importance: fact.importance,
        pinned: fact.pinned,
        role: fact.role,
        event_date: fact.event_date || null,
        created_at_utc: new Date().toISOString(),
        memory_layer: 'raw',
        lineage_id: initialRev.lineage_id!,
        revision: initialRev.revision!,
        revision_state: initialRev.revision_state!,
        artifacts: artifactMeta ? [artifactMeta] : [],
        ...expiryMeta,
      };

      const denseVector = await this.vector.embedding.embed(fact.text);
      const sparseVector = this.vector.sparse.embed(fact.text);

      await this.vector.insert({
        memoryId,
        text: fact.text,
        vector: denseVector,
        sparseVector,
        userId,
        ownerId,
        agentId: metadata.agent_id,
        metadata,
        role: fact.role,
      });

      storedMemories.push({
        id: memoryId,
        text: fact.text,
        role: fact.role,
        memory_type: fact.memory_type,
        categories: fact.categories,
        importance: fact.importance,
      });
    }

    return {
      memories: storedMemories,
      summary: runningSummary,
      artifact_saved: Boolean(artifactMeta),
    };
  }

  async searchMemories(options: SearchOptions): Promise<{
    results: MemoryItem[];
    used_hybrid: boolean;
    search_mode: string;
  }> {
    const searchRes = await this.vector.search(options);

    // Apply importance boost and decay adjustments
    const boosted = searchRes.results.map((mem) => {
      const impWeight = IMPORTANCE_WEIGHTS[mem.metadata.importance] ?? 0.4;
      const baseScore = mem.score ?? 0;
      const weightedScore = baseScore * 0.9 + (1 - 0.9) * impWeight;
      const finalScore = applyValidationAndDecayScore({ ...mem, score: weightedScore }, this.config.memory);

      return {
        ...mem,
        score: finalScore,
      };
    });

    // Filter out decayed/expired unless included
    const filtered = boosted.filter((m) => !shouldExclude(m, options.includeDecayed));

    // Access tracking reinforcement
    if (this.config.memory.track_memory_access) {
      for (const m of filtered.slice(0, 10)) {
        const updates = buildReinforcementMetadata(m);
        this.vector.setPayload(m.id, updates).catch(() => {});
      }
    }

    return {
      results: filtered,
      used_hybrid: searchRes.used_hybrid,
      search_mode: searchRes.search_mode,
    };
  }

  async searchMemoriesDualScope(
    options: SearchOptions
  ): Promise<{ results: MemoryItem[]; used_hybrid: boolean; search_mode: string }> {
    if (!options.agentId) {
      return await this.searchMemories(options);
    }

    const [userScope, agentScope] = await Promise.all([
      this.searchMemories({ ...options, agentId: null }),
      this.searchMemories(options),
    ]);

    const seenIds = new Set<string>();
    const combined: MemoryItem[] = [];

    for (const item of [...agentScope.results, ...userScope.results]) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        combined.push(item);
      }
    }

    combined.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    return {
      results: combined.slice(0, options.limit || 100),
      used_hybrid: agentScope.used_hybrid || userScope.used_hybrid,
      search_mode: agentScope.search_mode,
    };
  }

  async findMemories(
    question: string,
    options: {
      userId: string;
      ownerId?: string | null;
      agentId?: string | null;
      limit?: number;
      context?: string;
    }
  ): Promise<{ results: MemoryItem[]; queries: string[] }> {
    const { userId, ownerId, agentId, limit = 5, context } = options;

    // 1. Generate diverse queries via LLM
    const [messages, jsonSchema] = buildQueryGenerationPrompt(question, {
      numQueries: this.config.memory.find_memories_queries,
      context,
    });

    let generatedQueries: string[] = [question];
    let dateRange: { start?: string | null; end?: string | null } | null = null;

    try {
      const qRes = await this.findLlm.generate(messages as any, {
        json_schema: jsonSchema,
        operation: 'query_gen',
      });
      const parsed = parseJsonResponse(qRes);
      if (Array.isArray(parsed.queries) && parsed.queries.length > 0) {
        generatedQueries = parsed.queries;
      }
      dateRange = parsed.date_range || null;
    } catch (err) { recordMnemoryStorageError('memory', 'op', err); }

    // 2. Search vector store across all queries
    const candidateMap = new Map<string, MemoryItem>();

    for (const q of generatedQueries) {
      const searchRes = await this.searchMemoriesDualScope({
        userId,
        ownerId,
        agentId,
        query: q,
        limit: 10,
        dateStart: dateRange?.start,
        dateEnd: dateRange?.end,
      });

      for (const item of searchRes.results) {
        candidateMap.set(item.id, item);
      }
    }

    const candidateList = Array.from(candidateMap.values());
    if (candidateList.length === 0) {
      return { results: [], queries: generatedQueries };
    }

    // 3. Rerank candidates with LLM
    try {
      const [rerankMessages, rerankSchema] = buildRerankPrompt(question, candidateList);
      const rerankRes = await this.findLlm.generate(rerankMessages as any, {
        json_schema: rerankSchema,
        operation: 'rerank',
      });
      const parsed = parseJsonResponse(rerankRes);

      if (Array.isArray(parsed.scored)) {
        for (const s of parsed.scored) {
          const item = candidateMap.get(s.id);
          if (item) {
            item.score = Number(s.score) || 0;
          }
        }
      }
    } catch (err) { recordMnemoryStorageError('memory', 'op', err); }

    const reranked = Array.from(candidateMap.values())
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, limit);

    return { results: reranked, queries: generatedQueries };
  }

  async askMemories(
    question: string,
    options: {
      userId: string;
      ownerId?: string | null;
      agentId?: string | null;
      limit?: number;
      context?: string;
    }
  ): Promise<{ answer: string; memories: MemoryItem[]; queries: string[] }> {
    const { results: memories, queries } = await this.findMemories(question, options);

    const messages = buildAnswerPrompt(question, memories);
    const answer = await this.findLlm.generate(messages as any, {
      operation: 'answer',
    });

    return { answer, memories, queries };
  }

  async getCoreMemories(options: {
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
  }): Promise<{ text: string; memory_ids: Set<string> }> {
    const { userId, ownerId, agentId } = options;
    const cacheKey = `${userId}:${agentId || 'none'}`;
    const cached = this.coreCache.get(cacheKey);
    if (cached) {
      return { text: cached.text, memory_ids: new Set(cached.memory_ids) };
    }

    const listRes = await this.vector.getAll({
      userId,
      ownerId,
      agentId,
      activeOnly: true,
      limit: 100,
    });

    const activeMemories = listRes.results;
    const includedIds = new Set<string>();

    const sections: Record<string, string[]> = {
      agent_identity: [],
      agent_knowledge: [],
      user_facts: [],
      user_preferences: [],
      other: [],
    };

    for (const mem of activeMemories) {
      if (!mem.metadata.pinned && mem.metadata.importance === 'low') {
        continue;
      }

      includedIds.add(mem.id);
      const formatted = `- ${wrapMemoryItem(mem.text)}`;

      if (mem.metadata.role === 'assistant') {
        if (mem.metadata.memory_type === 'preference' || mem.metadata.pinned) {
          sections.agent_identity.push(formatted);
        } else {
          sections.agent_knowledge.push(formatted);
        }
      } else {
        if (mem.metadata.memory_type === 'preference') {
          sections.user_preferences.push(formatted);
        } else if (mem.metadata.memory_type === 'fact') {
          sections.user_facts.push(formatted);
        } else {
          sections.other.push(formatted);
        }
      }
    }

    const outputLines: string[] = [CORE_MEMORIES_PREAMBLE, ''];

    if (sections.agent_identity.length > 0) {
      outputLines.push('### Agent Identity', ...sections.agent_identity, '');
    }
    if (sections.agent_knowledge.length > 0) {
      outputLines.push('### Agent Knowledge', ...sections.agent_knowledge, '');
    }
    if (sections.user_facts.length > 0) {
      outputLines.push('### User Facts', ...sections.user_facts, '');
    }
    if (sections.user_preferences.length > 0) {
      outputLines.push('### User Preferences', ...sections.user_preferences, '');
    }
    if (sections.other.length > 0) {
      outputLines.push('### Other Memories', ...sections.other, '');
    }

    const text = outputLines.join('\n').trim();
    this.coreCache.set(cacheKey, {
      text,
      count: includedIds.size,
      memory_ids: Array.from(includedIds),
    });

    return {
      text,
      memory_ids: includedIds,
    };
  }

  async getRecentMemories(options: {
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
    days?: number;
    limit?: number;
  }): Promise<string> {
    const { userId, ownerId, agentId, days = 7, limit = 25 } = options;

    const startDate = new Date(Date.now() - days * 86400 * 1000).toISOString();

    const listRes = await this.vector.getAll({
      userId,
      ownerId,
      agentId,
      activeOnly: true,
      limit,
    });

    const recent = listRes.results.filter(
      (m) => (m.metadata.created_at_utc || '') >= startDate
    );

    if (recent.length === 0) {
      return 'No recent activity recorded.';
    }

    const lines = recent.map((m) => `- [${m.metadata.created_at_utc?.slice(0, 10)}] ${wrapMemoryItem(m.text)}`);
    return lines.join('\n');
  }

  async updateMemory(options: {
    memoryId: string;
    text: string;
    userId: string;
    ownerId?: string | null;
    metadata?: Partial<MemoryMetadata>;
  }): Promise<string> {
    const newId = await this.revisions.revise({
      targetId: options.memoryId,
      newText: options.text,
      userId: options.userId,
      ownerId: options.ownerId,
      metadata: options.metadata,
    });
    this.invalidateCaches(options.userId);
    return newId;
  }

  async deleteMemory(memoryId: string, userId: string, ownerId?: string | null): Promise<void> {
    await this.revisions.retract({
      targetId: memoryId,
      userId,
      ownerId,
    });
    this.invalidateCaches(userId);
  }

  async deleteAllMemories(userId: string): Promise<void> {
    await this.vector.deleteAllForUser(userId);
    await this.artifactStore.deleteAllForUser(userId);
    this.invalidateCaches(userId);
  }

  async listCategories(userId: string): Promise<Record<string, number>> {
    const cached = this.categoriesCache.get(userId);
    if (cached) return cached;

    try {
      const listRes = await this.vector.getAll({
        userId,
        activeOnly: true,
        limit: 1000,
      });

      const counts = countCategories(listRes.results);
      this.categoriesCache.set(userId, counts);
      return counts;
    } catch {
      return countCategories([]);
    }
  }

  async saveArtifact(options: {
    userId: string;
    memoryId: string;
    content: string | Buffer;
    filename?: string;
    contentType?: string;
  }): Promise<ArtifactMetadata> {
    const { userId, memoryId, content, filename = 'note.md', contentType = 'text/markdown' } = options;

    const point = await this.vector.getById(memoryId);
    if (!point) {
      throw new Error(`Memory ${memoryId} not found`);
    }

    const meta = await this.artifactStore.save(userId, content, filename, contentType);
    const existing = (point.metadata?.artifacts || []) as ArtifactMetadata[];
    const updated = [...existing, meta];

    const lineageId = point.metadata?.lineage_id || point.id;
    await this.revisions.setArtifacts(lineageId, updated, userId);

    return meta;
  }

  async getArtifact(
    userId: string,
    memoryId: string,
    artifactId: string,
    offset = 0,
    limit = 5000
  ): Promise<any> {
    const point = await this.vector.getById(memoryId);
    if (!point) {
      throw new Error(`Memory ${memoryId} not found`);
    }

    const artifacts = point.metadata?.artifacts || [];
    return await this.artifactStore.load(userId, artifactId, artifacts, offset, limit);
  }

  async getArtifactRaw(
    userId: string,
    memoryId: string,
    artifactId: string
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    const point = await this.vector.getById(memoryId);
    if (!point) {
      throw new Error(`Memory ${memoryId} not found`);
    }

    const artifacts = point.metadata?.artifacts || [];
    return await this.artifactStore.loadRaw(userId, artifactId, artifacts);
  }

  async deleteArtifact(userId: string, memoryId: string, artifactId: string): Promise<void> {
    const point = await this.vector.getById(memoryId);
    if (!point) {
      throw new Error(`Memory ${memoryId} not found`);
    }

    const lineageId = point.metadata?.lineage_id || point.id;
    await this.artifactStore.deleteById(userId, artifactId);
    await this.revisions.removeArtifactFromLineage(lineageId, artifactId, userId);
  }

  async verifyMemoryAccess(memoryId: string, userId: string, agentId?: string | null): Promise<boolean> {
    const point = await this.vector.getById(memoryId);
    if (!point) return false;

    const meta = point.metadata;
    if (meta.user_id !== userId && meta.owner_id !== userId) {
      return false;
    }

    if (agentId && meta.agent_id) {
      if (meta.agent_id !== agentId && !meta.agent_id.startsWith(agentId + ':')) {
        return false;
      }
    }

    return true;
  }
}

