/**
 * Immutable memory revision transitions backed by Qdrant.
 */

import crypto from 'node:crypto';
import type { VectorStore } from './storage/vector.js';
import type {
  ArtifactMetadata,
  MemoryItem,
  MemoryMetadata,
  RevisionState,
} from './types.js';

export function canonicalFingerprint(value: any): string {
  const encoded = JSON.stringify(value, Object.keys(value || {}).sort());
  return crypto.createHash('sha256').update(encoded).digest('hex');
}

export class RevisionConflictError extends Error {
  code: string;
  lineage_id?: string | null;
  current_revision_id?: string | null;
  current_revision?: number | null;

  constructor(
    message: string,
    options: {
      code?: string;
      lineage_id?: string | null;
      current_revision_id?: string | null;
      current_revision?: number | null;
    } = {}
  ) {
    super(message);
    this.name = 'RevisionConflictError';
    this.code = options.code || 'revision_conflict';
    this.lineage_id = options.lineage_id ?? null;
    this.current_revision_id = options.current_revision_id ?? null;
    this.current_revision = options.current_revision ?? null;
  }

  toDict(): Record<string, any> {
    return {
      error: true,
      code: this.code,
      message: this.message,
      lineage_id: this.lineage_id,
      current_revision_id: this.current_revision_id,
      current_revision: this.current_revision,
    };
  }
}

export class EvidenceConflictError extends RevisionConflictError {}
export class EvidenceCorruptError extends RevisionConflictError {}
export class EvidenceClaimActiveError extends RevisionConflictError {}
export class EvidenceLeaseLostError extends RevisionConflictError {}

export class RevisionService {
  private vector: VectorStore;

  constructor(vector: VectorStore) {
    this.vector = vector;
  }

  static initialMetadata(
    memoryId: string,
    options: {
      provenanceQuality?: 'exact' | 'legacy_batch';
      validationState?: 'unverified' | 'confirmed' | 'disputed';
    } = {}
  ): Partial<MemoryMetadata> {
    const now = new Date().toISOString();
    return {
      lineage_id: memoryId,
      revision: 1,
      revision_state: 'active',
      supersedes: null,
      revision_successor_id: null,
      revision_operation_id: null,
      provenance_quality: options.provenanceQuality || 'exact',
      validation_state: options.validationState || 'unverified',
      validation_count: 0,
      last_validated_at: null,
      revision_created_at_utc: now,
    };
  }

  async current(memoryId: string, userId: string, ownerId?: string | null): Promise<MemoryItem | null> {
    const point = await this.vector.getById(memoryId);
    if (!point) return null;

    const lineageId = point.metadata?.lineage_id || point.id;
    const history = await this.history(lineageId, userId, ownerId);
    const active = history.find((h) => h.metadata?.revision_state === 'active');
    return active || point;
  }

  async history(lineageId: string, userId: string, ownerId?: string | null): Promise<MemoryItem[]> {
    const res = await this.vector.getAll({
      userId,
      ownerId,
      lineageId,
      activeOnly: false,
      limit: 100,
    });

    return res.results.sort((a, b) => {
      const revA = Number(a.metadata?.revision) || 1;
      const revB = Number(b.metadata?.revision) || 1;
      return revA - revB;
    });
  }

