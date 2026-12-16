/**
 * API client bridge for the Living Entity subsystem.
 */
import { apiJson } from './apiClient.js';
import type { EntityVitals, Thought } from '../../core/entity/state.js';

export const EntityApi = {
  /** Fetch current biological & cognitive vitals */
  async getVitals(): Promise<EntityVitals> {
    const res = await apiJson<{ vitals: EntityVitals }>('/entity/vitals', undefined, 'GET');
    return res.vitals;
  },

  /** Fetch recent thoughts */
  async getThoughts(limit = 50, after?: string): Promise<Thought[]> {
    const query = new URLSearchParams();
    if (limit) query.set('limit', String(limit));
    if (after) query.set('after', after);
    const res = await apiJson<{ thoughts: Thought[] }>(`/entity/thoughts?${query.toString()}`, undefined, 'GET');
    return res.thoughts;
  },

  /** Trigger an autonomic routine (dream, patrol, reflect) */
  async triggerRoutine(name: 'dream' | 'patrol' | 'reflect' | 'ideate' | 'orient'): Promise<{ ok: boolean; vitals: EntityVitals }> {
    return await apiJson<{ ok: boolean; vitals: EntityVitals }>(`/entity/routine/${name}`, {}, 'POST');
  },

  /** Acknowledge earlier failures: the entity judges its health afresh. Nothing is deleted. */
  async reset(): Promise<{ ok: boolean; acknowledged: number; vitals: EntityVitals }> {
    return await apiJson<{ ok: boolean; acknowledged: number; vitals: EntityVitals }>('/entity/reset', {}, 'POST');
  },

  /** Inject an internal deliberate thought */
  async deliberate(text: string, tone?: string): Promise<Thought> {
    const res = await apiJson<{ thought: Thought }>('/entity/think', { text, tone }, 'POST');
    return res.thought;
  },
};
