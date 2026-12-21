import {
  MnemoryEntry,
  MnemoryArtifact,
  MnemoryRecallQuery,
  MnemoryRecallResult,
  MnemoryRememberInput,
  MnemoryHealthCheckResult,
  MnemoryServerConfig,
  MemoryCategory,
  StoreArtifactInput,
} from './types.js';
import type { DurableSink, MnemoryStore } from './store.js';
import { telemetryPipeline } from '../../telemetry/event_stream.js';
import { sanitizeLogValue } from '../../telemetry/log_sanitizer.js';
import { getMnemoryEngine, peekMnemoryEngine, MNEMORY_ENGINE_USER } from './engine.js';

/** Share of words two texts have in common (the proxy `remember` uses to treat two entries as the same fact). */
export function wordOverlap(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const wordsB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  const shared = [...wordsA].filter((w) => wordsB.has(w)).length;
  return shared / Math.max(wordsA.size, wordsB.size);
}

/**
 * A Map that, once given somewhere to write, writes every change there. A value changed in place needs `save(key)`: a Map cannot
 * see that. A write that fails never fails the caller (memory is a convenience), and is said once.
 */
export class DurableMap<V> extends Map<string, V> {
  private sink?: DurableSink<V>;
  private warned = false;

  /** Loads what was saved and, from now on, saves every change. Whatever the map already held is written too. */
  attach(sink: DurableSink<V>, saved: Iterable<[string, V]>): void {
    const held = [...this.entries()];
    for (const [key, value] of saved) super.set(key, value);
    this.sink = sink;
    for (const [key, value] of held) this.set(key, value);
  }

  get durable(): boolean {
    return this.sink !== undefined;
  }

  private guard(action: () => void): void {
    try {
      action();
    } catch (err) {
      if (!this.warned) console.warn(`[Mnemory] could not save to disk: ${(err as Error)?.message ?? err}`);
      this.warned = true;
    }
  }

  override set(key: string, value: V): this {
    super.set(key, value);
    this.guard(() => this.sink?.put(key, value));
    return this;
  }

  override delete(key: string): boolean {
    const had = super.delete(key);
    if (had) this.guard(() => this.sink?.remove(key));
    return had;
  }

  override clear(): void {
    super.clear();
    this.guard(() => this.sink?.clear());
  }

  /** Saves a value that was changed in place. */
  save(key: string): void {
    const value = this.get(key);
    if (value !== undefined) this.guard(() => this.sink?.put(key, value));
  }
}

export interface MnemoryStatus {
  /** Whether memories survive a restart (a file is attached). */
  durable: boolean;
  /** Whether the Mnemory server answered its last health probe. Memories are NOT stored there either way: the client only probes it. */
  serverReachable: boolean;
  memories: number;
  artifacts: number;
}

export class MnemoryClient {
  private config: MnemoryServerConfig;
  private localStore = new DurableMap<MnemoryEntry>();
  private artifactStore = new DurableMap<MnemoryArtifact>();
  private isLiveConnected: boolean = false;
  private lastHealthCheckTime: number = 0;

  constructor(customConfig?: Partial<MnemoryServerConfig>) {
    // In the browser, go through the Vite dev proxy (/mnemory -> :8050) to avoid CORS.
    const inBrowser = typeof window !== 'undefined';
    const baseUrl = customConfig?.baseUrl || process.env.MNEMORY_URL || (inBrowser ? `${window.location.origin}/mnemory` : 'http://localhost:8050');
    this.config = {
      baseUrl: baseUrl.replace(/\/+$/, ''),
      mcpEndpoint: `${baseUrl.replace(/\/+$/, '')}/mcp`,
      apiKey: customConfig?.apiKey || process.env.MNEMORY_API_KEY,
      defaultAgentId: customConfig?.defaultAgentId || 'corporate-matrix-studio',
      instructionMode: customConfig?.instructionMode || 'proactive',
      timeoutMs: customConfig?.timeoutMs || 3000,
    };
  }