  async revise(options: {
    targetId: string;
    newText: string;
    userId: string;
    ownerId?: string | null;
    agentId?: string | null;
    metadata?: Partial<MemoryMetadata>;
    expectedRevision?: number;
  }): Promise<string> {
    const { targetId, newText, userId, ownerId, agentId, metadata = {}, expectedRevision } = options;

    const currentPoint = await this.vector.getById(targetId);
    if (!currentPoint) {
      throw new RevisionConflictError(`Target memory ${targetId} not found`, {
        code: 'target_not_found',
        lineage_id: targetId,
      });
    }

    const currentMeta = currentPoint.metadata;
    const currentRev = Number(currentMeta?.revision) || 1;
    const lineageId = currentMeta?.lineage_id || currentPoint.id;

    if (expectedRevision !== undefined && currentRev !== expectedRevision) {
      throw new RevisionConflictError(
        `Revision mismatch on ${targetId}: expected ${expectedRevision}, got ${currentRev}`,
        {
          lineage_id: lineageId,
          current_revision_id: currentPoint.id,
          current_revision: currentRev,
        }
      );
    }

    if (currentMeta?.revision_state !== 'active') {
      throw new RevisionConflictError(
        `Cannot revise memory in state ${currentMeta?.revision_state}`,
        {
          lineage_id: lineageId,
          current_revision_id: currentPoint.id,
          current_revision: currentRev,
        }
      );
    }

    const nextRev = currentRev + 1;
    const nextMemoryId = crypto.randomUUID();
    const now = new Date().toISOString();

    const denseVector = await this.vector.embedding.embed(newText);
    const sparseVector = this.vector.sparse.embed(newText);

    const nextMeta: MemoryMetadata = {
      ...currentMeta,
      ...metadata,
      lineage_id: lineageId,
      revision: nextRev,
      revision_state: 'active',
      supersedes: currentPoint.id,
      revision_successor_id: null,
      revision_created_at_utc: now,
      artifacts: metadata.artifacts || currentMeta.artifacts || [],
    };

    // 1. Insert new revision
    await this.vector.insert({
      memoryId: nextMemoryId,
      text: newText,
      vector: denseVector,
      sparseVector,
      userId,
      ownerId: ownerId || userId,
      agentId: agentId || currentMeta.agent_id || null,
      metadata: nextMeta,
      role: nextMeta.role,
    });

    // 2. Mark previous revision as superseded
    await this.vector.setPayload(currentPoint.id, {
      revision_state: 'superseded',
      revision_successor_id: nextMemoryId,
      superseded_at_utc: now,
    });

    return nextMemoryId;
  }

  async confirm(options: {
    targetId: string;
    userId: string;
    ownerId?: string | null;
  }): Promise<void> {
    const { targetId } = options;
    const currentPoint = await this.vector.getById(targetId);
    if (!currentPoint) {
      throw new RevisionConflictError(`Target memory ${targetId} not found`, {
        lineage_id: targetId,
      });
    }

    const currentMeta = currentPoint.metadata;
    const validationCount = (Number(currentMeta?.validation_count) || 0) + 1;
    const now = new Date().toISOString();

    await this.vector.setPayload(currentPoint.id, {
      validation_count: validationCount,
      validation_state: 'confirmed',
      last_validated_at: now,
    });
  }

  async retract(options: {
    targetId: string;
    userId: string;
    ownerId?: string | null;
    reason?: string;
  }): Promise<void> {
    const { targetId, reason } = options;
    const currentPoint = await this.vector.getById(targetId);
    if (!currentPoint) {
      throw new RevisionConflictError(`Target memory ${targetId} not found`, {
        lineage_id: targetId,
      });
    }

    const now = new Date().toISOString();
    await this.vector.setPayload(currentPoint.id, {
      revision_state: 'retracted',
      retracted_at_utc: now,
      retraction_reason: reason || null,
    });
  }

  async setArtifacts(
    lineageId: string,
    artifacts: ArtifactMetadata[],
    userId: string,
    ownerId?: string | null
  ): Promise<void> {
    const history = await this.history(lineageId, userId, ownerId);
    for (const point of history) {
      await this.vector.setPayload(point.id, { artifacts });
    }
  }

  async removeArtifactFromLineage(
    lineageId: string,
    artifactId: string,
    userId: string,
    ownerId?: string | null
  ): Promise<void> {
    const history = await this.history(lineageId, userId, ownerId);
    for (const point of history) {
      const existing = (point.metadata?.artifacts || []) as ArtifactMetadata[];
      const filtered = existing.filter((a) => a.id !== artifactId);
      await this.vector.setPayload(point.id, { artifacts: filtered });
    }
  }
}

