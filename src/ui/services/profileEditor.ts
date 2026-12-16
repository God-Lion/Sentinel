/**
 * What the Profile Studio does: open a profile, open and edit its files, save, revert, check, create and delete. The
 * state is in `useProfileEditorStore`; every call goes through `ProfileEditorApi`. A failure is recorded in the store as
 * `error` and the function returns false, so a screen shows it instead of handling exceptions.
 *
 * After anything that changes a profile on disk, the profile list is refreshed (its status may have changed), and when the
 * profile is the one in use, so is the team the Studio shows.
 */
import type { CreateProfileRequest } from '../../core/server/app_directory.js';
import type { RawProfileManifest } from '../../core/app/profile.js';
import { formatAgentDefinition, parseAgentDefinition } from '../../profiles/shared/agent_format.js';
import { contentOf, dirtyPaths, isNewFile, useProfileEditorStore } from '../hooks/useProfileEditorStore.js';
import { useProfileStore } from '../hooks/useProfileStore.js';
import { errorMessage, getActiveProfile } from './apiClient.js';
import { AgentPipelineBridge } from './agentPipelineBridge.js';
import { ProfileBridge } from './profileApi.js';
import { ProfileEditorApi } from './profileEditorApi.js';

const editor = () => useProfileEditorStore.getState();
const patch = (update: Parameters<ReturnType<typeof editor>['patch']>[0]) => useProfileEditorStore.getState().patch(update);

/** Runs a step, recording a failure in the store. Returns false on failure. */
async function attempt(status: 'loading' | 'saving' | 'checking', step: () => Promise<void>): Promise<boolean> {
  patch({ status, error: null });
  try {
    await step();
    return true;
  } catch (err) {
    patch({ error: errorMessage(err) });
    return false;
  } finally {
    patch({ status: 'idle' });
  }
}

/** The profile list, and the team on screen if it is the profile in use, after a change to `id`. */
async function afterChange(id: string | null): Promise<void> {
  await ProfileBridge.loadProfiles();
  if (id && id === getActiveProfile()) await AgentPipelineBridge.loadCatalog(true);
}

