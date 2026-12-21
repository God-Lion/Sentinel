/**
 * FSCK (File System Consistency Check) service for memory health, security, and integrity.
 */

import type { MemoryService } from './memory.js';
import type { Config } from './config.js';
import { detectInjectionPatterns } from './sanitize.js';
import { isValidCategory, PREDEFINED_CATEGORIES } from './categories.js';
import type { ImportanceLevel, MemoryItem, MemoryType } from './types.js';
import { recordMnemoryStorageError } from './storage/error_counters.js';

export interface FsckIssue {
  id: string;
  memory_id: string;
  type: 'security_injection' | 'invalid_category' | 'invalid_metadata' | 'orphan_artifact' | 'duplicate';
  severity: 'low' | 'medium' | 'high' | 'critical';
  details: string;
  suggested_fix?: string;
  fixed?: boolean;
}

export interface FsckReport {
  checked_memories: number;
  total_issues: number;
  fixed_issues: number;
  issues: FsckIssue[];
  started_at: string;
  completed_at: string;
}

export class FsckService {
  private service: MemoryService;
  private config: Config;

  constructor(service: MemoryService, config: Config) {
    this.service = service;
    this.config = config;
  }

  /**
   * Run consistency check across memories.
   */
  async runCheck(userId?: string, autoHeal = false): Promise<FsckReport> {
    const startedAt = new Date().toISOString();
    const issues: FsckIssue[] = [];
    let fixedCount = 0;

    const shouldAutoHeal = autoHeal || this.config.memory.fsck_auto_interval > 0;

    // Load active memories
    const listRes = await this.service.vector.getAll({
      userId,
      limit: this.config.memory.fsck_max_memories || 100,
    });

    const memories = listRes.results;

    for (const mem of memories) {
      const meta = mem.metadata || {};

      // 1. Security Check: Prompt injection detection
      const injectionPatterns = detectInjectionPatterns(mem.text);
      if (injectionPatterns.length > 0) {
        const issue: FsckIssue = {
          id: `sec-${mem.id}`,
          memory_id: mem.id,
          type: 'security_injection',
          severity: 'critical',
          details: `Memory text contains prompt injection pattern: ${injectionPatterns.join(', ')}`,
          suggested_fix: 'Retract memory',
        };

        if (shouldAutoHeal) {
          try {
            await this.service.revisions.retract({
              targetId: mem.id,
              userId: meta.user_id,
            });
            issue.fixed = true;
            fixedCount++;
          } catch (err) { recordMnemoryStorageError('fsck', 'auto_heal', err); }
        }

        issues.push(issue);
      }

      // 2. Category Validation
      if (Array.isArray(meta.categories)) {
        const invalidCats = meta.categories.filter((c: string) => !isValidCategory(c));
        if (invalidCats.length > 0) {
          const issue: FsckIssue = {
            id: `cat-${mem.id}`,
            memory_id: mem.id,
            type: 'invalid_category',
            severity: 'low',
            details: `Invalid category tags: ${invalidCats.join(', ')}`,
            suggested_fix: 'Filter to valid predefined categories',
          };

          if (shouldAutoHeal) {
            const validCats = meta.categories.filter((c: string) => isValidCategory(c));
            const newCats = validCats.length > 0 ? validCats : ['other'];
            try {
              await this.service.vector.updateMetadata(mem.id, {
                categories: newCats,
                checked_at: new Date().toISOString(),
              });
              issue.fixed = true;
              fixedCount++;
            } catch (err) { recordMnemoryStorageError('fsck', 'auto_heal', err); }
          }

          issues.push(issue);
        }
      }

      // 3. Artifact Reference Integrity Check
      if (Array.isArray(meta.artifacts) && meta.artifacts.length > 0) {
        const missingArtifacts: string[] = [];
        for (const art of meta.artifacts) {
          const exists = await this.service.artifactStore.exists(meta.user_id, art.id, art.filename || (art as any).name || "");
          if (!exists) {
            missingArtifacts.push(art.id);
          }
        }

        if (missingArtifacts.length > 0) {
          const issue: FsckIssue = {
            id: `art-${mem.id}`,
            memory_id: mem.id,
            type: 'orphan_artifact',
            severity: 'medium',
            details: `Orphaned artifact references (not found in storage): ${missingArtifacts.join(', ')}`,
            suggested_fix: 'Remove missing artifact references from memory metadata',
          };

          if (shouldAutoHeal) {
            const retainedArtifacts = meta.artifacts.filter(
              (art: any) => !missingArtifacts.includes(art.id)
            );
            try {
              await this.service.vector.updateMetadata(mem.id, {
                artifacts: retainedArtifacts,
                checked_at: new Date().toISOString(),
              });
              issue.fixed = true;
              fixedCount++;
            } catch (err) { recordMnemoryStorageError('fsck', 'auto_heal', err); }
          }

          issues.push(issue);
        }
      }

      // Update checked_at timestamp
      try {
        await this.service.vector.updateMetadata(mem.id, {
          checked_at: new Date().toISOString(),
        });
      } catch (err) { recordMnemoryStorageError('fsck', 'auto_heal', err); }
    }

    return {
      checked_memories: memories.length,
      total_issues: issues.length,
      fixed_issues: fixedCount,
      issues,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
    };
  }
}
