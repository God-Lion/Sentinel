/**
 * The Task Board on the server: the tasks, and the calls that run, stop and decide them. A run itself is followed through
 * the initiative's own event stream (`AgentPipelineBridge.resumeEnterpriseInitiative`), which is how the pipeline view is fed.
 */
import type { AutopilotStatus, BoardGoal, BoardGoalEdit, BoardSettings, BoardSnapshot, BoardTask, BoardTaskEdit, NewBoardGoal, NewBoardTask, TriageFlag } from '../../core/board/types.js';
import type { ApprovalDiffSnapshot } from '../../core/execution/approval_diff.js';
import { apiJson } from './apiClient.js';

/** What `GET /board/tasks?since=` answers: the board, or that the client already has this revision. */
export type BoardPoll = BoardSnapshot | { revision: number; unchanged: true };

export const isUnchanged = (poll: BoardPoll): poll is { revision: number; unchanged: true } => 'unchanged' in poll && poll.unchanged === true;

const path = (id: string, action = ''): string => `/board/tasks/${encodeURIComponent(id)}${action}`;

export const BoardApi = {
  /** `since`: the revision the caller already has. */
  list: (since?: number): Promise<BoardPoll> => apiJson<BoardPoll>(`/board/tasks${since ? `?since=${since}` : ''}`, undefined, 'GET'),

  create: (task: NewBoardTask): Promise<BoardTask> => apiJson<BoardTask>('/board/tasks', task),

  /** Stops work the personal assistant handed to another profile. `taskId` is the delegation's, not a card id. */
  cancelDelegation: (taskId: string): Promise<{ cancelled: boolean; state: string }> => apiJson(`/board/delegations/${encodeURIComponent(taskId)}/cancel`, {}),

  update: async (id: string, edit: BoardTaskEdit): Promise<BoardTask> => (await apiJson<{ task: BoardTask }>(path(id), edit, 'PATCH')).task,

  remove: (id: string): Promise<{ deleted: string }> => apiJson(path(id), undefined, 'DELETE'),

  /** Starts the task. The run goes on in the background; the answer only says it began. */
  run: (id: string): Promise<{ initiativeId: string }> => apiJson(path(id, '/run'), {}),

  /** `CANCELLING`: winding down. `CANCELLED`: it was waiting for approval and is discarded. `UNKNOWN`: the server no longer held the run. */
  cancel: async (id: string): Promise<'CANCELLING' | 'CANCELLED' | 'UNKNOWN'> =>
    (await apiJson<{ status: 'CANCELLING' | 'CANCELLED' | 'UNKNOWN' }>(path(id, '/cancel'), {})).status,

  decide: (
    id: string,
    decision: { decision: 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED'; decidedBy?: string; justification?: string; guidance?: string }
  ): Promise<{ initiativeId: string }> => apiJson(path(id, '/decision'), decision),

  getTaskDiff: async (id: string): Promise<ApprovalDiffSnapshot | null> =>
    (await apiJson<{ taskId: string; diff: ApprovalDiffSnapshot | null }>(path(id, '/diff'), undefined, 'GET')).diff,

  /** One-time move of a board that was kept in the browser. */
  importTasks: (tasks: unknown[]): Promise<{ imported: number; skipped: number }> => apiJson('/board/import', { tasks }),

  settings: async (): Promise<BoardSettings> => (await apiJson<{ settings: BoardSettings }>('/board/settings', undefined, 'GET')).settings,

  /** Changes the settings (Autopilot's switch and the limits). The answer has the settings as they now are and how Autopilot stands. */
  saveSettings: (patch: Partial<BoardSettings>): Promise<{ settings: BoardSettings; autopilot: AutopilotStatus | null }> =>
    apiJson<{ settings: BoardSettings; autopilot: AutopilotStatus | null }>('/board/settings', patch, 'PUT'),

  /** Every limit back to its default. */
  resetSettings: (): Promise<{ settings: BoardSettings; autopilot: AutopilotStatus | null }> =>
    apiJson<{ settings: BoardSettings; autopilot: AutopilotStatus | null }>('/board/settings/reset', {}),

  /** Adds to today's budget only. */
  extendBudget: (amountUsd: number): Promise<{ settings: BoardSettings; autopilot: AutopilotStatus | null }> =>
    apiJson<{ settings: BoardSettings; autopilot: AutopilotStatus | null }>('/board/budget/extend', { amountUsd }),

  /** Counts today's spending from nothing. */
  resetSpending: (): Promise<{ settings: BoardSettings; autopilot: AutopilotStatus | null }> =>
    apiJson<{ settings: BoardSettings; autopilot: AutopilotStatus | null }>('/board/budget/reset', {}),

  createGoal: (goal: NewBoardGoal): Promise<BoardGoal> => apiJson<BoardGoal>('/board/goals', goal),

  updateGoal: async (id: string, edit: BoardGoalEdit): Promise<BoardGoal> => (await apiJson<{ goal: BoardGoal }>(`/board/goals/${encodeURIComponent(id)}`, edit, 'PATCH')).goal,

  removeGoal: (id: string): Promise<{ deleted: string }> => apiJson(`/board/goals/${encodeURIComponent(id)}`, undefined, 'DELETE'),

  /** Asks for the goal's next step now. The planner may take a while: the answer is the goal as it then stands. */
  planGoal: async (id: string): Promise<BoardGoal> => (await apiJson<{ goal: BoardGoal }>(`/board/goals/${encodeURIComponent(id)}/plan`, {})).goal,

  /** Backlog ideas the board suggests putting away, with the reason. It only suggests: `archive` acts. */
  triage: async (): Promise<TriageFlag[]> => (await apiJson<{ flags: TriageFlag[] }>('/board/triage', undefined, 'GET')).flags,

  archive: async (id: string, reason?: string): Promise<BoardTask> => (await apiJson<{ task: BoardTask }>(path(id, '/archive'), { reason })).task,

  restore: async (id: string): Promise<BoardTask> => (await apiJson<{ task: BoardTask }>(path(id, '/restore'), {})).task,

  /** "Keep it": the suggestion is not made again unless the task is edited. */
  dismissTriage: (id: string): Promise<{ dismissed: string }> => apiJson(path(id, '/dismiss-triage'), {}),

  /** How Autopilot stands. */
  autopilot: async (): Promise<AutopilotStatus | null> => (await apiJson<{ autopilot: AutopilotStatus | null }>('/board/autopilot', undefined, 'GET')).autopilot,
};
