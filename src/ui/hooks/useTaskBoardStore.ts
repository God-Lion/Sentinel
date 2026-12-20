import { create } from 'zustand';
import type { Initiative, ReviewerDecision } from '../../core/app/schemas.js';
import type { Assignee, AutopilotStatus, BoardGoal, BoardGoalEdit, BoardSettings, BoardTask, NewBoardGoal, NewBoardTask, TaskResult, TaskStatus } from '../../core/board/types.js';
import { AgentPipelineBridge } from '../services/agentPipelineBridge.js';
import { ApiError, errorMessage, getActiveProfile } from '../services/apiClient.js';
import { BoardApi, isUnchanged } from '../services/boardApi.js';
import { useAgentPipelineStore } from './useAgentPipelineStore.js';

export type { Assignee, BoardGoal, BoardTask, TaskResult, TaskStatus };

export interface NewTaskInput {
  /** The profile the task is for; absent lets the personal assistant place it. */
  app?: string;
  prompt: string;
  /** Defaults to the first line of the prompt. */
  title?: string;
  highImpact?: boolean;
  autonomous?: boolean;
  targetDirectory?: string;
  budgetUsd?: number;
  verificationCommands?: string[];
  requireChanges?: boolean;
  referenceArtifactIds?: string[];
  assignee?: Assignee | null;
  priority?: number;
  /** Where the task is put: Backlog (an idea nobody has taken) or To Do (assigned and ready). Defaults to To Do when it has an assignee. */
  status?: 'backlog' | 'todo';
}

export interface TaskEdit {
  title?: string;
  description?: string;
  highImpact?: boolean;
  autonomous?: boolean;
  targetDirectory?: string;
  budgetUsd?: number;
  referenceArtifactIds?: string[];
  assignee?: Assignee | null;
  priority?: number;
}

/** What the browser saw of a run it followed live: the steps the pipeline view named, and the activity it logged. */
type LiveDetail = Pick<TaskResult, 'steps' | 'activity'>;

interface TaskBoardStore {
  /** The tasks of the active profile, as the server has them. */
  tasks: BoardTask[];
  /** The standing goals of the active profile. */
  goals: BoardGoal[];
  /** Work the personal assistant handed to other profiles (its board only). Not board tasks: the board never runs, follows or counts them. */
  delegated: BoardTask[];
  /** Stops a delegation (`taskId` is `external.taskId`). */
  cancelDelegation: (taskId: string) => Promise<void>;
  /** How many tasks each other profile holds (empty when none do), so an empty board can say where the work is. */
  elsewhere: Record<string, number>;
  /** Set when the personal assistant could not tell which profile a new task is for: the question, the likely profiles, and the task to make once one is chosen. */
  placement: { question: string; candidates: string[]; input: NewTaskInput } | null;
  /** Makes the task that was waiting for a profile on `app`. Resolves with its id, or an empty string. */
  choosePlacement: (app: string) => Promise<string>;
  dismissPlacement: () => void;
  /** `all` when the board holds every profile's tasks (the personal assistant's), so each card says which profile it is on. */
  scope: 'all' | 'profile';
  /** The id of the new goal, or an empty string when it could not be made (the reason is in `error`). */
  addGoal: (goal: NewBoardGoal) => Promise<string>;
  /** Edits a goal, or pauses or resumes it (`status`). */
  updateGoal: (id: string, edit: BoardGoalEdit) => Promise<void>;
  removeGoal: (id: string) => Promise<void>;
  /** Asks for the goal's next step now, whether or not Autopilot is on. Resolves when the planner has answered. */
  planGoal: (id: string) => Promise<void>;
  /** Changes when anything on the server's board does. */
  revision: number;
  /** `idle` before the first answer. */
  syncState: 'idle' | 'ready' | 'error';
  /** Why the board could not be read or changed, for the screen to show. */
  error: string | null;
  clearError: () => void;
  /** How Autopilot stands, as the server last said. Null until it has. */
  autopilot: AutopilotStatus | null;
  /** The limits and switches, as the server last said. Null until it has. */
  settings: BoardSettings | null;
  /** Reads how Autopilot stands. Quiet when it cannot: the board's own read already reports a server that is down. */
  refreshAutopilot: () => Promise<void>;
  /** Reads the settings from the server. */
  loadSettings: () => Promise<void>;
  /** Changes Autopilot's switch or a limit. The reason is in `error` when the server refuses. */
  saveSettings: (patch: Partial<BoardSettings>) => Promise<void>;
  /** Puts every limit back to its default. */
  resetSettings: () => Promise<void>;
  /** Adds to today's budget only; it is back to the setting tomorrow. */
  extendBudget: (amountUsd: number) => Promise<void>;
  /** Counts today's spending from nothing. */
  resetSpending: () => Promise<void>;
  /** Task whose details drawer is open. */
  openTaskId: string | null;
  openTask: (id: string | null) => void;
  /** Task waiting on the approval decision dialog. */
  reviewTaskId: string | null;
  reviewTask: (id: string | null) => void;
  /** Task briefly highlighted/scrolled to on the board (e.g. from clicking the top-bar Active Agent pill). */
  focusedTaskId: string | null;
  focusTask: (id: string | null) => void;

