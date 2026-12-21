/**
 * Bounded Context Packet Builder for the Chat Intake Gate.
 *
 * Assembles recent conversation history (from `ChatStore` / session buffer), Mnemory memories
 * and lessons, referenced/recent Mnemory artifacts, and workspace/board/graph enrichment under
 * a strict character budget before intent clarification or board task creation runs.
 */
import type { BoardService } from '../board/service.js';
import { getChatStore } from '../chat/store.js';
import { getEntity } from '../entity/index.js';
import { cleanReferenceIds, resolveReferences } from '../execution/artifact_references.js';
import { getLessonStore } from '../memory/lessons.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import type { MnemoryArtifact } from '../memory/mnemory/types.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { recentCodebaseChanges } from '../presence/codebase_watch.js';
import { ownsThread } from './adapters/web.js';
import { extractIntakeKeywords, gatherIntakeEnrichment } from './intake_enrichment.js';
import type { IntakeArtifactRef, IntakeEnrichment, IntakeMemoryRef } from './intake_store.js';
import type { ConversationTurn } from './slm_dispatcher.js';
import type { InboundMessage } from './types.js';

export interface IntakeContextPacket {
  history: ConversationTurn[];
  enrichment: IntakeEnrichment;
  artifacts: IntakeArtifactRef[];
  memories: IntakeMemoryRef[];
  summary: string;
  budgetChars: number;
  /** One bounded line about what changed in the repository lately (a pull, a commit), when something did. */
  codebaseChanges?: string;
}

export interface AssembleIntakeContextOptions {
  queryText: string;
  msg?: InboundMessage;
  history?: readonly ConversationTurn[];
  referenceArtifactIds?: readonly string[];
  board?: Pick<BoardService, 'snapshot'>;
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
  budgetChars?: number;
  timeoutMs?: number;
}

const ANAPHORIC_REF_REGEX =
  /\b(?:that|this|it|those|these|the\s+(?:prd|analysis|report|spec|draft|doc|output|plan|result|run|build))\b/i;

