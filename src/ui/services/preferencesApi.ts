/**
 * What the UI remembers between visits (the active profile, the codebase folders connected before, that the Autopilot
 * warning was read) is kept by the server (`/api/preferences`), not in the browser, so it is the same in every browser and
 * survives a cleared one. The stores hold the values the page uses; this module reads them in once, when the backend first
 * answers, and writes each change back.
 *
 * Writes start only after the read, so the stores' empty defaults can never overwrite what the server holds. A server with
 * `PIPELINE_PREFS_DB=off` answers 404: nothing is read or written, and the choices last until the page is closed.
 */
import { useProfileStore } from '../hooks/useProfileStore.js';
import { usePreferenceStore } from '../hooks/usePreferenceStore.js';
import { useSavedFoldersStore } from '../hooks/useSavedFoldersStore.js';
import { ApiError, apiJson } from './apiClient.js';

/** What the server holds. A key nobody has set is absent. */
export interface StoredPreferences {
  activeProfile?: string | null;
  savedCodebases?: { folders: string[]; last: string | null };
  autopilotConfirmed?: boolean;
  offline_local_only?: boolean;
}

/** The keys older versions kept in localStorage. They are moved to the server once and then removed. */
const LEGACY = { profile: 'studio-active-profile', folders: 'studio-saved-codebases', autopilot: 'studio-autopilot-confirmed' } as const;

/** What an older version left in this browser, in the shape the server stores. Empty when there is nothing (or no localStorage). */
function legacyValues(): StoredPreferences {
  const values: StoredPreferences = {};
  if (typeof localStorage === 'undefined') return values;
  const read = (key: string): Record<string, unknown> | null => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? ((JSON.parse(raw) as { state?: Record<string, unknown> }).state ?? null) : null;
    } catch {
      return null;
    }
  };
  const profile = read(LEGACY.profile)?.active;
  if (typeof profile === 'string' && profile) values.activeProfile = profile;
  const saved = read(LEGACY.folders);
  if (saved && Array.isArray(saved.folders) && saved.folders.every((f) => typeof f === 'string' && f)) {
    values.savedCodebases = { folders: saved.folders as string[], last: typeof saved.last === 'string' && saved.last ? saved.last : null };
  }
  try {
    if (localStorage.getItem(LEGACY.autopilot) === '1') values.autopilotConfirmed = true;
  } catch {
    // Not readable: the warning is shown once more
  }
  return values;
}

const dropLegacy = (): void => {
  try {
    for (const key of Object.values(LEGACY)) localStorage.removeItem(key);
  } catch {
    // Nothing more can be done: the old copies are ignored from now on
  }
};

/** Puts what the server holds into the stores, without touching a choice the person already made on this page. */
function apply(stored: StoredPreferences): void {
  const profile = useProfileStore.getState();
  if (profile.active === null && typeof stored.activeProfile === 'string') profile.setActive(stored.activeProfile);

  const folders = useSavedFoldersStore.getState();
  if (folders.folders.length === 0 && stored.savedCodebases) {
    useSavedFoldersStore.setState({ folders: stored.savedCodebases.folders, last: stored.savedCodebases.last });
  }

  if (stored.autopilotConfirmed) usePreferenceStore.setState({ autopilotConfirmed: true });
  if (typeof stored.offline_local_only === 'boolean') usePreferenceStore.setState({ offline_local_only: stored.offline_local_only });
}

let status: 'idle' | 'ready' | 'off' = 'idle';
let loading: Promise<void> | null = null;
/** Set while the server's values are being put into the stores, so that is not written straight back. */
let applying = false;

/** Writes one preference. A failure is not the person's problem: the choice still holds for the page, and the next change tries again. */
const save = (key: string, value: unknown): void => {
  if (status !== 'ready' || applying) return;
  void apiJson(`/preferences/${key}`, { value }, 'PUT').catch(() => undefined);
};

let subscribed = false;
function subscribe(): void {
  if (subscribed) return;
  subscribed = true;
  useProfileStore.subscribe((state, prev) => {
    if (state.active !== prev.active) save('activeProfile', state.active);
  });
  useSavedFoldersStore.subscribe((state, prev) => {
    if (state.folders !== prev.folders || state.last !== prev.last) save('savedCodebases', { folders: state.folders, last: state.last });
  });
  usePreferenceStore.subscribe((state, prev) => {
    if (state.autopilotConfirmed !== prev.autopilotConfirmed) save('autopilotConfirmed', state.autopilotConfirmed);
    if (state.offline_local_only !== prev.offline_local_only) save('offline_local_only', state.offline_local_only);
  });
}

async function read(): Promise<void> {
  try {
    let { preferences } = await apiJson<{ preferences: StoredPreferences }>('/preferences', undefined, 'GET');
    const legacy = legacyValues();
    if (Object.keys(legacy).length > 0) {
      // Values the server already has win: an old copy in a browser must not undo a choice made since
      ({ preferences } = await apiJson<{ preferences: StoredPreferences }>('/preferences/import', { values: legacy }));
      dropLegacy();
    }
    applying = true;
    try {
      apply(preferences);
    } finally {
      applying = false;
    }
    status = 'ready';
    subscribe();
  } catch (err) {
    // Turned off on this server: the choices last for the page. Anything else (backend down) is tried again at the next call.
    if (err instanceof ApiError && err.status === 404) status = 'off';
  }
}

export const PreferencesBridge = {
  /**
   * Reads the saved choices into the stores. Call it before anything that depends on them (which profile to use, which
   * folder to reconnect). Safe to call repeatedly: one read at a time, and none after one has succeeded. Never throws.
   */
  load(): Promise<void> {
    if (status !== 'idle') return Promise.resolve();
    loading ??= read().finally(() => {
      loading = null;
    });
    return loading;
  },

  /** For tests: forget what has been read, so the next `load` reads again. The subscriptions stay. */
  reset(): void {
    status = 'idle';
    loading = null;
  },
};
