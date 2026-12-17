/**
 * The workspace feature as the server uses it: gives a connected folder its identity and ledger, writes what happens there to
 * the ledger (tasks made and finished, suggestions picked or turned down), and makes the suggestions for it.
 *
 * Everything that knows about the rest of the server (the board, the lessons, the memory client, the profile's presets) is
 * handed in as a small function, so this file imports none of them and is tested with plain data.
 */
import { createHash } from 'node:crypto';
import type { BoardTask } from '../board/types.js';
import type { CatalogPreset } from '../server/catalog.js';
import type { Lesson } from '../memory/lessons.js';
import type { MnemoryArtifact, MnemoryEntry } from '../memory/mnemory/types.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { ServiceError } from '../server/initiative_service.js';
import { rootKey } from './identity.js';
import { analyzeWorkspace } from './analyze.js';
import { emptyHistory, suggest, type TaskDigest, type WorkspaceHistory } from './suggestions.js';
import type { WorkspaceStore } from './store.js';
import type {
  ChainBlock,
  ChainVerification,
  FeedbackAction,
  SuggestionKind,
  SuggestionSet,
  WorkspaceIdentity,
} from './types.js';

/** What the service reads from the rest of the server. Whatever is missing is treated as empty. */
export interface WorkspaceSources {
  /** Every board task made for a folder, whatever application it belongs to. */
  tasks?: (root: string) => BoardTask[];
  lessons?: (root: string) => Lesson[];
  artifacts?: () => Promise<MnemoryArtifact[]>;
  memories?: () => Promise<MnemoryEntry[]>;
  /** The ready-made tasks of an application's profile. */
  presets?: (app?: string) => CatalogPreset[];
}

const clean = (text: string, max: number): string => String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim().slice(0, max);
const when = (iso: string | undefined, fallback: number): number => {
  const parsed = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
};

const digestOf = (task: BoardTask, now: number): TaskDigest => ({
  id: task.id,
  title: task.title,
  description: task.description,
  status: task.status,
  ...(task.note && { note: task.note }),
  at: when(task.finishedAt ?? task.updatedAt, now),
  createdAt: when(task.createdAt, now),
  files: task.result?.mutatedFiles ?? [],
  referenceArtifactIds: task.referenceArtifactIds ?? [],
});

export class WorkspaceService {
  /** The suggestions last offered per workspace and kind, so an unchanged list that is fetched again is not counted as offered again. */
  private readonly offered = new Map<string, string>();

  constructor(
    readonly store: WorkspaceStore,
    private readonly sources: WorkspaceSources = {},
    private readonly now: () => number = Date.now
  ) {}

  /** A person connected a folder (the server has already checked it may be): it gets its identity, or keeps the one it had, and the ledger says so. */
  connect(folder: { projectPath: string; projectName: string; isNodeProject?: boolean; hasGit?: boolean; entries?: number }): WorkspaceIdentity {
    const { identity } = this.store.open({ root: folder.projectPath, name: folder.projectName, connected: true });
    this.store.append(identity.id, 'workspace.connected', folder.projectName, {
      name: clean(folder.projectName, 120),
      entries: folder.entries ?? 0,
      node: folder.isNodeProject === true,
      git: folder.hasGit === true,
    });
    return this.store.require(identity.id);
  }

  /** The identity of a folder without anyone having connected it (the server's own workspace). Nothing is written to the ledger. */
  open(folder: { root: string; name: string }): WorkspaceIdentity {
    return this.store.open(folder).identity;
  }

  /** The workspace of a task's folder, when it has been seen. */
  private workspaceOf(task: BoardTask): WorkspaceIdentity | undefined {
    return task.workspaceRoot ? this.store.find(task.workspaceRoot) : undefined;
  }

  recordTaskCreated(task: BoardTask): void {
    const workspace = this.workspaceOf(task);
    if (!workspace) return;
    this.store.append(workspace.id, 'task.created', task.id, {
      title: clean(task.title, 120),
      origin: task.origin,
      createdBy: task.createdBy,
      assignee: task.assignee?.kind === 'agent' ? task.assignee.agentId : task.assignee ? 'team' : null,
      highImpact: task.highImpact,
      targetDirectory: task.targetDirectory,
      prompt: { sha256: createHash('sha256').update(task.description).digest('hex').slice(0, 16), preview: clean(task.description, 160) },
      ...(task.goalId && { goalId: task.goalId }),
    });
  }

