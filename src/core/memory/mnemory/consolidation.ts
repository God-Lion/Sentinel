/**
 * Memory consolidation service for synthesizing durable memories from raw session memories.
 */

import type { LLMClient } from './llm.js';
import type { MemoryService } from './memory.js';
import type { Config } from './config.js';
import { buildConsolidationPrompt } from './prompts.js';
import type { ImportanceLevel, MemoryItem, MemoryType, Role } from './types.js';
import { recordMnemoryStorageError } from './storage/error_counters.js';

export interface ConsolidationResult {
  session_id: string;
  memories_produced: number;
  memories_superseded: number;
  consolidated_memory_ids: string[];
  status: 'idle' | 'consolidated' | 'failed';
  error?: string;
}

export class ConsolidationService {
  private service: MemoryService;
  private llm: LLMClient;
  private config: Config;

  constructor(service: MemoryService, llm: LLMClient, config: Config) {
    this.service = service;
    this.llm = llm;
    this.config = config;
  }

  /**
   * Consolidate a session's raw memories into durable consolidated memories.
   */
  async consolidateSession(
    sessionId: string,
    summary = '',
    providedRawMemories?: MemoryItem[]
  ): Promise<ConsolidationResult> {
    const result: ConsolidationResult = {
      session_id: sessionId,
      memories_produced: 0,
      memories_superseded: 0,
      consolidated_memory_ids: [],
      status: 'idle',
    };

    try {
      let rawMemories = providedRawMemories;

      if (!rawMemories) {
        // Query raw memories linked to this session
        const searchRes = await this.service.vector.getAll({
          limit: 100,
        });

        rawMemories = searchRes.results.filter(
          (m) =>
            m.metadata?.source_session_id === sessionId &&
            m.metadata?.memory_layer === 'raw' &&
            m.metadata?.revision_state === 'active'
        );
      }

      if (!rawMemories || rawMemories.length === 0) {
        result.status = 'consolidated';
        return result;
      }

      // Group raw memories by role
      const userMemories = rawMemories.filter((m) => m.metadata?.role !== 'assistant');
      const assistantMemories = rawMemories.filter((m) => m.metadata?.role === 'assistant');

      const producedIds: string[] = [];
      const supersededIds = new Set<string>();

      // 1. Consolidate user memories
      if (userMemories.length > 0) {
        const [messages, schema] = buildConsolidationPrompt({
          summary,
          rawMemories: userMemories,
          role: 'user',
        });

        const resp = await this.llm.createStructuredCompletion(messages, schema);
        if (resp && Array.isArray(resp.memories)) {
          for (const item of resp.memories) {
            const sourceIndices = Array.isArray(item.source_indices) ? item.source_indices : [];
            const sourceMemories = sourceIndices
              .map((i: number) => userMemories[i - 1])
              .filter(Boolean);
            const derivedFrom = sourceMemories.map((m: MemoryItem) => m.id);

            const userId = sourceMemories[0]?.metadata?.user_id || 'default';
            const agentId = sourceMemories[0]?.metadata?.agent_id || null;

            const saved = await this.service.addMemory({
              content: item.text,
              userId,
              agentId,
              role: 'user',
              memoryType: (item.memory_type as MemoryType) || 'fact',
              categories: item.categories || ['general'],
              importance: (item.importance as ImportanceLevel) || 'normal',
              pinned: false,
              infer: false,
              labels: {
                memory_layer: 'consolidated',
                derived_from: derivedFrom,
                source_session_id: sessionId,
              },
            });

            if (saved && saved.length > 0) {
              const newId = saved[0].id;
              producedIds.push(newId);

              // Mark non-artifact raw memories as superseded
              for (const src of sourceMemories) {
                const hasArtifacts =
                  Array.isArray(src.metadata?.artifacts) && src.metadata.artifacts.length > 0;
                if (!hasArtifacts && !supersededIds.has(src.id)) {
                  try {
                    await this.service.vector.updateMetadata(src.id, {
                      superseded_by: newId,
                      revision_state: 'superseded',
                    });
                    supersededIds.add(src.id);
                  } catch (err) { recordMnemoryStorageError('consolidation', 'synthesize', err); }
                }
              }
            }
          }
        }
      }

      // 2. Consolidate assistant memories
      if (assistantMemories.length > 0) {
        const [messages, schema] = buildConsolidationPrompt({
          summary,
          rawMemories: assistantMemories,
          role: 'assistant',
        });

        const resp = await this.llm.createStructuredCompletion(messages, schema);
        if (resp && Array.isArray(resp.memories)) {
          for (const item of resp.memories) {
            const sourceIndices = Array.isArray(item.source_indices) ? item.source_indices : [];
            const sourceMemories = sourceIndices
              .map((i: number) => assistantMemories[i - 1])
              .filter(Boolean);
            const derivedFrom = sourceMemories.map((m: MemoryItem) => m.id);

            const userId = sourceMemories[0]?.metadata?.user_id || 'default';
            const agentId = sourceMemories[0]?.metadata?.agent_id || null;

            const saved = await this.service.addMemory({
              content: item.text,
              userId,
              agentId,
              role: 'assistant',
              memoryType: (item.memory_type as MemoryType) || 'fact',
              categories: item.categories || ['general'],
              importance: (item.importance as ImportanceLevel) || 'normal',
              pinned: false,
              infer: false,
              labels: {
                memory_layer: 'consolidated',
                derived_from: derivedFrom,
                source_session_id: sessionId,
              },
            });

            if (saved && saved.length > 0) {
              const newId = saved[0].id;
              producedIds.push(newId);

              for (const src of sourceMemories) {
                const hasArtifacts =
                  Array.isArray(src.metadata?.artifacts) && src.metadata.artifacts.length > 0;
                if (!hasArtifacts && !supersededIds.has(src.id)) {
                  try {
                    await this.service.vector.updateMetadata(src.id, {
                      superseded_by: newId,
                      revision_state: 'superseded',
                    });
                    supersededIds.add(src.id);
                  } catch (err) { recordMnemoryStorageError('consolidation', 'synthesize', err); }
                }
              }
            }
          }
        }
      }

      result.status = 'consolidated';
      result.memories_produced = producedIds.length;
      result.memories_superseded = supersededIds.size;
      result.consolidated_memory_ids = producedIds;
    } catch (err: any) {
      result.status = 'failed';
      result.error = err.message;
    }

    return result;
  }
}

