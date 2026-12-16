/**
 * The briefs the local models prepared for backlog tasks while the system was quiet (`GET /api/idle-work/briefs`).
 */
import type { TaskBriefListing } from '../../core/board/types.js';
import { ApiError, apiJson } from './apiClient.js';

/** `available` is false when the server has quiet-hours work turned off (it answers 404): nothing to show, and nothing wrong. */
export interface BriefsAnswer {
  available: boolean;
  briefs: TaskBriefListing[];
}

export const BriefApi = {
  async list(): Promise<BriefsAnswer> {
    try {
      const { briefs } = await apiJson<{ briefs: TaskBriefListing[] }>('/idle-work/briefs', undefined, 'GET');
      return { available: true, briefs };
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return { available: false, briefs: [] };
      throw err;
    }
  },
};