export const ProfileEditor = {
  /**
   * Loads the choices an agent form offers: the tools once, and with a profile id also that profile's personas (asked again
   * whenever the profile is opened or its personas change). Quiet: the forms work without it, with free text.
   */
  async loadMeta(profileId?: string): Promise<void> {
    if (!profileId && editor().meta) return;
    try {
      patch({ meta: await ProfileEditorApi.meta(profileId) });
    } catch {
      // The forms fall back to free text; the profile list already reports an unreachable backend
    }
  },

  /** Opens a profile for editing, dropping whatever was open (the caller asks about unsaved edits first). */
  async open(id: string): Promise<boolean> {
    useProfileEditorStore.getState().reset();
    const builtin = !!useProfileStore.getState().overview?.profiles.find((p) => p.id === id)?.builtin;
    patch({ profileId: id, builtin });
    const ok = await attempt('loading', async () => {
      const [manifest, files] = await Promise.all([ProfileEditorApi.manifest(id), ProfileEditorApi.files(id)]);
      patch({ manifest, builtin: manifest.builtin, files });
    });
    if (ok) await ProfileEditor.loadMeta(id);
    return ok;
  },

  close(): void {
    useProfileEditorStore.getState().reset();
  },

  /** Shows a file, loading it first if it has not been. A file that exists only as a draft is shown from the draft. */
  async openFile(path: string): Promise<boolean> {
    const state = editor();
    if (!state.profileId) return false;
    if (state.loaded[path] || isNewFile(state, path)) {
      patch({ openPath: path });
      return true;
    }
    const id = state.profileId;
    return attempt('loading', async () => {
      const file = await ProfileEditorApi.readFile(id, path);
      patch({ loaded: { ...editor().loaded, [path]: { content: file.content, source: file.source, own: file.own } }, openPath: path });
    });
  },

  /** Records an edit. Putting the text back to what was loaded drops the draft. */
  edit(path: string, content: string): void {
    const { loaded, drafts } = editor();
    const next = { ...drafts };
    if (loaded[path] && loaded[path].content === content) delete next[path];
    else next[path] = content;
    patch({ drafts: next, validation: null, notice: null });
  },

  /** Starts a new file as a draft. It exists on the server only after it is saved. */
  startFile(path: string, content: string): boolean {
    const state = editor();
    if (!state.files.some((f) => f.path === path) && !state.drafts[path]) {
      patch({ drafts: { ...state.drafts, [path]: content }, openPath: path, validation: null, notice: null });
      return true;
    }
    patch({ openPath: path });
    return false;
  },

  /** Drops the unsaved edits of a file. A file that was only a draft disappears. */
  discard(path: string): void {
    const { drafts, openPath, files } = editor();
    const next = { ...drafts };
    delete next[path];
    patch({ drafts: next, validation: null, openPath: openPath === path && !files.some((f) => f.path === path) ? null : openPath });
  },

  /** Saves a file into the profile's own folder. */
  async save(path: string): Promise<boolean> {
    const state = editor();
    if (!state.profileId || state.builtin) return false;
    const id = state.profileId;
    const content = contentOf(state, path);
    const ok = await attempt('saving', async () => {
      await ProfileEditorApi.saveFile(id, path, content);
      const next = { ...editor().drafts };
      delete next[path];
      patch({
        drafts: next,
        loaded: { ...editor().loaded, [path]: { content, source: id, own: true } },
        files: await ProfileEditorApi.files(id),
        validation: null,
        notice: `Saved ${path}. A run that starts now uses it; runs already started keep the version they began with.`,
      });
    });
    if (ok) {
      await afterChange(id);
      if (path.startsWith('personas/')) await ProfileEditor.loadMeta(id);
    }
    return ok;
  },

  /**
   * Removes the profile's own copy of a file: an override goes back to the inherited file, a file it added is deleted.
   * Returns false when it failed.
   */
  async removeOwn(path: string): Promise<boolean> {
    const state = editor();
    if (!state.profileId || state.builtin) return false;
    const id = state.profileId;
    const ok = await attempt('saving', async () => {
      const { removed } = await ProfileEditorApi.removeFile(id, path);
      const loaded = { ...editor().loaded };
      const drafts = { ...editor().drafts };
      for (const gone of removed) {
        delete loaded[gone];
        delete drafts[gone];
      }
      const files = await ProfileEditorApi.files(id);
      const stillThere = files.some((f) => f.path === path);
      patch({ loaded, drafts, files, validation: null, openPath: stillThere ? path : null, notice: stillThere ? `${path} is back to the inherited file.` : `Deleted ${path}.` });
    });
    if (ok) {
      if (editor().openPath) await ProfileEditor.openFile(editor().openPath!);
      await afterChange(id);
      if (path.startsWith('personas/')) await ProfileEditor.loadMeta(id);
    }
    return ok;
  },

  /** Builds the profile with every unsaved edit in it, without saving anything, and records what that found. */
  async check(): Promise<boolean> {
    const state = editor();
    if (!state.profileId) return false;
    const id = state.profileId;
    const files = Object.fromEntries(dirtyPaths(state).map((path) => [path, state.drafts[path]]));
    return attempt('checking', async () => {
      patch({ validation: await ProfileEditorApi.validate(id, Object.keys(files).length > 0 ? files : undefined) });
    });
  },

  async saveManifest(manifest: RawProfileManifest): Promise<boolean> {
    const state = editor();
    if (!state.profileId || state.builtin) return false;
    const id = state.profileId;
    const ok = await attempt('saving', async () => {
      patch({ manifest: await ProfileEditorApi.saveManifest(id, manifest), validation: null, notice: 'Saved the profile settings.' });
    });
    if (ok) await afterChange(id);
    return ok;
  },

  /** Makes a profile from another one and opens it. */
  async create(request: CreateProfileRequest): Promise<boolean> {
    const created = await attempt('saving', async () => {
      await ProfileEditorApi.create(request);
    });
    if (!created) return false;
    await afterChange(null);
    return ProfileEditor.open(request.id);
  },

  /** Deletes a profile the user made. If it was the one in use, the Studio falls back to the server's default. */
  async remove(id: string): Promise<boolean> {
    const ok = await attempt('saving', async () => {
      await ProfileEditorApi.remove(id);
    });
    if (!ok) return false;
    if (editor().profileId === id) useProfileEditorStore.getState().reset();
    await afterChange(null);
    return true;
  },
};

/** The form fields of an agent file, or null when the text is not a valid definition (the raw view still edits it). */
export function readAgentForm(text: string): ReturnType<typeof parseAgentDefinition> | null {
  try {
    return parseAgentDefinition(text, 'agent');
  } catch {
    return null;
  }
}

export { formatAgentDefinition };
