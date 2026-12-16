import { create } from 'zustand';
import type { ProfileListing, ProfileOverview } from '../../core/server/app_directory.js';

export type ProfilesStatus = 'idle' | 'loading' | 'ready' | 'error';

interface ProfileStore {
  /** What the backend hosts. Null until loaded, and for a backend that does not manage profiles. */
  overview: ProfileOverview | null;
  status: ProfilesStatus;
  error: string | null;
  /** The profile the user picked, kept on the server (see `PreferencesBridge`). It is checked against `overview` before it is used. */
  active: string | null;
  setOverview: (overview: ProfileOverview | null) => void;
  setStatus: (status: ProfilesStatus, error?: string) => void;
  setActive: (id: string | null) => void;
}

export const useProfileStore = create<ProfileStore>()((set) => ({
  overview: null,
  status: 'idle',
  error: null,
  active: null,
  setOverview: (overview) => set({ overview, status: 'ready', error: null }),
  setStatus: (status, error) => set({ status, error: error ?? null }),
  setActive: (active) => set({ active }),
}));

/** Whether a profile can answer requests: a profile whose load failed and that has no earlier good version cannot. */
export const canServe = (profile: ProfileListing): boolean => !(profile.status === 'error' && !profile.serving);

/**
 * A load error as a person should read it: without the profile's own name repeated in front, and without the list of every
 * tool the backend registers, which the error carries so a typo can be fixed but is a wall of text in a menu.
 */
export const tidyProfileError = (error: string): string =>
  error
    .replace(/^Profile '[^']+' cannot be loaded(?:, the previous version keeps serving)?: /, '')
    .replace(/\s*\(registered: [^)]*\)/, '')
    .trim();

/** One line under a profile's name: why it cannot be used, what is wrong with it, or what it is. */
export function describeProfile(profile: ProfileListing): { selectable: boolean; caption: string; problem: boolean } {
  if (profile.status === 'error') {
    const serving = canServe(profile);
    return {
      selectable: serving,
      problem: true,
      caption: `${serving ? 'Last edit has an error, the previous version is in use: ' : 'Cannot be loaded: '}${tidyProfileError(profile.error ?? 'unknown error')}`,
    };
  }
  return { selectable: true, problem: false, caption: profile.description ?? (profile.extends ? `Based on ${profile.extends}` : '') };
}

/**
 * The profile to use: the saved one while it is still listed and usable, otherwise the server's default (or the first
 * usable one). Null when there is nothing to choose from, which is the case for a backend without profiles.
 */
export function resolveActiveProfile(saved: string | null, overview: ProfileOverview | null): string | null {
  if (!overview || overview.profiles.length === 0) return null;
  const usable = (id: string | null | undefined) => {
    const found = overview.profiles.find((p) => p.id === id);
    return found && canServe(found) ? found.id : null;
  };
  return usable(saved) ?? usable(overview.default) ?? overview.profiles.find(canServe)?.id ?? null;
}