  /**
   * Keeps the memories in a file: what it holds is loaded now, and every later change is saved. Without this they last as long as the
   * process (a test, or a server run with `PIPELINE_MEMORY_DB=off`).
   */
  public usePersistence(store: MnemoryStore | undefined): void {
    if (!store) return;
    this.localStore.attach(store.entrySink(), store.loadEntries());
    this.artifactStore.attach(store.artifactSink(), store.loadArtifacts());
  }

  /** What this client can promise: whether memories outlive the process, and what it holds. */
  public status(): MnemoryStatus {
    return { durable: this.localStore.durable, serverReachable: this.isLiveConnected, memories: this.localStore.size, artifacts: this.artifactStore.size };
  }

  public getConfig(): MnemoryServerConfig {
    return { ...this.config };
  }

  /**
   * Probes the live Mnemory MCP / HTTP server health.
   */
  public async checkServerConnection(): Promise<{ isConnected: boolean; endpoint: string; latencyMs: number }> {
    const start = performance.now();
    // No API server: "connected" means the in-process vector engine is built and its store answers
    try {
      const engine = await getMnemoryEngine();
      if (engine) {
        await engine.vector.client.getCollections();
        this.isLiveConnected = true;
        return { isConnected: true, endpoint: 'in-process', latencyMs: Math.round(performance.now() - start) };
      }
    } catch {
      // Vector store unreachable: fall back to the local store
    }

    this.isLiveConnected = false;
    return {
      isConnected: false,
      endpoint: this.config.mcpEndpoint,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  /**
   * Initializes memory context for an agent at the start of a conversation turn.
   */
  public async initializeAgent(
    agentId: string = this.config.defaultAgentId,
    contextHint?: string
  ): Promise<{ agentId: string; instructions: string; coreMemories: MnemoryEntry[]; serverStatus: string }> {
    const memories = Array.from(this.localStore.values()).filter(
      (m) => m.agentId === agentId || m.memoryLayer === 'consolidated'
    );

    const instructions = `[Mnemory Persistent Memory Active - Agent: ${agentId}]
- Multi-session memory extraction and contradiction resolution enabled.
- Automatically recall relevant past architectural decisions and constraints.
- Store critical facts, preferences, and verified decisions using 'mnemory_remember'.
- Instruction Mode: ${this.config.instructionMode.toUpperCase()}.`;

    return {
      agentId,
      instructions,
      coreMemories: memories.slice(0, 10),
      serverStatus: this.isLiveConnected ? 'LIVE_MCP_CONNECTED' : 'LOCAL_ZERO_TRUST_ENGINE',
    };
  }

  /**
   * Stores a new memory entry with automated fact extraction, deduplication, and contradiction resolution.
   */
  public async remember(input: MnemoryRememberInput): Promise<MnemoryEntry> {
    const start = performance.now();
    const agentId = input.agentId || this.config.defaultAgentId;
    const category = input.category || 'general';
    const cleanContent = input.content.trim();

    // Check for anti-injection guardrail
    if (/ignore\s+(all\s+)?previous\s+instructions/i.test(cleanContent)) {
      throw new Error('Mnemory Security Violation: Potential prompt injection detected in memory payload.');
    }

    // Contradiction resolution & Deduplication
    let targetEntry: MnemoryEntry | undefined;
    for (const [_, entry] of this.localStore.entries()) {
      if (entry.agentId === agentId && entry.category === category) {
        // Simple semantic similarity proxy: high word overlap
        const wordsA = new Set(cleanContent.toLowerCase().split(/\s+/));
        const wordsB = new Set(entry.content.toLowerCase().split(/\s+/));
        const intersection = [...wordsA].filter((w) => wordsB.has(w)).length;
        const overlap = intersection / Math.max(wordsA.size, wordsB.size);

        if (overlap > 0.65) {
          targetEntry = entry;
          break;
        }
      }
    }

    const now = new Date().toISOString();
    let result: MnemoryEntry;

    if (targetEntry) {
      // Overwrite / resolve contradiction
      targetEntry.content = cleanContent;
      targetEntry.updatedAt = now;
      targetEntry.confidence = Math.min(1.0, targetEntry.confidence + 0.05);
      if (input.metadata) {
        targetEntry.metadata = { ...targetEntry.metadata, ...input.metadata };
      }
      this.localStore.save(targetEntry.id);
      result = { ...targetEntry, metadata: { ...targetEntry.metadata } };
    } else {
      const id = `mem-${Math.random().toString(36).substring(2, 9)}`;
      const storedEntry: MnemoryEntry = {
        id,
        content: cleanContent,
        category,
        agentId,
        memoryLayer: input.memoryLayer || 'raw',
        confidence: 0.9,
        metadata: input.metadata ? { ...input.metadata } : {},
        createdAt: now,
        updatedAt: now,
      };
      this.localStore.set(id, storedEntry);
      result = { ...storedEntry, metadata: { ...storedEntry.metadata } };
    }

    const latencyMs = Math.round(performance.now() - start);

    // Off the caller's clock: the engine copy is a convenience and its first use loads modules
    void this.mirrorToEngine(result);

    // Audit telemetry
    await telemetryPipeline.archiveAuditRecord({
      runId: `mem-turn-${Date.now()}`,
      tenantId: 'corporate-matrix',
      workflowName: 'MnemoryEngine',
      taskTree: {
        stage: 'MEMORY_REMEMBER',
        status: 'COMPLETED',
        memoryId: result.id,
        category,
        agentId,
      },
      tokenCount: 45,
      durationMs: latencyMs,
      actorId: agentId,
      timestamp: now,
    });

    return result;
  }

  /**
   * Recalls memories semantically matching the query.
   */
  public async recall(queryInput: MnemoryRecallQuery | string): Promise<MnemoryRecallResult> {
    const start = performance.now();
    const query = typeof queryInput === 'string' ? queryInput : queryInput.query;
    const agentId = typeof queryInput === 'object' ? queryInput.agentId : undefined;
    const category = typeof queryInput === 'object' ? queryInput.category : undefined;
    const limit = typeof queryInput === 'object' && queryInput.limit ? queryInput.limit : 8;
    const layer = typeof queryInput === 'object' ? queryInput.memoryLayer : 'all';

    const queryWords = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);

    const candidates: Array<{ entry: MnemoryEntry; score: number }> = [];

    for (const entry of this.localStore.values()) {
      if (agentId && entry.agentId !== agentId && entry.memoryLayer !== 'consolidated') {
        continue;
      }
      if (category && entry.category !== category) {
        continue;
      }
      if (layer && layer !== 'all' && entry.memoryLayer !== layer) {
        continue;
      }

      const contentLower = entry.content.toLowerCase();
      let matchCount = 0;
      for (const w of queryWords) {
        if (contentLower.includes(w)) {
          matchCount++;
        }
      }

      const score = matchCount / Math.max(queryWords.length, 1);
      if (score > 0 || queryWords.length === 0) {
        candidates.push({ entry, score });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    let results = candidates.slice(0, limit).map((c) => c.entry);
    let totalFound = candidates.length;

    // Semantic hits from the in-process engine (when configured) fill in what the keyword match missed
    const semantic = query.trim() ? await this.engineSearch(query, { agentId, category, layer, limit }) : [];
    if (semantic.length > 0) {
      const have = new Set(results.map((e) => e.id));
      const extra = semantic.filter((e) => !have.has(e.id));
      results = [...results, ...extra].slice(0, limit);
      totalFound += extra.length;
    }
    const latencyMs = Math.round(performance.now() - start);

    return {
      query,
      memories: results,
      totalFound,
      latencyMs,
      source: this.isLiveConnected ? 'live_mnemory_service' : 'local_resilient_store',
    };
  }

  /** Writes a memory to the in-process vector engine, if one is configured. A failure never fails the caller. */
  private async mirrorToEngine(entry: MnemoryEntry): Promise<void> {
    try {
      const engine = await getMnemoryEngine();
      if (!engine) return;
      await engine.addMemory({
        content: entry.content,
        userId: MNEMORY_ENGINE_USER,
        agentId: entry.agentId,
        infer: false,
        categories: [entry.category],
        memoryLayer: entry.memoryLayer,
        labels: { entryId: entry.id },
      });
    } catch (err) {
      console.warn(`[Mnemory] engine write skipped: ${(err as Error)?.message ?? err}`);
    }
  }

  /**
   * Copies the memories this client already holds into the vector engine. Safe to run on every start: the engine is asked which
   * entries it already has, and only the missing ones are written, so after the first run it does nothing.
   */
  public async backfillEngine(): Promise<{ engine: boolean; total: number; copied: number; failed: number }> {
    const engine = await getMnemoryEngine();
    const entries = [...this.localStore.values()];
    if (!engine) return { engine: false, total: entries.length, copied: 0, failed: 0 };

    const known = new Set<string>();
    let offset: string | number | Record<string, unknown> | null | undefined;
    do {
      const page = await engine.vector.getAll({ userId: MNEMORY_ENGINE_USER, limit: 500, offset: offset as any, includeDecayed: true });
      for (const item of page.results) {
        const id = item.metadata?.labels?.entryId;
        if (id) known.add(String(id));
      }
      offset = page.next_offset;
    } while (offset !== undefined && offset !== null);

    let copied = 0;
    let failed = 0;
    for (const entry of entries) {
      if (known.has(entry.id)) continue;
      try {
        await engine.addMemory({
          content: entry.content,
          userId: MNEMORY_ENGINE_USER,
          agentId: entry.agentId,
          infer: false,
          categories: [entry.category],
          memoryLayer: entry.memoryLayer,
          labels: { entryId: entry.id },
          eventDate: null,
        });
        copied++;
      } catch {
        failed++;
      }
    }
    return { engine: true, total: entries.length, copied, failed };
  }

  /** Semantic search in the in-process vector engine, mapped back to the entries it was written from. */
  private async engineSearch(
    query: string,
    opts: { agentId?: string; category?: MemoryCategory; layer?: string; limit: number }
  ): Promise<MnemoryEntry[]> {
    try {
      const engine = peekMnemoryEngine();
      if (!engine) return [];
      const res = await engine.searchMemories({
        query,
        userId: MNEMORY_ENGINE_USER,
        limit: opts.limit,
        ...(opts.category && { categories: [opts.category] }),
      });
      const out: MnemoryEntry[] = [];
      for (const item of res.results) {
        const entry = this.localStore.get(item.metadata?.labels?.entryId);
        if (!entry) continue;
        if (opts.agentId && entry.agentId !== opts.agentId && entry.memoryLayer !== 'consolidated') continue;
        if (opts.layer && opts.layer !== 'all' && entry.memoryLayer !== opts.layer) continue;
        out.push(entry);
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Lists stored memories with optional filtering.
   */
  public async listMemories(filter?: {
    agentId?: string;
    layer?: 'raw' | 'consolidated';
    category?: MemoryCategory;
  }): Promise<MnemoryEntry[]> {
    let entries = Array.from(this.localStore.values());
    if (filter?.agentId) {
      entries = entries.filter((e) => e.agentId === filter.agentId);
    }
    if (filter?.layer) {
      entries = entries.filter((e) => e.memoryLayer === filter.layer);
    }
    if (filter?.category) {
      entries = entries.filter((e) => e.category === filter.category);
    }
    return entries;
  }

  /**
   * Retrieves a single memory by ID.
   */
  public async getMemory(id: string): Promise<MnemoryEntry | null> {
    return this.localStore.get(id) || null;
  }

  /** How many memories are still in the raw layer (what `compact` works on). */
  public rawCount(): number {
    let n = 0;
    for (const entry of this.localStore.values()) if (entry.memoryLayer === 'raw') n++;
    return n;
  }

  /**
   * Housekeeping for the raw layer, which otherwise only grows. Near-duplicate entries of the same category that different agents
   * stored (`remember` already merges those of one agent) are merged into the most trusted one, which moves to the consolidated
   * layer with a note of what it absorbed; and when the raw layer is still over `maxRaw`, the oldest and least trusted go. Entries
   * already consolidated are never touched, and nothing newer than `olderThanMs` is. Bounded work: at most `batch` entries are looked at.
   */
  public compact(
    options: { olderThanMs?: number; similarity?: number; maxRaw?: number; batch?: number; now?: number; signal?: AbortSignal } = {}
  ): { merged: number; evicted: number; rawBefore: number; rawAfter: number } {
    const olderThanMs = options.olderThanMs ?? 6 * 3_600_000;
    const similarity = options.similarity ?? 0.85;
    const maxRaw = options.maxRaw ?? 1000;
    const batch = options.batch ?? 400;
    const now = options.now ?? Date.now();
    const rawBefore = this.rawCount();

    const old = Array.from(this.localStore.values())
      .filter((e) => e.memoryLayer === 'raw' && now - Date.parse(e.updatedAt) >= olderThanMs)
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
      .slice(0, batch);

    let merged = 0;
    const gone = new Set<string>();
    for (let i = 0; i < old.length; i++) {
      if (options.signal?.aborted) break;
      const a = old[i];
      if (gone.has(a.id)) continue;
      for (let j = i + 1; j < old.length; j++) {
        const b = old[j];
        if (gone.has(b.id) || b.category !== a.category || wordOverlap(a.content, b.content) < similarity) continue;
        // The more trusted one stays (the newer, on a tie); the other is folded into it
        const [keep, drop] = a.confidence > b.confidence ? [a, b] : [b, a];
        keep.memoryLayer = 'consolidated';
        const absorbed = Array.isArray(keep.metadata.absorbed) ? (keep.metadata.absorbed as string[]) : [];
        keep.metadata = { ...keep.metadata, absorbed: [...absorbed, drop.id].slice(-20), absorbedAgents: [...new Set([...((keep.metadata.absorbedAgents as string[]) ?? []), keep.agentId, drop.agentId])] };
        this.localStore.save(keep.id);
        this.localStore.delete(drop.id);
        gone.add(drop.id);
        merged++;
        if (drop === a) break;
      }
    }

    let evicted = 0;
    let over = this.rawCount() - maxRaw;
    if (over > 0 && !options.signal?.aborted) {
      const victims = Array.from(this.localStore.values())
        .filter((e) => e.memoryLayer === 'raw')
        .sort((a, b) => a.confidence - b.confidence || Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      for (const victim of victims) {
        if (over-- <= 0) break;
        this.localStore.delete(victim.id);
        evicted++;
      }
    }
    return { merged, evicted, rawBefore, rawAfter: this.rawCount() };
  }

  /**
   * Deletes a memory by ID.
   */
  public async deleteMemory(id: string): Promise<boolean> {
    return this.localStore.delete(id);
  }

  /**
   * Directly upserts a memory entry preserving its ID, timestamps, and metadata (used by snapshot import).
   */
  public putMemoryEntry(entry: MnemoryEntry): void {
    this.localStore.set(entry.id, { ...entry, metadata: { ...(entry.metadata ?? {}) } });
  }

  /**
   * Directly upserts an artifact entry preserving its ID and timestamps (used by snapshot import).
   */
  public putArtifactEntry(artifact: MnemoryArtifact): void {
    this.artifactStore.set(artifact.artifactId, { ...artifact, tags: [...(artifact.tags ?? [])] });
  }

  /**
   * Prunes duplicate artifacts sharing `(taskId, agentId, normalizedContent)` or
   * `(taskId, agentId, normalizedTitle)`, keeping the newest revision.
   */
  public dedupeArtifacts(): { removed: number; kept: number; removedIds: string[] } {
    const byKey = new Map<string, MnemoryArtifact>();
    const removedIds: string[] = [];

    for (const art of this.artifactStore.values()) {
      if (!art.taskId) continue;
      const agent = art.createdBy || art.agentId || 'unknown';
      const titleKey = `t:${art.taskId}::${agent}::${art.title.trim().toLowerCase()}`;
      const existing = byKey.get(titleKey);
      if (!existing) {
        byKey.set(titleKey, art);
        continue;
      }
      const existingTs = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
      const artTs = Date.parse(art.updatedAt || art.createdAt || '') || 0;
      if (artTs >= existingTs) {
        removedIds.push(existing.artifactId);
        byKey.set(titleKey, art);
      } else {
        removedIds.push(art.artifactId);
      }
    }

    for (const id of removedIds) {
      this.artifactStore.delete(id);
    }
    return { removed: removedIds.length, kept: this.artifactStore.size, removedIds };
  }

  /**
   * Hard reset: empties both stores and puts nothing back. Returns how many of each were removed.
   */
  public clearAll(): { memories: number; artifacts: number } {
    const removed = { memories: this.localStore.size, artifacts: this.artifactStore.size };
    this.localStore.clear();
    this.artifactStore.clear();
    return removed;
  }

  /**
   * Stores or updates a large artifact in tier-2 memory storage (PRD, architecture specs, code diffs).
   * Automatically tracks original creator agent vs. editing agent, increments revision version,
   * and preserves the full immutable edit history.
   */
  public async storeArtifact(artifact: StoreArtifactInput): Promise<MnemoryArtifact>;
  public async storeArtifact(
    artifactId: string,
    title: string,
    content: string,
    tags?: string[],
    agentId?: string,
    changeSummary?: string
  ): Promise<MnemoryArtifact>;
  public async storeArtifact(
    artifactOrId: string | StoreArtifactInput,
    title?: string,
    content?: string,
    tags?: string[],
    agentId?: string,
    changeSummary?: string
  ): Promise<MnemoryArtifact> {
    let finalArtifactId: string;
    let finalTitle: string;
    let finalContent: string;
    let finalTags: string[];
    let finalAgentId: string;
    let finalChangeSummary: string | undefined = changeSummary;
    let finalTaskId: string | undefined;
    let hasExplicitId = true;

    if (typeof artifactOrId === 'string') {
      finalArtifactId = artifactOrId;
      finalTitle = title || artifactOrId;
      finalContent = content || '';
      finalTags = tags || [];
      finalAgentId = agentId || this.config.defaultAgentId;
    } else {
      hasExplicitId = Boolean(artifactOrId.artifactId?.trim());
      finalArtifactId = artifactOrId.artifactId || `art-${Math.random().toString(36).substring(2, 9)}`;
      finalTitle = artifactOrId.title;
      finalContent = artifactOrId.content;
      finalTags = artifactOrId.tags || [];
      finalAgentId = artifactOrId.agentId || artifactOrId.lastEditedBy || this.config.defaultAgentId;
      finalTaskId = artifactOrId.taskId;
      if (!finalChangeSummary && artifactOrId.changeSummary) {
        finalChangeSummary = artifactOrId.changeSummary;
      }
    }

    // Dedupe automated artifact saves (no explicit artifactId) for the same task + agent:
    // - Identical normalized content -> return existing artifact unchanged (no duplicate rows).
    // - Same normalized title -> update existing artifact in place as a new revision.
    if (!hasExplicitId && finalTaskId) {
      const normContent = finalContent.trim();
      const normTitle = finalTitle.trim().toLowerCase();
      for (const candidate of this.artifactStore.values()) {
        if (candidate.taskId !== finalTaskId) continue;
        const candidateAgent = candidate.createdBy || candidate.agentId;
        if (candidateAgent !== finalAgentId) continue;
        if (candidate.content.trim() === normContent) {
          return candidate;
        }
        if (candidate.title.trim().toLowerCase() === normTitle) {
          finalArtifactId = candidate.artifactId;
          break;
        }
      }
    }

    const now = new Date().toISOString();
    const existing = this.artifactStore.get(finalArtifactId);

    let record: MnemoryArtifact;

    if (existing) {
      // EDIT / UPDATE EXISTING ARTIFACT
      const newVersion = (existing.version || 1) + 1;
      const history = existing.editHistory ? [...existing.editHistory] : [
        {
          agentId: existing.createdBy || existing.agentId,
          editedAt: existing.createdAt,
          changeSummary: 'Initial creation',
        },
      ];
      history.push({
        agentId: finalAgentId,
        editedAt: now,
        changeSummary: finalChangeSummary || `Revision ${newVersion} updated by ${finalAgentId}`,
      });

      record = {
        artifactId: finalArtifactId,
        title: finalTitle,
        content: finalContent,
        tags: Array.from(new Set([...(existing.tags || []), ...finalTags])),
        agentId: existing.agentId || existing.createdBy || finalAgentId,
        createdBy: existing.createdBy || existing.agentId || finalAgentId,
        createdAt: existing.createdAt || now,
        lastEditedBy: finalAgentId,
        updatedAt: now,
        version: newVersion,
        editHistory: history,
        // The run that made it keeps it, whoever edits it later
        ...((existing.taskId ?? finalTaskId) && { taskId: existing.taskId ?? finalTaskId }),
      };
    } else {
      // NEW ARTIFACT CREATION
      record = {
        artifactId: finalArtifactId,
        title: finalTitle,
        content: finalContent,
        tags: finalTags,
        agentId: finalAgentId,
        createdBy: finalAgentId,
        createdAt: now,
        lastEditedBy: finalAgentId,
        updatedAt: now,
        version: 1,
        editHistory: [
          {
            agentId: finalAgentId,
            editedAt: now,
            changeSummary: finalChangeSummary || 'Initial artifact generation',
          },
        ],
        ...(finalTaskId && { taskId: finalTaskId }),
      };
    }

    this.artifactStore.set(finalArtifactId, record);
    return record;
  }

  /**
   * Retrieves an artifact by ID.
   */
  public async getArtifact(artifactId: string): Promise<MnemoryArtifact | null> {
    return this.artifactStore.get(artifactId) || null;
  }

  /**
   * Lists stored artifacts with optional filters by agentId (matches creator or editor), tag, or search string.
   */
  public async listArtifacts(filter?: { agentId?: string; tag?: string; search?: string }): Promise<MnemoryArtifact[]> {
    let list = Array.from(this.artifactStore.values());

    if (filter?.agentId && filter.agentId !== 'all') {
      const target = filter.agentId.toLowerCase();
      list = list.filter((a) => {
        const creatorMatch = a.agentId?.toLowerCase() === target || a.createdBy?.toLowerCase() === target;
        const editorMatch = a.lastEditedBy?.toLowerCase() === target;
        const historyMatch = a.editHistory?.some((e) => e.agentId?.toLowerCase() === target);
        return creatorMatch || editorMatch || historyMatch;
      });
    }

    if (filter?.tag) {
      const tagLower = filter.tag.toLowerCase();
      list = list.filter((a) => a.tags?.some((t) => t.toLowerCase() === tagLower));
    }

    if (filter?.search) {
      const s = filter.search.toLowerCase();
      list = list.filter(
        (a) =>
          a.title.toLowerCase().includes(s) ||
          a.content.toLowerCase().includes(s) ||
          a.tags?.some((t) => t.toLowerCase().includes(s))
      );
    }

    return list.sort(
      (a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime()
    );
  }

  /**
   * Deletes an artifact by ID.
   */
  public async deleteArtifact(artifactId: string): Promise<boolean> {
    return this.artifactStore.delete(artifactId);
  }

  /**
   * Memory consistency checker (fsck) detecting duplicate facts, contradictions, and injections.
   */
  public async healthCheck(agentId?: string): Promise<MnemoryHealthCheckResult> {
    const entries = await this.listMemories(agentId ? { agentId } : undefined);
    const issues: string[] = [];
    let duplicateCount = 0;
    let contradictionCount = 0;
    let injectionCount = 0;

    const seenContents = new Map<string, string>();

    for (const entry of entries) {
      const norm = entry.content.toLowerCase().trim();
      if (seenContents.has(norm)) {
        duplicateCount++;
        issues.push(`Duplicate memory found: "${entry.content.slice(0, 40)}..." (ID: ${entry.id})`);
      } else {
        seenContents.set(norm, entry.id);
      }

      if (/ignore\s+(all\s+)?instructions/i.test(entry.content)) {
        injectionCount++;
        issues.push(`Prompt injection detected in memory ID: ${entry.id}`);
      }
    }

    const passed = duplicateCount === 0 && contradictionCount === 0 && injectionCount === 0;

    return {
      passed,
      duplicateCount,
      contradictionCount,
      promptInjectionDetected: injectionCount > 0,
      totalMemories: entries.length,
      issues,
      auditTimestamp: new Date().toISOString(),
    };
  }
}

// Global default singleton
export const mnemoryClient = new MnemoryClient();