  /** Reads the board from the server (only what changed, unless `force`) and follows any run nobody here is following. */
  refresh: (force?: boolean) => Promise<void>;
  /** Keeps the board current while something is mounted. Returns the function that stops it. */
  startSync: () => () => void;
  /** Resolves with the new task's id, or an empty string when it could not be made (the reason is in `error`). */
  addTask: (input: NewTaskInput) => Promise<string>;
  /** Edits a task that is not running. */
  updateTask: (id: string, edit: TaskEdit) => Promise<void>;
  removeTask: (id: string) => Promise<void>;
  /** Moves a task between Backlog and To Do. A task moved to To Do with no assignee goes to the team. */
  moveTask: (id: string, status: 'backlog' | 'todo', assignee?: Assignee | null) => Promise<void>;
  /** Puts a finished, failed or stopped task back in the Backlog. */
  requeueTask: (id: string) => Promise<void>;
  /** Starts the task and resolves when its run ends or parks at the gate. */
  runTask: (id: string) => Promise<void>;
  /**
   * Re-attaches to every task the server says is running, after a page reload. The server keeps executing a run when the
   * page goes away, so this picks the run back up in the pipeline view.
   */
  resumeRunningTasks: () => Promise<void>;
  /** Stops a running task, or discards one waiting at the gate. The server puts the card back and reverts what the run changed. */
  cancelTask: (id: string) => Promise<void>;
  decideTask: (id: string, decision: 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED', justification: string, guidance?: string) => Promise<void>;
}

const now = () => new Date().toISOString();

/** Where the board lived before it moved to the server. */
export const LEGACY_BOARD_KEY = 'studio-task-board';
const POLL_IDLE_MS = 3000;
const POLL_RUNNING_MS = 1000;
/** How long a followed run waits for the server to record how it ended: up to `SETTLE_ATTEMPTS` reads, `SETTLE_WAIT_MS` apart. */
const SETTLE_ATTEMPTS = 60;
const SETTLE_WAIT_MS = 100;

/** The initiative a task runs as, in the shape the pipeline view needs to follow the run. */
function toInitiative(task: BoardTask): Initiative {
  return {
    initiativeId: task.id,
    title: task.title,
    description: task.description,
    requestedBy: 'Studio Orchestrator Operator',
    isHighImpact: task.highImpact,
    ...(task.autonomous && !task.highImpact && { autonomousDelegation: true }),
    allocatedBudgetUsd: task.budgetUsd,
    targetDirectory: task.targetDirectory,
    workspaceRoot: task.workspaceRoot,
    ...(task.verificationCommands?.length && { verificationCommands: task.verificationCommands }),
    ...(task.requireChanges && { requireChanges: true }),
    ...(task.referenceArtifactIds?.length && { referenceArtifactIds: task.referenceArtifactIds }),
  };
}

/** A card whose run this browser followed live shows the steps the pipeline view named, which are friendlier than the server's. */
const withLive = (tasks: BoardTask[], live: Record<string, LiveDetail>): BoardTask[] =>
  tasks.map((t) => (live[t.id] && t.result ? { ...t, result: { ...t.result, steps: live[t.id].steps, activity: live[t.id].activity } } : t));

/** Moves a board kept in the browser (before it was kept on the server) over, once, and sets the old copy aside as a backup. */
async function importLegacyBoard(): Promise<void> {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(LEGACY_BOARD_KEY);
    if (!raw) return;
    const tasks = (JSON.parse(raw) as { state?: { tasks?: unknown[] } })?.state?.tasks;
    if (Array.isArray(tasks) && tasks.length > 0) await BoardApi.importTasks(tasks);
    localStorage.setItem(`${LEGACY_BOARD_KEY}.migrated`, raw);
    localStorage.removeItem(LEGACY_BOARD_KEY);
  } catch {
    // The old copy stays where it is and the import is tried again next time
  }
}

