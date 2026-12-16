/**
 * Read/write access to the knowledge sources the agents use (Graphify code graph, Mnemory
 * memory), exposed to the UI so it shows exactly what the agents see instead of a browser-side
 * copy with fallback data.
 */
import { graphifyClient as defaultGraphify } from '../tools/graphify/client.js';
import { mnemoryClient as defaultMnemory } from '../memory/mnemory/client.js';
import { getLessonStore, type LessonStore } from '../memory/lessons.js';
import { ServiceError } from './initiative_service.js';

export interface KnowledgeClients {
  graphify: typeof defaultGraphify;
  mnemory: typeof defaultMnemory;
}

const need = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new ServiceError(400, `${name} is required`);
  return value;
};

export class KnowledgeService {
  private readonly graphify: KnowledgeClients['graphify'];
  private readonly mnemory: KnowledgeClients['mnemory'];

  /** The lesson store is looked up when used, because the server swaps in its file-backed one after start-up. */
  private readonly lessons: () => LessonStore;

  constructor(clients: Partial<KnowledgeClients> & { lessons?: () => LessonStore } = {}) {
    this.graphify = clients.graphify ?? defaultGraphify;
    this.mnemory = clients.mnemory ?? defaultMnemory;
    this.lessons = clients.lessons ?? getLessonStore;
  }

  // ---- Graphify ----
  graphStats() {
    return this.graphify.getStats();
  }

  graphQuery(body: any) {
    const limit = Number.isFinite(body?.limit) ? Math.min(Math.max(1, Number(body.limit)), 200) : 25;
    return this.graphify.queryGraph(need(body?.query, 'query'), { limit });
  }

  graphDependencies(body: any) {
    return this.graphify.findDependencies(need(body?.symbol, 'symbol'));
  }

  graphPath(body: any) {
    return this.graphify.findShortestPath(need(body?.start, 'start'), need(body?.end, 'end'));
  }

  // ---- Mnemory ----
  async memoryStatus() {
    const [connection, memories] = await Promise.all([this.mnemory.checkServerConnection(), this.mnemory.listMemories()]);
    return { connection, memories };
  }

  memoryRecall(body: any) {
    return this.mnemory.recall({
      query: need(body?.query, 'query'),
      agentId: typeof body?.agentId === 'string' ? body.agentId : undefined,
    });
  }

  async memoryRemember(body: any) {
    const entry = await this.mnemory.remember({
      content: need(body?.content, 'content'),
      category: body?.category || 'general',
      agentId: typeof body?.agentId === 'string' ? body.agentId : 'corporate-matrix-studio',
    });
    return { entry, memories: await this.mnemory.listMemories() };
  }

  memoryHealth() {
    return this.mnemory.healthCheck();
  }

  async memoryDelete(id: string) {
    const ok = await this.mnemory.deleteMemory(need(id, 'id'));
    if (!ok) throw new ServiceError(404, `Memory '${id}' not found`);
    return { deleted: true, memories: await this.mnemory.listMemories() };
  }

  /**
   * Hard reset: wipes everything the agents remember (memories, tier-2 artifacts and the lessons earlier runs left),
   * putting nothing back. `confirm` must be the word RESET, so a stray request cannot do it.
   */
  async hardReset(body: any) {
    if (body?.confirm !== 'RESET') throw new ServiceError(400, 'Send {"confirm":"RESET"} to wipe all memory');
    const lessons = this.lessons().clear();
    const { memories, artifacts } = this.mnemory.clearAll();
    return { reset: true, removed: { memories, artifacts, lessons }, memories: [], artifacts: [] };
  }

  // ---- Mnemory Artifacts (Tier-2 Deliverables) ----
  async artifactList(params?: { agentId?: string; tag?: string; search?: string }) {
    return this.mnemory.listArtifacts(params);
  }

  async artifactGet(id: string) {
    const artifact = await this.mnemory.getArtifact(need(id, 'id'));
    if (!artifact) {
      throw new ServiceError(404, `Artifact '${id}' not found`);
    }
    return artifact;
  }

  async artifactStore(body: any) {
    const title = need(body?.title, 'title');
    const content = need(body?.content, 'content');
    const artifact = await this.mnemory.storeArtifact({
      artifactId: typeof body?.artifactId === 'string' && body.artifactId.trim() ? body.artifactId.trim() : undefined,
      title,
      content,
      tags: Array.isArray(body?.tags) ? body.tags : [],
      agentId: typeof body?.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'corporate-matrix-studio',
      changeSummary: typeof body?.changeSummary === 'string' ? body.changeSummary : undefined,
    });
    return { artifact, artifacts: await this.mnemory.listArtifacts() };
  }

  async artifactDelete(id: string) {
    const ok = await this.mnemory.deleteArtifact(need(id, 'id'));
    return { ok, artifacts: await this.mnemory.listArtifacts() };
  }
}
