import type { AgentTaskView, BoardLauncher } from './contracts.js';
import { checkCreate, DraftError, sanitizeDraft, type DraftRecord, type TaskDraft } from './guards.js';
import { newTaskId } from './helpers.js';
import type { BoardStore } from './store.js';
import type { TaskRecord } from './store_types.js';

export interface BoardProposalDeps {
  store: BoardStore;
  launcher: BoardLauncher;
  proposals: Map<string, DraftRecord[]>;
  clock: () => number;
  log: (level: 'info' | 'warn', message: string) => void;
  notifyQueueChanged: () => void;
}

export function proposeBoardTask(
  deps: BoardProposalDeps,
  initiativeId: string,
  draft: TaskDraft,
  by: string
): { queued: true; assignedTo: string } | { queued: false; reason: string } {
  const refuse = (reason: string) => ({ queued: false as const, reason });
  const parent = deps.store.get(initiativeId);
  if (!parent || parent.status !== 'running') {
    return refuse('This run is not a task on the board, so it cannot add tasks to it.');
  }

  let record: DraftRecord;
  try {
    const app = draft.app?.trim() || parent.app;
    let assignable: string[];
    try {
      assignable = deps.launcher.assignableAgents(app);
    } catch {
      return refuse(`"${app}" is not a known profile.`);
    }
    record = sanitizeDraft(draft, {
      app,
      parent,
      assignable,
      origin: 'agent',
      createdBy: `agent:${by}`,
      createdByRunId: null,
    });
  } catch (err) {
    if (err instanceof DraftError) return refuse(err.message);
    throw err;
  }

  const held = deps.proposals.get(initiativeId) ?? [];
  if (held.some((h) => h.fingerprint === record.fingerprint)) {
    return refuse('You already asked for this task in this run.');
  }
  const reason = checkCreate({
    settings: deps.store.settings(),
    parent,
    askedThisRun: held.length,
    treeSpentUsd: deps.store.spentByTree(parent.rootTaskId),
    openAgentTasks: deps.store.openAgentTasks(record.app) + held.length,
    duplicate: deps.store.findDuplicate(record.app, record.fingerprint!, parent.rootTaskId),
  });
  if (reason) return refuse(reason);

  deps.proposals.set(initiativeId, [...held, record]);
  const assignedTo =
    record.assignee === null
      ? 'nobody yet (Backlog)'
      : record.assignee.kind === 'team'
        ? 'the studio team'
        : record.assignee.agentId;
  return { queued: true, assignedTo };
}

export function listBoardTasksForAgent(
  store: BoardStore,
  initiativeId: string,
  limit = 50
): { tree: AgentTaskView[]; ready: AgentTaskView[] } | undefined {
  const parent = store.get(initiativeId);
  if (!parent) return undefined;
  const view = (t: TaskRecord): AgentTaskView => ({
    id: t.id,
    title: t.title,
    status: t.status,
    assignee: t.assignee === null ? null : t.assignee.kind === 'team' ? 'team' : t.assignee.agentId,
    depth: t.depth,
    parent: t.parentTaskId,
    origin: t.origin,
  });
  return {
    tree: store.tree(parent.rootTaskId).slice(0, limit).map(view),
    ready: store.nextTodo(parent.app).slice(0, limit).map(view),
  };
}

export function flushBoardProposals(
  deps: BoardProposalDeps,
  parentId: string,
  runId: number,
  keep: boolean
): void {
  const held = deps.proposals.get(parentId);
  deps.proposals.delete(parentId);
  if (!held?.length || !keep) return;
  const parent = deps.store.get(parentId);
  if (!parent) return;
  const settings = deps.store.settings();
  let created = 0;
  for (const draft of held) {
    const reason = checkCreate({
      settings,
      parent,
      askedThisRun: created,
      treeSpentUsd: deps.store.spentByTree(parent.rootTaskId),
      openAgentTasks: deps.store.openAgentTasks(draft.app),
      duplicate: deps.store.findDuplicate(draft.app, draft.fingerprint!, parent.rootTaskId),
    });
    if (reason) {
      deps.log('warn', `a task asked for by '${parent.title}' (${parent.id}) was not added: ${reason}`);
      continue;
    }
    deps.store.insert({ ...draft, id: newTaskId(), createdByRunId: runId }, deps.clock());
    created++;
  }
  if (created > 0) {
    deps.log('info', `'${parent.title}' (${parent.id}) added ${created} task(s) to the board`);
    deps.notifyQueueChanged();
  }
}
