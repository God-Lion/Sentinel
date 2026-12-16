import { create } from 'zustand';

interface PreferenceStore {
  /** The person has read what Autopilot does, so the warning is not repeated every time they switch it on. */
  autopilotConfirmed: boolean;
  confirmAutopilot: () => void;
  /** Disables all cloud / frontier APIs (Gemini, DeepSeek, Anthropic) and runs 100% locally on Colibri & Ollama. */
  offline_local_only: boolean;
  setOfflineLocalOnly: (enabled: boolean) => void;
}

/** Kept on the server with the other choices (see PreferencesBridge): this store only holds the value the page is using. */
export const usePreferenceStore = create<PreferenceStore>()((set) => ({
  autopilotConfirmed: false,
  confirmAutopilot: () => set({ autopilotConfirmed: true }),
  offline_local_only: false,
  setOfflineLocalOnly: (enabled: boolean) => set({ offline_local_only: enabled }),
}));
