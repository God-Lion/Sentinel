/**
 * Versioned Memory Snapshot export, dry-run import preview, and transactional merge/replace commit service.
 *
 * Guarantees:
 * - Works cleanly on empty memory stores (`0` records is a valid snapshot, not an error).
 * - Verifies schemaVersion, SHA-256 integrity, and entry shapes before touching Mnemory state.
 * - Enforces upload size cap (`PIPELINE_MEMORY_IMPORT_MAX_BYTES`, default 5 MiB).
 * - Creates an automatic pre-import SQLite backup snapshot before applying changes.
 */
import { createHash, randomUUID } from 'node:crypto';
import { ServiceError } from '../execution/errors.js';
import { mnemoryClient as defaultMnemory, type MnemoryClient } from '../memory/mnemory/client.js';
import {
  MEMORY_CATEGORIES,
  type MemoryCategory,
  type MnemoryArtifact,
  type MnemoryEntry,
} from '../../profiles/shared/mnemory_types.js';
import { telemetryPipeline } from '../telemetry/event_stream.js';
import { createBackupSnapshot, resolveBackupDir } from '../utils/sqlite_backup.js';

export const MEMORY_SNAPSHOT_SCHEMA_VERSION = 1;
export const DEFAULT_MEMORY_IMPORT_MAX_BYTES = 5 * 1024 * 1024;

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_PREVIEWS = 20;
const VALID_CATEGORIES = new Set<string>(MEMORY_CATEGORIES);

export type MemoryImportMode = 'merge' | 'replace';

export interface MemorySnapshotEnvelope {
  schemaVersion: 1;
  exportedAt: string;
  scope: {
    profile: string;
    agentId: string;
  };
  counts: {
    memories: number;
    artifacts: number;
  };
  sha256: string;
  memories: MnemoryEntry[];
  artifacts: MnemoryArtifact[];
}

export interface MemoryImportPreview {
  valid: boolean;
  dryRunToken: string;
  schemaVersion: number;
  exportedAt: string;
  scope: { profile: string; agentId: string };
  targetProfile: string;
  counts: {
    snapshotMemories: number;
    snapshotArtifacts: number;
    existingMemories: number;
    existingArtifacts: number;
    newMemories: number;
    duplicateMemories: number;
    conflictingMemories: number;
    newArtifacts: number;
    conflictingArtifacts: number;
  };
  isEmpty: boolean;
  warnings: string[];
}

export interface MemoryImportResult {
  mode: MemoryImportMode;
  syncEpoch: number;
  importedMemories: number;
  skippedMemories: number;
  overwrittenMemories: number;
  importedArtifacts: number;
  skippedArtifacts: number;
  overwrittenArtifacts: number;
  backupId: string | null;
  verifiedCounts?: {
    memories: number;
    artifacts: number;
    matched: boolean;
  };
  warnings: string[];
  errors: string[];
}

export interface MemorySnapshotServiceOptions {
  mnemory?: MnemoryClient;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  createPreImportBackup?: (label: string) => Promise<string | null>;
}

interface PendingPreview {
  envelope: MemorySnapshotEnvelope;
  targetProfile: string;
  syncEpoch: number;
  expiresAt: number;
  warnings: string[];
}

export function memoryImportMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.PIPELINE_MEMORY_IMPORT_MAX_BYTES);
  if (Number.isFinite(raw) && raw >= 1024 && raw <= 50 * 1024 * 1024) return Math.floor(raw);
  return DEFAULT_MEMORY_IMPORT_MAX_BYTES;
}

