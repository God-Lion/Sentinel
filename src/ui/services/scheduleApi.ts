/**
 * The schedules' side of the backend: the list the Schedules screen shows, and creating, editing, running and deleting
 * one. A schedule is for a profile; a new one is made for the profile in use (the client names it on every request).
 */
import type { ScheduleView } from '../../core/scheduler/scheduler.js';
import type { ScheduleSpec } from '../../core/scheduler/spec.js';
import type { CatchUpPolicy, OverlapPolicy } from '../../core/scheduler/store.js';
import { useScheduleStore } from '../hooks/useScheduleStore.js';
import { ApiError, apiFetch, apiJson, errorMessage } from './apiClient.js';

export interface ScheduleInput {
  name: string;
  schedule: ScheduleSpec;
  initiative: Record<string, unknown>;
  overlap?: OverlapPolicy;
  catchUp?: CatchUpPolicy;
  maxRuns?: number | null;
  enabled?: boolean;
}

interface ScheduleList {
  schedules: ScheduleView[];
  active: boolean;
  zone: string;
}

const path = (id: string) => `/schedules/${encodeURIComponent(id)}`;

export const ScheduleBridge = {
  /** Loads the list. A server with scheduling off (404) is a state, not an error. Never throws; a failure is recorded in the store. */
  async load(): Promise<void> {
    const store = useScheduleStore.getState();
    if (store.status === 'idle') store.setStatus('loading');
    try {
      const list = await apiJson<ScheduleList>('/schedules', undefined, 'GET');
      useScheduleStore.getState().setList(list.schedules, list.active, list.zone);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) useScheduleStore.getState().setStatus('off');
      else useScheduleStore.getState().setStatus(useScheduleStore.getState().schedules.length ? 'ready' : 'error', errorMessage(err));
    }
  },

  /** Throws `ApiError` with the server's reason when the schedule is refused. */
  async create(input: ScheduleInput): Promise<ScheduleView> {
    const created = await apiJson<ScheduleView>('/schedules', input);
    useScheduleStore.getState().put(created);
    return created;
  },

  async update(id: string, patch: Partial<ScheduleInput>): Promise<ScheduleView> {
    const updated = await apiJson<ScheduleView>(path(id), patch, 'PATCH');
    useScheduleStore.getState().put(updated);
    return updated;
  },

  async remove(id: string): Promise<void> {
    await apiJson(path(id), undefined, 'DELETE');
    useScheduleStore.getState().drop(id);
  },

  /** Fires the schedule now. The run goes on in the server; the list shows it as it progresses. */
  async runNow(id: string): Promise<{ initiativeId: string }> {
    const started = await apiJson<{ initiativeId: string }>(`${path(id)}/run`, {});
    await ScheduleBridge.load();
    return started;
  },

  /** One schedule with its recent firings. */
  async get(id: string): Promise<ScheduleView> {
    const view = await apiJson<ScheduleView>(path(id), undefined, 'GET');
    useScheduleStore.getState().put(view);
    return view;
  },

  /**
   * The approval decision on a firing that stopped at the gate. The server carries on with the run on its own, so the
   * answer is not followed to its end; the list shows the outcome when it is known.
   */
  async decide(initiativeId: string, decision: 'APPROVED' | 'REJECTED', justification: string, decidedBy: string = 'Human Reviewer'): Promise<void> {
    const res = await apiFetch(`/initiatives/${encodeURIComponent(initiativeId)}/decision`, {
      decision,
      decidedBy,
      ...(justification.trim() && { justification: justification.trim() }),
    });
    await res.body?.cancel().catch(() => {});
    await ScheduleBridge.load();
  },
};
