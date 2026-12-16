import { create } from 'zustand';
import type { ScheduleView } from '../../core/scheduler/scheduler.js';

/**
 * `off`: the server has scheduling turned off (it answers 404), which is a setting, not a fault.
 */
export type ScheduleStatus = 'idle' | 'loading' | 'ready' | 'off' | 'error';

interface ScheduleStore {
  schedules: ScheduleView[];
  status: ScheduleStatus;
  error: string | null;
  /** False when another server sharing the schedule file is the one firing them. */
  active: boolean;
  /** The time zone of the machine the server runs on. */
  serverZone: string;
  setStatus: (status: ScheduleStatus, error?: string | null) => void;
  setList: (schedules: ScheduleView[], active: boolean, serverZone: string) => void;
  /** Replaces one schedule in the list (after an edit or a run) without waiting for the next refresh. */
  put: (schedule: ScheduleView) => void;
  drop: (id: string) => void;
}

export const useScheduleStore = create<ScheduleStore>()((set) => ({
  schedules: [],
  status: 'idle',
  error: null,
  active: true,
  serverZone: '',
  setStatus: (status, error = null) => set({ status, error }),
  // The list does not carry history; keep what an open card already loaded so it does not flicker on every refresh
  setList: (schedules, active, serverZone) =>
    set((s) => ({
      schedules: schedules.map((next) => {
        const history = s.schedules.find((x) => x.id === next.id)?.history;
        return history && !next.history ? { ...next, history } : next;
      }),
      active,
      serverZone,
      status: 'ready',
      error: null,
    })),
  put: (schedule) =>
    set((s) => ({
      schedules: s.schedules.some((x) => x.id === schedule.id) ? s.schedules.map((x) => (x.id === schedule.id ? schedule : x)) : [...s.schedules, schedule],
    })),
  drop: (id) => set((s) => ({ schedules: s.schedules.filter((x) => x.id !== id) })),
}));

/** Schedules with a firing in progress or waiting for a decision: the list is refreshed more often while there are any. */
export const hasLiveFiring = (schedules: readonly ScheduleView[]): boolean =>
  schedules.some((s) => s.lastStatus === 'running' || s.lastStatus === 'suspended');