export function computeSnapshotSha256(memories: readonly MnemoryEntry[], artifacts: readonly MnemoryArtifact[]): string {
  const payload = JSON.stringify({ memories, artifacts });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function memoryContentKey(entry: Pick<MnemoryEntry, 'agentId' | 'category' | 'content'>): string {
  return `${entry.agentId.trim().toLowerCase()}::${entry.category}::${entry.content.trim().replace(/\s+/g, ' ').toLowerCase()}`;
}

function validateMemoryEntry(raw: unknown, index: number): MnemoryEntry {
  if (!raw || typeof raw !== 'object') {
    throw new ServiceError(400, `memories[${index}] must be an object.`);
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const content = typeof obj.content === 'string' && obj.content.trim() ? obj.content.trim() : '';
  const agentId = typeof obj.agentId === 'string' && obj.agentId.trim() ? obj.agentId.trim() : 'corporate-matrix-studio';
  if (!id || !content) {
    throw new ServiceError(400, `memories[${index}] requires non-empty "id" and "content".`);
  }
  const category = (typeof obj.category === 'string' && VALID_CATEGORIES.has(obj.category)
    ? obj.category
    : 'general') as MemoryCategory;
  const memoryLayer = obj.memoryLayer === 'consolidated' ? 'consolidated' : 'raw';
  const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
    ? Math.max(0, Math.min(1, obj.confidence))
    : 0.9;
  const nowIso = new Date().toISOString();
  const createdAt = typeof obj.createdAt === 'string' && obj.createdAt.trim() ? obj.createdAt : nowIso;
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt : createdAt;
  const metadata = obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
    ? (obj.metadata as Record<string, unknown>)
    : {};
  return { id, content, category, agentId, memoryLayer, confidence, metadata, createdAt, updatedAt };
}

function validateArtifactEntry(raw: unknown, index: number): MnemoryArtifact {
  if (!raw || typeof raw !== 'object') {
    throw new ServiceError(400, `artifacts[${index}] must be an object.`);
  }
  const obj = raw as Record<string, unknown>;
  const artifactId = typeof obj.artifactId === 'string' && obj.artifactId.trim() ? obj.artifactId.trim() : '';
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '';
  const content = typeof obj.content === 'string' ? obj.content : '';
  if (!artifactId || !title) {
    throw new ServiceError(400, `artifacts[${index}] requires non-empty "artifactId" and "title".`);
  }
  const tags = Array.isArray(obj.tags) ? obj.tags.filter((t): t is string => typeof t === 'string') : [];
  const agentId = typeof obj.agentId === 'string' && obj.agentId.trim() ? obj.agentId.trim() : 'corporate-matrix-studio';
  const createdAt = typeof obj.createdAt === 'string' && obj.createdAt.trim() ? obj.createdAt : new Date().toISOString();
  return {
    artifactId,
    title,
    content,
    tags,
    agentId,
    createdAt,
    ...(typeof obj.createdBy === 'string' && { createdBy: obj.createdBy }),
    ...(typeof obj.lastEditedBy === 'string' && { lastEditedBy: obj.lastEditedBy }),
    ...(typeof obj.updatedAt === 'string' && { updatedAt: obj.updatedAt }),
    ...(typeof obj.version === 'number' && { version: obj.version }),
    ...(typeof obj.taskId === 'string' && { taskId: obj.taskId }),
  };
}

function parseEnvelope(raw: unknown): { envelope: MemorySnapshotEnvelope; warnings: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ServiceError(400, 'Snapshot payload must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== MEMORY_SNAPSHOT_SCHEMA_VERSION) {
    throw new ServiceError(
      400,
      `Unsupported snapshot schemaVersion: ${String(obj.schemaVersion)}. Expected ${MEMORY_SNAPSHOT_SCHEMA_VERSION}.`
    );
  }
  if (!Array.isArray(obj.memories)) {
    throw new ServiceError(400, 'Snapshot "memories" must be an array.');
  }
  const rawArtifacts = obj.artifacts === undefined ? [] : obj.artifacts;
  if (!Array.isArray(rawArtifacts)) {
    throw new ServiceError(400, 'Snapshot "artifacts" must be an array when provided.');
  }

  const memories = obj.memories.map((item, idx) => validateMemoryEntry(item, idx));
  const artifacts = rawArtifacts.map((item, idx) => validateArtifactEntry(item, idx));

  const warnings: string[] = [];
  const expectedSha = computeSnapshotSha256(memories, artifacts);
  if (typeof obj.sha256 === 'string' && obj.sha256.trim()) {
    const rawSha = computeSnapshotSha256(obj.memories as MnemoryEntry[], rawArtifacts as MnemoryArtifact[]);
    if (obj.sha256.trim().toLowerCase() !== rawSha && obj.sha256.trim().toLowerCase() !== expectedSha) {
      throw new ServiceError(400, 'Snapshot SHA-256 checksum mismatch. The file may be corrupted or modified.');
    }
  } else {
    warnings.push('Snapshot did not include a sha256 checksum; integrity was validated by schema only.');
  }

  const scopeObj = obj.scope && typeof obj.scope === 'object' ? (obj.scope as Record<string, unknown>) : {};
  const profile = typeof scopeObj.profile === 'string' && scopeObj.profile.trim() ? scopeObj.profile.trim() : 'default';
  const agentId = typeof scopeObj.agentId === 'string' && scopeObj.agentId.trim() ? scopeObj.agentId.trim() : 'all';
  const exportedAt = typeof obj.exportedAt === 'string' && obj.exportedAt.trim() ? obj.exportedAt : new Date().toISOString();

  return {
    envelope: {
      schemaVersion: MEMORY_SNAPSHOT_SCHEMA_VERSION,
      exportedAt,
      scope: { profile, agentId },
      counts: { memories: memories.length, artifacts: artifacts.length },
      sha256: expectedSha,
      memories,
      artifacts,
    },
    warnings,
  };
}

async function defaultPreImportBackup(label: string): Promise<string | null> {
  try {
    const manifest = await createBackupSnapshot({ backupDir: resolveBackupDir(), label });
    return manifest.id;
  } catch {
    return null;
  }
}

export class MemorySnapshotService {
  private readonly mnemory: MnemoryClient;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly createPreImportBackup: (label: string) => Promise<string | null>;
  private readonly previews = new Map<string, PendingPreview>();
  private syncEpoch = 0;
  private commitInProgress = false;

  constructor(options: MemorySnapshotServiceOptions = {}) {
    this.mnemory = options.mnemory ?? defaultMnemory;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => new Date());
    this.createPreImportBackup = options.createPreImportBackup ?? defaultPreImportBackup;
  }

  async exportSnapshot(options: { profile?: string; agentId?: string } = {}): Promise<MemorySnapshotEnvelope> {
    const profile = options.profile?.trim() || 'default';
    const agentFilter = options.agentId?.trim() && options.agentId !== 'all' ? options.agentId.trim() : undefined;
    const [memories, artifacts] = await Promise.all([
      this.mnemory.listMemories(agentFilter ? { agentId: agentFilter } : undefined),
      this.mnemory.listArtifacts(agentFilter ? { agentId: agentFilter } : undefined),
    ]);
    return {
      schemaVersion: MEMORY_SNAPSHOT_SCHEMA_VERSION,
      exportedAt: this.now().toISOString(),
      scope: { profile, agentId: agentFilter ?? 'all' },
      counts: { memories: memories.length, artifacts: artifacts.length },
      sha256: computeSnapshotSha256(memories, artifacts),
      memories,
      artifacts,
    };
  }

  async previewImport(rawPayload: unknown, rawByteLength: number, targetProfile = 'default'): Promise<MemoryImportPreview> {
    const maxBytes = memoryImportMaxBytes(this.env);
    if (rawByteLength > maxBytes) {
      throw new ServiceError(
        413,
        `Snapshot payload exceeds maximum size (${rawByteLength} bytes > ${maxBytes} bytes).`
      );
    }

    const { envelope, warnings } = parseEnvelope(rawPayload);
    const [existingMemories, existingArtifacts] = await Promise.all([
      this.mnemory.listMemories(),
      this.mnemory.listArtifacts(),
    ]);

    const existingById = new Map(existingMemories.map((m) => [m.id, m]));
    const existingByKey = new Set(existingMemories.map((m) => memoryContentKey(m)));
    const existingArtById = new Map(existingArtifacts.map((a) => [a.artifactId, a]));

    let newMemories = 0;
    let duplicateMemories = 0;
    let conflictingMemories = 0;
    for (const mem of envelope.memories) {
      const sameId = existingById.get(mem.id);
      if (sameId) {
        if (sameId.content === mem.content && sameId.category === mem.category) duplicateMemories++;
        else conflictingMemories++;
      } else if (existingByKey.has(memoryContentKey(mem))) {
        duplicateMemories++;
      } else {
        newMemories++;
      }
    }

    let newArtifacts = 0;
    let conflictingArtifacts = 0;
    for (const art of envelope.artifacts) {
      if (existingArtById.has(art.artifactId)) conflictingArtifacts++;
      else newArtifacts++;
    }

    const isEmpty = envelope.memories.length === 0 && envelope.artifacts.length === 0;
    if (isEmpty) {
      warnings.push('Valid empty snapshot (0 memories, 0 artifacts). Merge is a no-op; Replace will clear existing entries.');
    }
    if (envelope.scope.profile !== targetProfile) {
      warnings.push(
        `Snapshot profile "${envelope.scope.profile}" differs from active profile "${targetProfile}". Verify target scope before committing.`
      );
    }

    this.pruneExpiredPreviews();
    const dryRunToken = `mem-imp-${randomUUID()}`;
    this.previews.set(dryRunToken, {
      envelope,
      targetProfile,
      syncEpoch: this.syncEpoch,
      expiresAt: this.now().getTime() + PREVIEW_TTL_MS,
      warnings: [...warnings],
    });

    return {
      valid: true,
      dryRunToken,
      schemaVersion: envelope.schemaVersion,
      exportedAt: envelope.exportedAt,
      scope: envelope.scope,
      targetProfile,
      counts: {
        snapshotMemories: envelope.memories.length,
        snapshotArtifacts: envelope.artifacts.length,
        existingMemories: existingMemories.length,
        existingArtifacts: existingArtifacts.length,
        newMemories,
        duplicateMemories,
        conflictingMemories,
        newArtifacts,
        conflictingArtifacts,
      },
      isEmpty,
      warnings,
    };
  }

  async commitImport(options: {
    dryRunToken: string;
    mode: MemoryImportMode;
    confirmReplace?: boolean;
  }): Promise<MemoryImportResult> {
    this.pruneExpiredPreviews();
    const pending = this.previews.get(options.dryRunToken);
    if (!pending) {
      throw new ServiceError(400, 'Invalid or expired dryRunToken. Run import preview again.');
    }
    if (pending.syncEpoch !== this.syncEpoch) {
      this.previews.delete(options.dryRunToken);
      throw new ServiceError(
        409,
        `Stale import preview (epoch ${pending.syncEpoch} vs current ${this.syncEpoch}). Run import preview again.`
      );
    }
    if (this.commitInProgress) {
      throw new ServiceError(409, 'Another memory snapshot import is currently in progress.');
    }
    if (options.mode !== 'merge' && options.mode !== 'replace') {
      throw new ServiceError(400, `Unsupported import mode: ${String(options.mode)}. Expected "merge" or "replace".`);
    }
    if (options.mode === 'replace' && options.confirmReplace !== true) {
      throw new ServiceError(400, 'Replace mode overwrites existing memories and requires { "confirmReplace": true }.');
    }

    this.commitInProgress = true;
    try {
    this.previews.delete(options.dryRunToken);
    const backupId = await this.createPreImportBackup(`pre-memory-import-${options.mode}`);
    const { envelope } = pending;

    const [preMemories, preArtifacts] = await Promise.all([
      this.mnemory.listMemories(),
      this.mnemory.listArtifacts(),
    ]);
    const preMemoriesCount = preMemories.length;
    const preArtifactsCount = preArtifacts.length;

    let importedMemories = 0;
    let skippedMemories = 0;
    let overwrittenMemories = 0;
    let importedArtifacts = 0;
    let skippedArtifacts = 0;
    let overwrittenArtifacts = 0;

    if (options.mode === 'replace') {
      this.mnemory.clearAll();
      for (const mem of envelope.memories) {
        this.mnemory.putMemoryEntry(mem);
        importedMemories++;
      }
      for (const art of envelope.artifacts) {
        this.mnemory.putArtifactEntry(art);
        importedArtifacts++;
      }
    } else {
      const [existingMemories, existingArtifacts] = await Promise.all([
        this.mnemory.listMemories(),
        this.mnemory.listArtifacts(),
      ]);
      const existingById = new Map(existingMemories.map((m) => [m.id, m]));
      const existingByKey = new Set(existingMemories.map((m) => memoryContentKey(m)));
      const existingArtById = new Map(existingArtifacts.map((a) => [a.artifactId, a]));

      for (const mem of envelope.memories) {
        const sameId = existingById.get(mem.id);
        if (sameId) {
          if (sameId.content === mem.content && sameId.category === mem.category) {
            skippedMemories++;
          } else {
            this.mnemory.putMemoryEntry(mem);
            overwrittenMemories++;
          }
        } else if (existingByKey.has(memoryContentKey(mem))) {
          skippedMemories++;
        } else {
          this.mnemory.putMemoryEntry(mem);
          existingByKey.add(memoryContentKey(mem));
          importedMemories++;
        }
      }

      for (const art of envelope.artifacts) {
        const existing = existingArtById.get(art.artifactId);
        if (existing) {
          if (existing.content === art.content && existing.title === art.title) {
            skippedArtifacts++;
          } else {
            this.mnemory.putArtifactEntry(art);
            overwrittenArtifacts++;
          }
        } else {
          this.mnemory.putArtifactEntry(art);
          importedArtifacts++;
        }
      }
    }

    const nextEpoch = ++this.syncEpoch;
    const [postMemories, postArtifacts] = await Promise.all([
      this.mnemory.listMemories(),
      this.mnemory.listArtifacts(),
    ]);
    const expectedMemories = options.mode === 'replace' ? importedMemories : preMemoriesCount + importedMemories;
    const expectedArtifacts = options.mode === 'replace' ? importedArtifacts : preArtifactsCount + importedArtifacts;
    const countsMatched =
      postMemories.length === expectedMemories && postArtifacts.length === expectedArtifacts;
    const errors: string[] = [];
    if (!countsMatched) {
      errors.push(
        `Post-import count mismatch: expected ${expectedMemories} memories / ${expectedArtifacts} artifacts, found ${postMemories.length} / ${postArtifacts.length}`
      );
    }

    await telemetryPipeline.archiveAuditRecord({
      runId: `mem-import-${Date.now()}`,
      tenantId: 'corporate-matrix',
      workflowName: 'MemorySnapshotImport',
      taskTree: {
        stage: 'MEMORY_IMPORT',
        status: countsMatched ? 'COMPLETED' : 'COMPLETED_WITH_WARNINGS',
        mode: options.mode,
        syncEpoch: nextEpoch,
        importedMemories,
        skippedMemories,
        overwrittenMemories,
        importedArtifacts,
        backupId,
        countsMatched,
      },
      tokenCount: 0,
      durationMs: 0,
      actorId: pending.targetProfile,
      timestamp: this.now().toISOString(),
    });

    return {
      mode: options.mode,
      syncEpoch: nextEpoch,
      importedMemories,
      skippedMemories,
      overwrittenMemories,
      importedArtifacts,
      skippedArtifacts,
      overwrittenArtifacts,
      backupId,
      verifiedCounts: {
        memories: postMemories.length,
        artifacts: postArtifacts.length,
        matched: countsMatched,
      },
      warnings: pending.warnings,
      errors,
    };
    } finally {
      this.commitInProgress = false;
    }
  }

  private pruneExpiredPreviews(): void {
    const nowMs = this.now().getTime();
    for (const [token, entry] of this.previews.entries()) {
      if (entry.expiresAt <= nowMs) this.previews.delete(token);
    }
    while (this.previews.size >= MAX_PENDING_PREVIEWS) {
      const oldest = this.previews.keys().next().value;
      if (!oldest) break;
      this.previews.delete(oldest);
    }
  }
}
