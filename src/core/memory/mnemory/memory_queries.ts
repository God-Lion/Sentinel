import type { Config } from './config.js';
import type { VectorStore } from './storage/vector.js';
import type { ArtifactStore } from './storage/artifact.js';
import type { RevisionService } from './revisions.js';
import { recordMnemoryStorageError } from './storage/error_counters.js';
import { LLMClient, parseJsonResponse } from './llm.js';
import {
  buildAnswerPrompt,
  buildQueryGenerationPrompt,
  buildRerankPrompt,
} from './prompts.js';
import { CORE_MEMORIES_PREAMBLE, wrapMemoryItem } from './sanitize.js';
import type { TTLCache } from './cache.js';
import type { ArtifactMetadata, MemoryItem, SearchOptions } from './types.js';

export interface MemoryQueryDeps {
  readonly config: Config;
  readonly vector: VectorStore;
  readonly artifactStore: ArtifactStore;
  readonly revisions: RevisionService;
  readonly findLlm: LLMClient;
  readonly coreCache: TTLCache<string, { text: string; count: number; memory_ids: string[] }>;
  searchMemoriesDualScope(options: SearchOptions): Promise<{
    results: MemoryItem[];
    used_hybrid: boolean;
    search_mode: string;
  }>;
}

export async function findMemoriesQuery(
  deps: MemoryQueryDeps,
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
    numQueries: deps.config.memory.find_memories_queries,
    context,
  });

  let generatedQueries: string[] = [question];
  let dateRange: { start?: string | null; end?: string | null } | null = null;

  try {
    const qRes = await deps.findLlm.generate(messages as any, {
      json_schema: jsonSchema,
      operation: 'query_gen',
    });
    const parsed = parseJsonResponse(qRes);
    if (Array.isArray(parsed.queries) && parsed.queries.length > 0) {
      generatedQueries = parsed.queries;
    }
    dateRange = parsed.date_range || null;
  } catch (err) {
    recordMnemoryStorageError('memory', 'op', err);
  }

  // 2. Search vector store across all queries
  const candidateMap = new Map<string, MemoryItem>();

  for (const q of generatedQueries) {
    const searchRes = await deps.searchMemoriesDualScope({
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
    const rerankRes = await deps.findLlm.generate(rerankMessages as any, {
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
  } catch (err) {
    recordMnemoryStorageError('memory', 'op', err);
  }

  const reranked = Array.from(candidateMap.values())
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, limit);

  return { results: reranked, queries: generatedQueries };
}

export async function askMemoriesQuery(
  deps: MemoryQueryDeps,
  question: string,
  options: {
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
    limit?: number;
    context?: string;
  }
): Promise<{ answer: string; memories: MemoryItem[]; queries: string[] }> {
  const { results: memories, queries } = await findMemoriesQuery(deps, question, options);
  const messages = buildAnswerPrompt(question, memories);
  const answer = await deps.findLlm.generate(messages as any, { operation: 'answer' });
  return { answer, memories, queries };
}

export async function getCoreMemoriesQuery(
  deps: MemoryQueryDeps,
  options: {
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
  }
): Promise<{ text: string; memory_ids: Set<string> }> {
  const { userId, ownerId, agentId } = options;
  const cacheKey = `${userId}:${agentId || 'none'}`;
  const cached = deps.coreCache.get(cacheKey);
  if (cached) {
    return { text: cached.text, memory_ids: new Set(cached.memory_ids) };
  }

  const listRes = await deps.vector.getAll({
    userId,
    ownerId,
    agentId,
    activeOnly: true,
    limit: 100,
  });

  const includedIds = new Set<string>();
  const sections: Record<string, string[]> = {
    agent_identity: [],
    agent_knowledge: [],
    user_facts: [],
    user_preferences: [],
    other: [],
  };

  for (const mem of listRes.results) {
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
    } else if (mem.metadata.memory_type === 'preference') {
      sections.user_preferences.push(formatted);
    } else if (mem.metadata.memory_type === 'fact') {
      sections.user_facts.push(formatted);
    } else {
      sections.other.push(formatted);
    }
  }

  const outputLines: string[] = [CORE_MEMORIES_PREAMBLE, ''];
  if (sections.agent_identity.length > 0) outputLines.push('### Agent Identity', ...sections.agent_identity, '');
  if (sections.agent_knowledge.length > 0) outputLines.push('### Agent Knowledge', ...sections.agent_knowledge, '');
  if (sections.user_facts.length > 0) outputLines.push('### User Facts', ...sections.user_facts, '');
  if (sections.user_preferences.length > 0) outputLines.push('### User Preferences', ...sections.user_preferences, '');
  if (sections.other.length > 0) outputLines.push('### Other Memories', ...sections.other, '');

  const text = outputLines.join('\n').trim();
  deps.coreCache.set(cacheKey, {
    text,
    count: includedIds.size,
    memory_ids: Array.from(includedIds),
  });

  return { text, memory_ids: includedIds };
}

export async function getRecentMemoriesQuery(
  deps: MemoryQueryDeps,
  options: {
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
    days?: number;
    limit?: number;
  }
): Promise<string> {
  const { userId, ownerId, agentId, days = 7, limit = 25 } = options;
  const startDate = new Date(Date.now() - days * 86400 * 1000).toISOString();

  const listRes = await deps.vector.getAll({
    userId,
    ownerId,
    agentId,
    activeOnly: true,
    limit,
  });

  const recent = listRes.results.filter((m) => (m.metadata.created_at_utc || '') >= startDate);
  if (recent.length === 0) {
    return 'No recent activity recorded.';
  }

  return recent.map((m) => `- [${m.metadata.created_at_utc?.slice(0, 10)}] ${wrapMemoryItem(m.text)}`).join('\n');
}

export async function saveMemoryArtifact(
  deps: MemoryQueryDeps,
  options: { userId: string; memoryId: string; content: string | Buffer; filename?: string; contentType?: string }
): Promise<ArtifactMetadata> {
  const { userId, memoryId, content, filename = 'note.md', contentType = 'text/markdown' } = options;
  const point = await deps.vector.getById(memoryId);
  if (!point) throw new Error(`Memory ${memoryId} not found`);
  const meta = await deps.artifactStore.save(userId, content, filename, contentType);
  const existing = (point.metadata?.artifacts || []) as ArtifactMetadata[];
  const lineageId = point.metadata?.lineage_id || point.id;
  await deps.revisions.setArtifacts(lineageId, [...existing, meta], userId);
  return meta;
}

export async function getMemoryArtifact(
  deps: MemoryQueryDeps,
  userId: string,
  memoryId: string,
  artifactId: string,
  offset = 0,
  limit = 5000
): Promise<any> {
  const point = await deps.vector.getById(memoryId);
  if (!point) throw new Error(`Memory ${memoryId} not found`);
  return deps.artifactStore.load(userId, artifactId, point.metadata?.artifacts || [], offset, limit);
}

export async function getMemoryArtifactRaw(
  deps: MemoryQueryDeps,
  userId: string,
  memoryId: string,
  artifactId: string
): Promise<{ data: Buffer; contentType: string; filename: string }> {
  const point = await deps.vector.getById(memoryId);
  if (!point) throw new Error(`Memory ${memoryId} not found`);
  return deps.artifactStore.loadRaw(userId, artifactId, point.metadata?.artifacts || []);
}

export async function deleteMemoryArtifact(
  deps: MemoryQueryDeps,
  userId: string,
  memoryId: string,
  artifactId: string
): Promise<void> {
  const point = await deps.vector.getById(memoryId);
  if (!point) throw new Error(`Memory ${memoryId} not found`);
  const lineageId = point.metadata?.lineage_id || point.id;
  await deps.artifactStore.deleteById(userId, artifactId);
  await deps.revisions.removeArtifactFromLineage(lineageId, artifactId, userId);
}

export async function verifyMemoryAccessQuery(
  deps: MemoryQueryDeps,
  memoryId: string,
  userId: string,
  agentId?: string | null
): Promise<boolean> {
  const point = await deps.vector.getById(memoryId);
  if (!point) return false;
  const meta = point.metadata;
  if (meta.user_id !== userId && meta.owner_id !== userId) return false;
  if (agentId && meta.agent_id && meta.agent_id !== agentId && !meta.agent_id.startsWith(agentId + ':')) {
    return false;
  }
  return true;
}