  /** A run of a task ended or parked: what happened, and what it left behind (changed files, deliverables, memories). */
  async recordTaskSettled(task: BoardTask, event: { outcome: string; trigger: string; transient: boolean }): Promise<void> {
    const workspace = this.workspaceOf(task);
    if (!workspace) return;
    let memoryIds: string[] = [];
    try {
      memoryIds = ((await this.sources.memories?.()) ?? []).filter((m) => m.metadata?.taskId === task.id).map((m) => m.id).slice(0, 20);
    } catch {
      // The ledger never waits on, or fails for, a memory service that is away
    }
    const files = task.result?.mutatedFiles ?? [];
    this.store.append(workspace.id, 'task.settled', task.id, {
      title: clean(task.title, 120),
      outcome: event.outcome,
      status: task.status,
      trigger: event.trigger,
      transient: event.transient,
      files: { count: files.length, first: files.slice(0, 10) },
      artifactIds: task.artifactIds.slice(0, 20),
      memoryIds,
      costUsd: Math.round(task.costUsd * 10000) / 10000,
      tokens: task.totalTokens,
      ...(task.note && { note: clean(task.note, 200) }),
    });
  }

  /** What the workspace has been through: its tasks, lessons, deliverables and recorded decisions. */
  private async historyOf(workspace: WorkspaceIdentity): Promise<WorkspaceHistory> {
    const now = this.now();
    const history = emptyHistory();
    const tasks = this.sources.tasks?.(workspace.root) ?? [];
    history.tasks = tasks.map((t) => digestOf(t, now));

    const own = new Set(tasks.map((t) => t.id));
    history.lessons = (this.sources.lessons?.(workspace.root) ?? []).map((l) => ({ title: l.title, text: l.text, outcome: l.outcome, at: l.createdAt }));
    try {
      const linked = new Set(tasks.flatMap((t) => t.artifactIds));
      history.artifacts = ((await this.sources.artifacts?.()) ?? [])
        .filter((a) => linked.has(a.artifactId) || (a.taskId !== undefined && own.has(a.taskId)))
        .map((a) => ({ artifactId: a.artifactId, title: a.title, at: when(a.updatedAt ?? a.createdAt, now) }));
    } catch {
      // Without the artifact store the suggestions rest on the rest
    }
    try {
      const key = rootKey(workspace.root);
      history.memories = ((await this.sources.memories?.()) ?? [])
        .filter((m) => (typeof m.metadata?.workspaceRoot === 'string' && rootKey(m.metadata.workspaceRoot) === key) || (typeof m.metadata?.taskId === 'string' && own.has(m.metadata.taskId)))
        .map((m) => ({ content: m.content, category: m.category, at: when(m.updatedAt ?? m.createdAt, now) }));
    } catch {
      // Same: a memory service that is away is not an error here
    }
    return history;
  }

  async suggestions(id: string, kind: SuggestionKind, app?: string): Promise<SuggestionSet> {
    const workspace = this.store.require(id);
    const profile = await analyzeWorkspace(workspace.root);
    const history = await this.historyOf(workspace);
    const now = this.now();
    const feedback = [...this.store.feedback(id, 'prompts'), ...this.store.feedback(id, 'missions')];

    const { suggestions, companion } = suggest({ kind, profile, history, feedback, presets: this.sources.presets?.(app) ?? [], now });

    const signature = suggestions.map((s) => s.key).join('|');
    if (this.offered.get(`${id}:${kind}`) !== signature) {
      this.offered.set(`${id}:${kind}`, signature);
      this.store.noteShown(id, kind, suggestions);
    }
    return { workspace: { id, name: workspace.name }, kind, suggestions, companion, generatedAt: new Date(now).toISOString() };
  }

  /** A person picked a suggestion or turned it down. It is remembered for next time and written to the ledger. */
  feedback(id: string, input: { kind: unknown; key: unknown; action: unknown; category?: unknown; title?: unknown }): void {
    if (input.kind !== 'prompts' && input.kind !== 'missions') throw new ServiceError(400, 'kind must be "prompts" or "missions"');
    if (input.action !== 'used' && input.action !== 'dismissed') throw new ServiceError(400, 'action must be "used" or "dismissed"');
    if (typeof input.key !== 'string' || !input.key.trim() || input.key.length > 200) throw new ServiceError(400, 'key must be a text of 1 to 200 characters');
    const kind: SuggestionKind = input.kind;
    const action: FeedbackAction = input.action;
    const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : input.key.split(':')[0];
    this.store.record(id, kind, input.key, category, action);
    this.store.append(id, action === 'dismissed' ? 'suggestion.dismissed' : kind === 'prompts' ? 'prompt.used' : 'mission.used', input.key, {
      kind,
      category: clean(category, 80),
      ...(typeof input.title === 'string' && { title: clean(input.title, 120) }),
    });
    // The list changes now: the next request counts as a new offer
    this.offered.delete(`${id}:${kind}`);
  }

  chain(id: string, options: { limit?: number; before?: number } = {}): ChainBlock[] {
    return this.store.chain(id, options);
  }

  verify(id: string): ChainVerification {
    return this.store.verify(id);
  }
}