function clipText(text: string, maxChars: number): string {
  const flat = (text || '').replace(/\s+/g, ' ').trim();
  if (maxChars <= 0) return '';
  return flat.length > maxChars ? `${flat.slice(0, Math.max(0, maxChars - 3))}...` : flat;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  if (ms <= 0) return promise.catch(() => fallback);
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

/**
 * Computes the strict character budget for pre-routing intake context assembly,
 * bounded by both `PIPELINE_CHAT_CONTEXT_CHARS` and `PIPELINE_MAX_READ_CHARS`.
 */
export function resolveIntakeContextBudget(env: NodeJS.ProcessEnv = process.env): number {
  const rawChat = Number(env.PIPELINE_CHAT_CONTEXT_CHARS);
  const rawRead = Number(env.PIPELINE_MAX_READ_CHARS);
  const chatChars = Number.isFinite(rawChat) && rawChat > 0 ? rawChat : 8000;
  const readChars = Number.isFinite(rawRead) && rawRead > 0 ? rawRead : 24000;
  return Math.max(600, Math.min(4000, Math.floor(chatChars * 0.25), Math.floor(readChars * 0.25)));
}

/**
 * Loads recent conversation turns from the in-memory session buffer or persistent SQLite `ChatStore`.
 */
export function loadRecentHistory(
  msg?: Pick<InboundMessage, 'channel' | 'threadId' | 'userId' | 'replyTo'>,
  inMemoryHistory?: readonly ConversationTurn[],
  limit = 8
): Array<{ role: 'user' | 'assistant'; content: string }> {
  let turns: ConversationTurn[] = inMemoryHistory ? [...inMemoryHistory] : [];
  if (turns.length === 0 && msg) {
    try {
      const store = getChatStore();
      if (store) {
        const byThread = store.recentTurns(msg.threadId, limit);
        if (byThread.length > 0) {
          turns = byThread.map((t) => ({ role: t.role, content: t.content }));
        } else if (msg.channel === 'web' && !ownsThread(msg) && msg.userId) {
          turns = store.recentTurns(msg.userId, limit).map((t) => ({ role: t.role, content: t.content }));
        }
      }
    } catch {
      // Optional ChatStore lookup
    }
  }
  return turns.slice(-limit).map((t) => ({
    role: t.role === 'assistant' ? 'assistant' : 'user',
    content: clipText(t.content, 400),
  }));
}

/**
 * Merges persisted SQLite turns behind an in-memory session buffer when the process only holds
 * the current turn (e.g. immediately after a server restart).
 */
export function mergePersistedHistory(
  msg: Pick<InboundMessage, 'channel' | 'threadId' | 'userId' | 'replyTo'>,
  inMem: Array<{ role: 'user' | 'assistant'; content: string }>,
  limit = 12
): Array<{ role: 'user' | 'assistant'; content: string }> {
  if (inMem.length > 1) return inMem;
  const stored = loadRecentHistory(msg, undefined, limit);
  if (stored.length === 0) return inMem;
  if (inMem.length === 0) return stored;
  const lastMem = inMem[inMem.length - 1];
  const lastStored = stored[stored.length - 1];
  if (lastStored?.role === lastMem.role && lastStored?.content === lastMem.content) return stored;
  return [...stored, ...inMem];
}

async function gatherMemories(
  queryText: string,
  workspaceRoot: string,
  timeoutMs: number
): Promise<IntakeMemoryRef[]> {
  const refs: IntakeMemoryRef[] = [];
  const seen = new Set<string>();

  const recallResult = await withTimeout(
    mnemoryClient.recall({ query: queryText, limit: 3 }),
    timeoutMs,
    { query: queryText, memories: [], totalFound: 0, latencyMs: 0, source: 'local_resilient_store' }
  );

  for (const mem of recallResult.memories.slice(0, 3)) {
    const summary = clipText(mem.content, 160);
    if (!summary || seen.has(summary.toLowerCase())) continue;
    seen.add(summary.toLowerCase());
    refs.push({ id: mem.id, summary, source: 'memory' });
  }

  try {
    const lessons = getLessonStore().recent(workspaceRoot, 3);
    for (const lesson of lessons) {
      if (refs.length >= 4) break;
      const summary = clipText(`${lesson.title}: ${lesson.text}`, 160);
      if (!summary || seen.has(summary.toLowerCase())) continue;
      seen.add(summary.toLowerCase());
      refs.push({ id: `lesson-${lesson.id}`, summary, source: 'lesson' });
    }
  } catch {
    // Optional LessonStore lookup
  }

  return refs.slice(0, 4);
}

function toArtifactRef(a: MnemoryArtifact): IntakeArtifactRef {
  const ref: IntakeArtifactRef = {
    artifactId: a.artifactId,
    title: clipText(a.title || a.artifactId, 100),
  };
  if (typeof a.version === 'number') ref.version = a.version;
  const author = a.lastEditedBy ?? a.createdBy ?? a.agentId;
  if (author) ref.agentId = author;
  if (a.content) ref.summary = clipText(a.content, 200);
  return ref;
}

function collectThreadArtifactIds(msg?: Pick<InboundMessage, 'threadId'>, explicitIds?: readonly string[]): string[] {
  const seen = new Set(cleanReferenceIds(explicitIds));
  if (!msg?.threadId || seen.size >= 6) return [...seen].slice(0, 6);
  try {
    const store = getChatStore();
    if (!store) return [...seen];
    const msgs = store.allMessages(msg.threadId);
    for (let i = msgs.length - 1; i >= 0 && seen.size < 6; i--) {
      for (const refId of msgs[i].referenceArtifactIds ?? []) {
        if (refId) seen.add(refId);
        if (seen.size >= 6) break;
      }
    }
  } catch {
    // Optional ChatStore lookup
  }
  return [...seen].slice(0, 6);
}

function rankRecentArtifacts(
  all: readonly MnemoryArtifact[],
  queryText: string,
  allowRecentFallback: boolean
): MnemoryArtifact[] {
  if (all.length === 0) return [];
  const keywords = extractIntakeKeywords(queryText);
  const sorted = [...all].sort((a, b) => {
    const ta = Date.parse(a.updatedAt ?? a.createdAt ?? '') || 0;
    const tb = Date.parse(b.updatedAt ?? b.createdAt ?? '') || 0;
    return tb - ta;
  });

  if (keywords.length === 0) {
    return allowRecentFallback ? sorted.slice(0, 3) : [];
  }

  const scored = sorted.map((artifact) => {
    const hay = `${artifact.title} ${artifact.tags.join(' ')} ${artifact.content.slice(0, 400)}`.toLowerCase();
    const hits = keywords.filter((kw) => hay.includes(kw)).length;
    return { artifact, hits };
  });

  const matched = scored.filter((s) => s.hits > 0).sort((a, b) => b.hits - a.hits).map((s) => s.artifact);
  if (matched.length > 0) return matched.slice(0, 3);
  return allowRecentFallback ? sorted.slice(0, 2) : [];
}

async function gatherArtifacts(options: {
  queryText: string;
  rawText: string;
  msg?: InboundMessage;
  referenceArtifactIds?: readonly string[];
  timeoutMs: number;
}): Promise<IntakeArtifactRef[]> {
  const byId = new Map<string, IntakeArtifactRef>();
  const explicitIds = collectThreadArtifactIds(options.msg, options.referenceArtifactIds);

  if (explicitIds.length > 0) {
    const resolved = await withTimeout(
      resolveReferences(explicitIds, (id) => mnemoryClient.getArtifact(id)),
      options.timeoutMs,
      { block: '', found: [], missing: [] }
    );
    for (const artifact of resolved.found) {
      byId.set(artifact.artifactId, toArtifactRef(artifact));
    }
  }

  const listed = await withTimeout(mnemoryClient.listArtifacts(), options.timeoutMs, [] as MnemoryArtifact[]);
  const anaphoric = ANAPHORIC_REF_REGEX.test(options.rawText);
  const ranked = rankRecentArtifacts(listed, options.queryText, anaphoric);
  for (const artifact of ranked) {
    if (byId.size >= 3) break;
    if (!byId.has(artifact.artifactId)) {
      byId.set(artifact.artifactId, toArtifactRef(artifact));
    }
  }

  return [...byId.values()].slice(0, 3);
}

function formatContextSummary(
  packet: Omit<IntakeContextPacket, 'summary' | 'budgetChars'>,
  budgetChars: number
): string {
  const sections: string[] = [];

  if (packet.history.length > 0) {
    const lines = packet.history.slice(-4).map((t) => `- ${t.role}: ${clipText(t.content, 160)}`);
    sections.push(`History:\n${lines.join('\n')}`);
  }
  if (packet.codebaseChanges) sections.push(`Recent codebase changes:\n- ${clipText(packet.codebaseChanges, 300)}`);
  if (packet.artifacts.length > 0) {
    const lines = packet.artifacts.map((a) => `- ${a.artifactId}: ${a.title}${a.summary ? ` — ${clipText(a.summary, 120)}` : ''}`);
    sections.push(`Artifacts:\n${lines.join('\n')}`);
  }
  if (packet.memories.length > 0) {
    const lines = packet.memories.slice(0, 3).map((m) => `- [${m.source}] ${m.summary}`);
    sections.push(`Memories:\n${lines.join('\n')}`);
  }
  if (packet.enrichment.relatedTasks.length > 0 || packet.enrichment.activeRun || packet.enrichment.workspaceFiles.length > 0) {
    const bits: string[] = [];
    if (packet.enrichment.activeRun) bits.push(`activeRun=${packet.enrichment.activeRun.title}`);
    if (packet.enrichment.relatedTasks.length > 0) {
      bits.push(`tasks=${packet.enrichment.relatedTasks.map((t) => `${t.id}(${t.status})`).join(', ')}`);
    }
    if (packet.enrichment.workspaceFiles.length > 0) {
      bits.push(`files=${packet.enrichment.workspaceFiles.slice(0, 3).join(', ')}`);
    }
    sections.push(`Board/Codebase:\n- ${bits.join(' | ')}`);
  }

  const joined = sections.join('\n\n');
  if (joined.length <= budgetChars) return joined;
  return `${joined.slice(0, Math.max(0, budgetChars - 3))}...`;
}

/**
 * Assembles a single bounded context packet combining recent chat history, Mnemory memories/lessons,
 * referenced/recent artifacts, and board/graph/workspace enrichment.
 */
export async function assembleIntakeContext(options: AssembleIntakeContextOptions): Promise<IntakeContextPacket> {
  const env = options.env ?? process.env;
  const budgetChars = Math.max(200, options.budgetChars ?? resolveIntakeContextBudget(env));
  const timeoutMs = options.timeoutMs ?? 800;
  const history = loadRecentHistory(options.msg, options.history, 8);
  const recentSnippet = history.slice(-3).map((t) => t.content).join(' ');
  const combinedQuery = [options.queryText, recentSnippet].filter(Boolean).join(' ').trim();
  const workspaceRoot = options.workspaceRoot ?? getWorkspaceRoot();

  const [enrichment, artifacts] = await Promise.all([
    gatherIntakeEnrichment(combinedQuery || options.queryText, { board: options.board, workspaceRoot, env }),
    gatherArtifacts({
      queryText: combinedQuery || options.queryText,
      rawText: options.queryText,
      msg: options.msg,
      referenceArtifactIds: options.referenceArtifactIds,
      timeoutMs,
    }),
  ]);

  const memoryQuery = [combinedQuery || options.queryText, ...artifacts.map((a) => a.title)].filter(Boolean).join(' ');
  const memories = await gatherMemories(memoryQuery, workspaceRoot, timeoutMs);

  const codebaseChanges = recentCodebaseChanges(workspaceRoot, 300);
  const summary = formatContextSummary({ history, enrichment, artifacts, memories, codebaseChanges }, budgetChars);
  return { history, enrichment, artifacts, memories, summary, budgetChars, ...(codebaseChanges && { codebaseChanges }) };
}

/**
 * Fast check for whether the active conversation/board/Mnemory holds prior run or artifact context
 * that an anaphoric follow-up ("tighten that up", "polish this") refers to.
 */
export async function hasRecentArtifactOrRunContext(
  msg: Pick<InboundMessage, 'channel' | 'threadId' | 'userId' | 'replyTo'>,
  history: readonly ConversationTurn[],
  board?: Pick<BoardService, 'snapshot'>
): Promise<boolean> {
  if (history.length > 0) return true;
  try {
    if (getEntity().getVitals().currentFocus) return true;
  } catch {
    // Optional entity check
  }
  try {
    const tasks = board?.snapshot().tasks ?? [];
    if (tasks.some((t) => t.status !== 'archived')) return true;
  } catch {
    // Optional board check
  }
  try {
    const artifacts = await withTimeout(mnemoryClient.listArtifacts(), 250, [] as MnemoryArtifact[]);
    if (artifacts.length > 0) return true;
  } catch {
    // Optional Mnemory check
  }
  return collectThreadArtifactIds(msg).length > 0;
}
