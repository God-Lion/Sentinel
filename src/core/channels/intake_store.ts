/**
 * Persistent pending intake draft store keyed by conversation/thread.
 *
 * Holds underspecified or ambiguous task requests across turns in SQLite (`chat_intake_drafts` via `ChatStore`)
 * when available, falling back cleanly to an in-memory map when persistence is disabled.
 */
import { getChatStore, type ChatStore } from '../chat/store.js';
import { ownsThread } from './adapters/web.js';
import type { CerebralHemisphere } from './intent_classifier.js';
import type { ChannelId, InboundMessage } from './types.js';

export type IntakeMissingField = 'target_files' | 'acceptance_criteria' | 'target_profile' | 'constraints';

export interface IntakeArtifactRef {
  artifactId: string;
  title: string;
  version?: number;
  agentId?: string;
  summary?: string;
}

export interface IntakeMemoryRef {
  id: string;
  summary: string;
  source: 'memory' | 'lesson';
}

export interface IntakeEnrichment {
  relatedTasks: Array<{ id: string; title: string; status: string }>;
  activeRun?: { taskId?: string; title: string };
  graphHits: Array<{ label: string; file?: string; kind?: string }>;
  workspaceFiles: string[];
}

export interface IntakeDraft {
  key: string;
  channel: ChannelId;
  threadId: string;
  userId: string;
  userName?: string;
  requestedBy: string;
  source: 'initiative' | 'convert_to_task';
  rawRequests: string[];
  title: string;
  description: string;
  acceptanceCriteria: string[];
  constraints: string[];
  targetDirectory: string;
  targetFiles: string[];
  targetProfile?: string;
  candidateProfiles?: string[];
  profileQuestion?: string;
  assignee?: string;
  domain?: CerebralHemisphere;
  isHighImpact: boolean;
  highImpactReasons: string[];
  priority?: number;
  missing: IntakeMissingField[];
  clarifyingQuestions: string[];
  enrichment: IntakeEnrichment;
  referencedArtifacts?: IntakeArtifactRef[];
  memoryRefs?: IntakeMemoryRef[];
  contextSummary?: string;
  turns: number;
  createdAt: number;
  updatedAt: number;
}

export interface IntakeDraftStore {
  get(key: string): IntakeDraft | undefined;
  upsert(draft: IntakeDraft): void;
  delete(key: string): void;
  pruneExpired(): number;
}

export const DEFAULT_INTAKE_TTL_MS = 30 * 60 * 1000;

/**
 * Stable draft key for a chat message:
 * - Web turns without an explicit conversation thread share the user's session (`web:<userId>`)
 * - All other channels/threads key on `<channel>:<threadId>`
 */
export function intakeKeyOf(msg: Pick<InboundMessage, 'channel' | 'threadId' | 'userId' | 'replyTo'>): string {
  if (msg.channel === 'web' && !ownsThread(msg)) {
    return `web:${msg.userId || msg.threadId}`;
  }
  return `${msg.channel}:${msg.threadId}`;
}

export interface PersistentIntakeDraftStoreOptions {
  chatStore?: () => ChatStore | undefined;
  clock?: () => number;
  ttlMs?: number;
}

/**
 * Stores pending intake drafts in SQLite (`ChatStore`) when active, with an in-process map fallback.
 */
export class PersistentIntakeDraftStore implements IntakeDraftStore {
  private readonly memory = new Map<string, IntakeDraft>();
  private readonly chatStoreOf: () => ChatStore | undefined;
  private readonly clock: () => number;
  private readonly ttlMs: number;

  constructor(options: PersistentIntakeDraftStoreOptions = {}) {
    this.chatStoreOf = options.chatStore ?? (() => getChatStore());
    this.clock = options.clock ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_INTAKE_TTL_MS;
  }

  get(key: string): IntakeDraft | undefined {
    const store = this.chatStoreOf();
    const now = this.clock();
    if (store) {
      const row = store.getIntakeDraft(key);
      if (!row) return undefined;
      if (now - row.updatedAt > this.ttlMs) {
        store.deleteIntakeDraft(key);
        return undefined;
      }
      try {
        return JSON.parse(row.payload) as IntakeDraft;
      } catch {
        store.deleteIntakeDraft(key);
        return undefined;
      }
    }

    const mem = this.memory.get(key);
    if (!mem) return undefined;
    if (now - mem.updatedAt > this.ttlMs) {
      this.memory.delete(key);
      return undefined;
    }
    return mem;
  }

  upsert(draft: IntakeDraft): void {
    const store = this.chatStoreOf();
    if (store) {
      store.upsertIntakeDraft(draft.key, JSON.stringify(draft), draft.createdAt, draft.updatedAt);
      return;
    }
    this.memory.set(draft.key, draft);
  }

  delete(key: string): void {
    const store = this.chatStoreOf();
    if (store) {
      store.deleteIntakeDraft(key);
      return;
    }
    this.memory.delete(key);
  }

  pruneExpired(): number {
    const store = this.chatStoreOf();
    if (store) {
      return store.pruneIntakeDrafts(this.ttlMs);
    }
    const cutoff = this.clock() - this.ttlMs;
    let removed = 0;
    for (const [key, draft] of this.memory.entries()) {
      if (draft.updatedAt < cutoff) {
        this.memory.delete(key);
        removed++;
      }
    }
    return removed;
  }
}

/** Clears any pending draft matching the message's primary key as well as channel/user fallback keys. */
export function clearDraftForMessage(
  store: IntakeDraftStore,
  msg: Pick<InboundMessage, 'channel' | 'threadId' | 'userId' | 'replyTo'>
): void {
  store.delete(intakeKeyOf(msg));
  store.delete(`${msg.channel}:${msg.threadId}`);
  if (msg.userId) store.delete(`${msg.channel}:${msg.userId}`);
}

/** Reads a pending intake draft for a conversation/thread key. */
export function getPendingDraft(store: IntakeDraftStore, key: string): IntakeDraft | undefined {
  return store.get(key);
}

/** Merges a partial patch into an existing draft (or `patch.base`) and persists it. */
export function upsertPendingDraft(
  store: IntakeDraftStore,
  key: string,
  patch: Partial<IntakeDraft> & { base?: IntakeDraft }
): IntakeDraft | undefined {
  const existing = store.get(key) ?? patch.base;
  if (!existing) return undefined;
  const { base: _base, ...rest } = patch;
  const next: IntakeDraft = {
    ...existing,
    ...rest,
    key,
    updatedAt: rest.updatedAt ?? Date.now(),
  };
  store.upsert(next);
  return next;
}

/** Deletes a pending intake draft by key. */
export function clearPendingDraft(store: IntakeDraftStore, key: string): void {
  store.delete(key);
}
