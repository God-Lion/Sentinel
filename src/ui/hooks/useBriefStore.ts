import { create } from 'zustand';
import type { TaskBriefListing } from '../../core/board/types.js';
import { briefsByTask } from '../data/briefs.js';
import { BriefApi } from '../services/briefApi.js';

interface BriefStore {
  /** The briefs of the tasks still waiting, by task id. */
  byTask: Record<string, TaskBriefListing>;
  /** Null before the first answer; false when the server has quiet-hours work off, so the screen does not ask again. */
  available: boolean | null;
  refresh: () => Promise<void>;
}

export const useBriefStore = create<BriefStore>((set, get) => ({
  byTask: {},
  available: null,
  refresh: async () => {
    if (get().available === false) return;
    try {
      const { available, briefs } = await BriefApi.list();
      set({ available, byTask: briefsByTask(briefs) });
    } catch {
      // The board works without briefs: a backend that cannot be reached is the board's own error to show, not this one's
    }
  },
}));
