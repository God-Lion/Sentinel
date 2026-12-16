/**
 * The profile picker's side of the backend: which profiles exist, which one the UI is using, and the switch between
 * them. The choice is kept in `useProfileStore` (and saved), sent with every request by `apiClient`, and everything
 * that belongs to a profile (the catalog, so the roster and the pipeline lanes) is reloaded when it changes.
 */
import type { ProfileOverview } from '../../core/server/app_directory.js';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { resolveActiveProfile, useProfileStore } from '../hooks/useProfileStore.js';
import { EMPTY_STEP_INDEX } from '../data/pipelineMap.js';
import { ApiError, apiJson, errorMessage, getActiveProfile, setActiveProfile } from './apiClient.js';
import { AgentPipelineBridge } from './agentPipelineBridge.js';

/** Uses `id` for every following request and discards what the previous profile loaded. Returns whether it changed. */
function applyProfile(id: string | null): boolean {
  if (getActiveProfile() === id) return false;
  setActiveProfile(id);
  useAgentPipelineStore.setState({ catalog: null, stepIndex: EMPTY_STEP_INDEX, catalogStatus: 'idle', catalogError: null });
  return true;
}

export const ProfileBridge = {
  /**
   * Loads the list of profiles, settles which one is active (the saved choice if it still works, else the server's
   * default), and loads that profile's catalog. A backend that does not manage profiles (404) is not an error: there
   * is nothing to pick and the catalog loads as before. Never throws; a failure is recorded in the store.
   */
  async loadProfiles(): Promise<void> {
    // A refresh of a list already shown keeps it marked ready, so the picker does not flicker
    if (useProfileStore.getState().status !== 'ready') useProfileStore.getState().setStatus('loading');
    let overview: ProfileOverview | null = null;
    try {
      overview = await apiJson<ProfileOverview>('/profiles', undefined, 'GET');
      useProfileStore.getState().setOverview(overview);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        useProfileStore.getState().setOverview(null);
      } else {
        // The backend is unreachable or failed: keep the profile in use and the list shown, and try again later
        useProfileStore.getState().setStatus(useProfileStore.getState().overview ? 'ready' : 'error', errorMessage(err));
        return;
      }
    }

    const chosen = resolveActiveProfile(useProfileStore.getState().active, overview);
    const changed = applyProfile(chosen);
    if (overview) useProfileStore.getState().setActive(chosen);
    await AgentPipelineBridge.loadCatalog(changed);
  },

  /**
   * Switches to another profile. Refused (false) while a run is executing, because its progress fills the same pipeline
   * view; a run waiting for a decision is fine, since its decision goes to the profile it started on.
   */
  async select(id: string): Promise<boolean> {
    const { overview } = useProfileStore.getState();
    const target = overview?.profiles.find((p) => p.id === id);
    if (!target || (target.status === 'error' && !target.serving)) return false;
    if (useAgentPipelineStore.getState().executionState === 'running') return false;
    if (getActiveProfile() === id) return true;

    useProfileStore.getState().setActive(id);
    applyProfile(id);
    await AgentPipelineBridge.loadCatalog(true);
    return true;
  },

  /** Rebuilds a profile on the server now (it also happens by itself after an edit), then refreshes the list and the catalog. */
  async reload(id: string): Promise<{ id: string; changed: boolean; loadedAt: string }> {
    try {
      const result = await apiJson<{ id: string; changed: boolean; loadedAt: string }>(`/profiles/${encodeURIComponent(id)}/reload`, {});
      await ProfileBridge.loadProfiles();
      if (getActiveProfile() === id) await AgentPipelineBridge.loadCatalog(true);
      return result;
    } catch (err) {
      useProfileStore.getState().setStatus('error', errorMessage(err));
      throw err;
    }
  },
};