export const useTaskBoardStore = create<TaskBoardStore>()((set, get) => {
  /** Runs this browser is following, so a run is followed once however many times the board is read. */
  const following = new Map<string, Promise<void>>();
  const liveDetail: Record<string, LiveDetail> = {};
  /** Orders reads: an answer that arrives after a newer one was applied is dropped, so the board never goes back in time. */
  let requested = 0;
  let applied = 0;
  let lastProfile: string | null | undefined;

  const fail = (err: unknown) => {
    set({ error: errorMessage(err) });
    useAgentPipelineStore.getState().addLog('error', `Board: ${errorMessage(err)}`, 'Orchestrator');
  };

  /** Runs a change to the board; a refusal is shown, and the board is read again so the screen matches the server. */
  const attempt = async <T>(change: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await change();
    } catch (err) {
      fail(err);
      await get().refresh(true);
      return undefined;
    }
  };

  /** Feeds a run's events into the pipeline view until it ends, then reads the board: the server decided how it ended. */
  const follow = (task: BoardTask, decision?: ReviewerDecision): Promise<void> => {
    const existing = following.get(task.id);
    if (existing) return existing;

    const run = (async () => {
      // The pipeline's steps come from the catalog. A page that has just loaded (and is following a run it did not start)
      // gets here before the catalog has, and a run replayed against no steps cannot be shown in them.
      await AgentPipelineBridge.loadCatalog();
      const pipeline = useAgentPipelineStore.getState();
      pipeline.resetDagNodes();
      delete liveDetail[task.id];
      const seenLogIds = new Set(useAgentPipelineStore.getState().logs.map((l) => l.id));
      try {
        try {
          await AgentPipelineBridge.resumeEnterpriseInitiative(toInitiative(task), decision);
        } catch {
          // How it ended (stopped, failed, lost in a restart) is the server's to say: the board is read below
        }
        const after = useAgentPipelineStore.getState();
        liveDetail[task.id] = {
          steps: after.dagNodes.map(({ id, name, stage, status, outputSummary }) => ({ id, name, stage, status, outputSummary })),
          // Logs are stored newest-first; the run's own entries are the ones we hadn't seen before it started.
          activity: after.logs
            .filter((l) => !seenLogIds.has(l.id))
            .reverse()
            .map(({ id, timestamp, level, component, message }) => ({ id, timestamp, level, component, message })),
        };
        // The stream ends a moment before the server has written how the run ended; wait for that, so the card is never
        // read as still running and followed a second time
        for (let i = 0; i < SETTLE_ATTEMPTS; i++) {
          await get().refresh(true);
          if (get().tasks.find((t) => t.id === task.id)?.status !== 'running') break;
          await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
        }
      } finally {
        following.delete(task.id);
      }
    })();
    following.set(task.id, run);
    return run;
  };

  /**
   * A page that has just loaded starts with nothing running, so the header would show no activity until a run's stream
   * attaches (which waits for the catalog). The board already says what the server is doing: a run in progress, or one
   * parked at the approval gate (no stream to attach to there). Only an idle view is filled in; a run this page follows
   * sets its own state.
   */
  const adoptBoardState = (tasks: BoardTask[]) => {
    const pipeline = useAgentPipelineStore.getState();
    if (pipeline.executionState !== 'idle') return;
    const running = tasks.find((t) => t.status === 'running');
    const task = running ?? tasks.find((t) => t.status === 'awaiting_approval');
    if (!task) return;
    pipeline.setExecutionState(running ? 'running' : 'paused_approval');
    pipeline.setActiveInitiative(toInitiative(task));
  };

  const attachRunning = (tasks: BoardTask[]) => {
    for (const task of tasks) if (task.status === 'running' && !following.has(task.id)) void follow(task);
  };

  return {
    tasks: [],
    goals: [],
    delegated: [],
    cancelDelegation: async (taskId) => {
      if (await attempt(() => BoardApi.cancelDelegation(taskId))) await get().refresh(true);
    },
    elsewhere: {},
    scope: 'profile',
    placement: null,
    choosePlacement: async (app) => {
      const waiting = get().placement;
      if (!waiting) return '';
      set({ placement: null });
      return get().addTask({ ...waiting.input, app });
    },
    dismissPlacement: () => set({ placement: null }),
    revision: 0,
    syncState: 'idle',
    error: null,
    clearError: () => set({ error: null }),
    autopilot: null,
    settings: null,
    refreshAutopilot: async () => {
      try {
        set({ autopilot: await BoardApi.autopilot() });
      } catch {
        // The board's own read says when the server is not there
      }
    },
    loadSettings: async () => {
      try {
        set({ settings: await BoardApi.settings() });
      } catch (err) {
        fail(err);
      }
    },
    saveSettings: async (patch) => {
      const saved = await attempt(() => BoardApi.saveSettings(patch));
      if (saved) set({ settings: saved.settings, autopilot: saved.autopilot });
    },
    resetSettings: async () => {
      const saved = await attempt(() => BoardApi.resetSettings());
      if (saved) set({ settings: saved.settings, autopilot: saved.autopilot });
    },
    extendBudget: async (amountUsd) => {
      const saved = await attempt(() => BoardApi.extendBudget(amountUsd));
      if (saved) set({ settings: saved.settings, autopilot: saved.autopilot });
    },
    resetSpending: async () => {
      const saved = await attempt(() => BoardApi.resetSpending());
      if (saved) set({ settings: saved.settings, autopilot: saved.autopilot });
    },
    openTaskId: null,
    openTask: (openTaskId) => set({ openTaskId }),
    reviewTaskId: null,
    reviewTask: (reviewTaskId) => set({ reviewTaskId }),
    focusedTaskId: null,
    focusTask: (focusedTaskId) => set({ focusedTaskId }),

    refresh: async (force = false) => {
      const profile = getActiveProfile();
      // Another profile has another board: its answer is never "unchanged"
      const since = force || profile !== lastProfile ? 0 : get().revision;
      const mine = ++requested;
      try {
        const poll = await BoardApi.list(since || undefined);
        if (mine < applied) return;
        applied = mine;
        lastProfile = profile;
        if (isUnchanged(poll)) {
          if (get().syncState !== 'ready') set({ syncState: 'ready' });
          return;
        }
        // Delegations are cards of work running in another profile: kept apart, so nothing here follows or counts them as a board run
        const own = poll.tasks.filter((t) => !t.external);
        set({ delegated: poll.tasks.filter((t) => t.external), tasks: withLive(own, liveDetail), goals: poll.goals ?? [], elsewhere: poll.elsewhere ?? {}, scope: poll.scope === 'all' ? 'all' : 'profile', revision: poll.revision, syncState: 'ready' });
        // A run nobody here follows (the page was reloaded, or another tab or Autopilot started it) is picked up
        adoptBoardState(own);
        attachRunning(own);
      } catch (err) {
        if (mine < applied) return;
        set({ syncState: 'error', error: err instanceof ApiError && err.status === 404 ? 'The server keeps no board (PIPELINE_BOARD_DB=off), so tasks cannot be saved.' : errorMessage(err) });
      }
    },

    startSync: () => {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = async () => {
        if (stopped) return;
        await get().refresh();
        if (get().syncState === 'ready') await get().refreshAutopilot();
        if (stopped) return;
        timer = setTimeout(() => void tick(), get().tasks.some((t) => t.status === 'running') ? POLL_RUNNING_MS : POLL_IDLE_MS);
      };
      // Re-hydrate immediately when returning to the tab, refocusing the window, or recovering from a network drop
      const resync = () => {
        if (stopped) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        void get().refresh(true);
      };
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resync);
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', resync);
        window.addEventListener('online', resync);
      }
      // Once the old copy has been moved over its key is gone, so this is a single read from then on
      void importLegacyBoard().then(tick);
      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', resync);
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', resync);
          window.removeEventListener('online', resync);
        }
      };
    },

    addTask: async (input) => {
      const body: NewBoardTask = {
        ...(input.app && { app: input.app }),
        description: input.prompt.trim(),
        ...(input.title?.trim() && { title: input.title.trim() }),
        highImpact: input.highImpact ?? false,
        autonomous: !!input.autonomous && !input.highImpact,
        targetDirectory: input.targetDirectory ?? 'src',
        budgetUsd: input.budgetUsd ?? 25000,
        ...(input.verificationCommands?.length && { verificationCommands: input.verificationCommands }),
        ...(input.requireChanges !== undefined && { requireChanges: input.requireChanges }),
        ...(input.referenceArtifactIds?.length && { referenceArtifactIds: [...new Set(input.referenceArtifactIds)] }),
        ...(input.assignee !== undefined && { assignee: input.assignee }),
        ...(input.priority !== undefined && { priority: input.priority }),
        ...(input.status && { status: input.status }),
        workspaceRoot: useAgentPipelineStore.getState().connectedProjectFolder || undefined,
      };
      // The personal assistant may not know which profile this is for: it asks, and the screen offers the choice
      const created = await attempt(async () => {
        try {
          return await BoardApi.create(body);
        } catch (err) {
          const candidates = err instanceof ApiError && err.status === 409 ? err.details?.candidates : undefined;
          if (err instanceof ApiError && err.details?.needsProfile === true && Array.isArray(candidates)) {
            set({ placement: { question: err.message, candidates: candidates.map(String), input } });
            return undefined;
          }
          throw err;
        }
      });
      if (!created) return '';
      await get().refresh(true);
      return created.id;
    },

    addGoal: async (goal) => {
      const created = await attempt(() => BoardApi.createGoal({ workspaceRoot: useAgentPipelineStore.getState().connectedProjectFolder || undefined, ...goal }));
      if (!created) return '';
      await get().refresh(true);
      return created.id;
    },

    updateGoal: async (id, edit) => {
      if (await attempt(() => BoardApi.updateGoal(id, edit))) await get().refresh(true);
    },

    removeGoal: async (id) => {
      if ((await attempt(() => BoardApi.removeGoal(id))) !== undefined) await get().refresh(true);
    },

    planGoal: async (id) => {
      if (await attempt(() => BoardApi.planGoal(id))) await get().refresh(true);
    },

    updateTask: async (id, edit) => {
      if (get().tasks.find((t) => t.id === id)?.status === 'running') return;
      const clean: TaskEdit = { ...edit };
      if (clean.title !== undefined) clean.title = clean.title.trim();
      if (clean.description !== undefined) clean.description = clean.description.trim();
      if (!clean.title) delete clean.title;
      if (!clean.description) delete clean.description;
      if (clean.referenceArtifactIds) clean.referenceArtifactIds = [...new Set(clean.referenceArtifactIds)];
      if (await attempt(() => BoardApi.update(id, clean))) await get().refresh(true);
    },

    removeTask: async (id) => {
      if ((await attempt(() => BoardApi.remove(id))) !== undefined) await get().refresh(true);
    },

    moveTask: async (id, status, assignee) => {
      if (await attempt(() => BoardApi.update(id, { status, ...(assignee !== undefined && { assignee }) }))) await get().refresh(true);
    },

    requeueTask: (id) => get().moveTask(id, 'backlog'),

    runTask: async (id) => {
      const task = get().tasks.find((t) => t.id === id);
      if (!task) return;
      await attempt(async () => {
        // The run goes where the operator is working now
        const folder = useAgentPipelineStore.getState().connectedProjectFolder || '';
        if ((task.workspaceRoot ?? '') !== folder) await BoardApi.update(id, { workspaceRoot: folder });
        await BoardApi.run(id);
        const running = follow({ ...task, workspaceRoot: folder || undefined, status: 'running', startedAt: now() });
        await get().refresh(true);
        await running;
      });
    },

    resumeRunningTasks: async () => {
      await get().refresh(true);
      // One run at a time shares the pipeline view
      for (const task of get().tasks.filter((t) => t.status === 'running')) await follow(task);
    },

    cancelTask: async (id) => {
      const taskStatus = get().tasks.find((t) => t.id === id)?.status;
      if (taskStatus !== 'running' && taskStatus !== 'awaiting_approval') return;
      const pipeline = useAgentPipelineStore.getState();
      pipeline.addLog('warn', `Stopping task ${id}...`, 'Orchestrator');
      const outcome = await attempt(() => BoardApi.cancel(id));
      if (outcome && outcome !== 'CANCELLING') {
        // Nothing is following a run that was discarded or no longer exists, so nothing else will say it stopped
        useAgentPipelineStore.getState().failRunningNodes('Stopped by you');
        useAgentPipelineStore.getState().setExecutionState('idle');
      }
      await get().refresh(true);
    },

    decideTask: async (id, decision, justification, guidance) => {
      const task = get().tasks.find((t) => t.id === id);
      if (!task) return;
      const role = task.approverRole || 'Human Reviewer';
      const verdict: ReviewerDecision = { initiativeId: id, decision, decidedBy: `${role} (Verified)`, justification, ...(guidance && { guidance }), timestamp: now() };
      await attempt(async () => {
        await BoardApi.decide(id, { decision, decidedBy: verdict.decidedBy, justification, ...(guidance && { guidance }) });
        const running = follow({ ...task, status: 'running', startedAt: now() }, verdict);
        await get().refresh(true);
        await running;
      });
    },
  };
});
