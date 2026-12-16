/**
 * The Profile Studio's calls to the backend (`/api/profiles/...`), one function per route. Only the transport lives here;
 * what the editor does with the answers is in `profileEditor.ts`.
 */
import type {
  CreateProfileRequest,
  ProfileListing,
  ProfileManifestView,
  ProfileMeta,
  ProfileValidation,
} from '../../core/server/app_directory.js';
import type { ProfileFileEntry } from '../../core/app/profile_editor.js';
import type { RawProfileManifest } from '../../core/app/profile.js';
import { apiJson } from './apiClient.js';

const profilePath = (id: string) => `/profiles/${encodeURIComponent(id)}`;
const filePath = (id: string, path: string) => `${profilePath(id)}/file?path=${encodeURIComponent(path)}`;

export const ProfileEditorApi = {
  /** With a profile id, also the personas that profile defines (what an agent of it may take). */
  meta: (profile?: string) => apiJson<ProfileMeta>(profile ? `/profile-meta?profile=${encodeURIComponent(profile)}` : '/profile-meta', undefined, 'GET'),
  create: (request: CreateProfileRequest) => apiJson<ProfileListing>('/profiles', request),
  remove: (id: string) => apiJson<{ deleted: string }>(profilePath(id), undefined, 'DELETE'),
  manifest: (id: string) => apiJson<ProfileManifestView>(`${profilePath(id)}/manifest`, undefined, 'GET'),
  saveManifest: (id: string, manifest: RawProfileManifest) => apiJson<ProfileManifestView>(`${profilePath(id)}/manifest`, manifest, 'PUT'),
  files: async (id: string) => (await apiJson<{ files: ProfileFileEntry[] }>(`${profilePath(id)}/files`, undefined, 'GET')).files,
  readFile: (id: string, path: string) =>
    apiJson<{ path: string; content: string; source: string; own: boolean }>(filePath(id, path), undefined, 'GET'),
  saveFile: (id: string, path: string, content: string) => apiJson<{ path: string; created: boolean }>(`${profilePath(id)}/file`, { path, content }, 'PUT'),
  removeFile: (id: string, path: string) => apiJson<{ path: string; removed: string[] }>(filePath(id, path), undefined, 'DELETE'),
  /** Builds the profile as a load would, with `files` (unsaved contents) in place of what is on disk. Nothing is saved. */
  validate: (id: string, files?: Record<string, string>) => apiJson<ProfileValidation>(`${profilePath(id)}/validate`, { files }),
};
