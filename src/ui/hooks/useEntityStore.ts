/**
 * Zustand Store for the Living Entity Vitals & Internal Monologue.
 */
import { create } from 'zustand';
import type { EntityVitals, Thought } from '../../core/entity/state.js';
import { EntityApi } from '../services/entityApi.js';
import { apiUrl, errorMessage } from '../services/apiClient.js';

export interface EntityStoreState {
  vitals: EntityVitals | null;
  thoughts: Thought[];
  loading: boolean;
  streaming: boolean;
  error: string | null;
  activeRoutine: string | null;

  fetchVitals: () => Promise<void>;
  fetchThoughts: () => Promise<void>;
  triggerRoutine: (name: 'dream' | 'patrol' | 'reflect' | 'ideate' | 'orient') => Promise<void>;
  reset: () => Promise<void>;
  deliberate: (text: string) => Promise<void>;
  startStreaming: () => () => void;
}

export const useEntityStore = create<EntityStoreState>((set, get) => ({
  vitals: null,
  thoughts: [],
  loading: false,
  streaming: false,
  error: null,
  activeRoutine: null,

  fetchVitals: async () => {
    try {
      const vitals = await EntityApi.getVitals();
      set({ vitals, error: null });
    } catch (err) {
      set({ error: errorMessage(err) });
    }
  },

  fetchThoughts: async () => {
    try {
      const thoughts = await EntityApi.getThoughts(60);
      set({ thoughts, error: null });
    } catch (err) {
      set({ error: errorMessage(err) });
    }
  },

  triggerRoutine: async (name) => {
    set({ activeRoutine: name });
    try {
      const res = await EntityApi.triggerRoutine(name);
      set({ vitals: res.vitals, activeRoutine: null, error: null });
      await get().fetchThoughts();
    } catch (err) {
      set({ activeRoutine: null, error: errorMessage(err) });
    }
  },

  reset: async () => {
    set({ activeRoutine: 'reset' });
    try {
      const res = await EntityApi.reset();
      set({ vitals: res.vitals, activeRoutine: null, error: null });
      await get().fetchThoughts();
    } catch (err) {
      set({ activeRoutine: null, error: errorMessage(err) });
    }
  },

  deliberate: async (text) => {
    try {
      const thought = await EntityApi.deliberate(text);
      set((state) => ({ thoughts: [...state.thoughts, thought] }));
    } catch (err) {
      set({ error: errorMessage(err) });
    }
  },

  startStreaming: () => {
    // Initial data fetch
    void get().fetchVitals();
    void get().fetchThoughts();

    // Regular vitals polling interval (every 8s) to keep metabolism updated
    const vitalsInterval = setInterval(() => {
      void get().fetchVitals();
    }, 8000);

    const streamUrl = apiUrl('/entity/stream?client=ui');
    let eventSource: EventSource | null = null;

    try {
      eventSource = new EventSource(streamUrl);
      set({ streaming: true });

      eventSource.addEventListener('thought', (e) => {
        try {
          const thought = JSON.parse(e.data) as Thought;
          set((state) => {
            if (state.thoughts.some((t) => t.id === thought.id)) return state;
            return {
              thoughts: [...state.thoughts.slice(-100), thought],
            };
          });
          // Update vitals on thought arrival
          void get().fetchVitals();
        } catch {}
      });

      eventSource.onerror = () => {
        set({ streaming: false });
      };
    } catch {
      set({ streaming: false });
    }

    return () => {
      clearInterval(vitalsInterval);
      if (eventSource) {
        eventSource.close();
        set({ streaming: false });
      }
    };
  },
}));
