/**
 * How the HTTP server finds the applications it hosts. The server asks an `AppDirectory` instead of holding a fixed
 * map, so the set can change while it runs: `staticDirectory` is the fixed set (tests, a single application), and
 * `ProfileManager` (`profile_manager.ts`) serves the profiles on disk, including ones created after startup.
 */
import type { ProfileFileEntry } from '../app/profile_editor.js';
import type { ProfileManifest, RawProfileManifest } from '../app/profile.js';
import type { Catalog } from './catalog.js';
import type { InitiativeService } from './initiative_service.js';
import { ServiceError } from './initiative_service.js';

/** One application the server hosts: the service that runs its initiatives and the catalog it publishes. */
export interface HostedApp {
  service: InitiativeService;
  /** Published at `GET /api/catalog` for requests addressed to this application. */
  catalog?: () => Catalog;
}

/** One profile as the UI lists it. */
export interface ProfileListing {
  id: string;
  name: string;
  description?: string;
  /** Id of the profile this one extends. */
  extends?: string;
  /** Built-in profiles ship with the code and are not edited in place. */
  builtin: boolean;
  ui?: { icon?: string; color?: string };
  /** The workflow that runs an initiative. Absent when the manifest could not be resolved. */
  workflow?: string;
  /** Whether the team needs a human to sign off before it changes files. Absent when the manifest could not be resolved. */
  humanApproval?: 'required' | 'none';
  /**
   * `loaded`: built and served. `unloaded`: valid, built when first used. `error`: the last (re)load failed;
   * `serving` says whether an earlier good version is still answering requests.
   */
  status: 'loaded' | 'unloaded' | 'error';
  error?: string;
  serving?: boolean;
  loadedAt?: string;
  /** Initiatives running or waiting for a decision, in this and in earlier versions of the profile. */
  runs: number;
}

export interface ProfileOverview {
  /** The profile answering requests that name none. */
  default: string;
  profiles: ProfileListing[];
  /** Folders that look like profiles but could not be read as one. */
  problems: Array<{ folder: string; error: string }>;
}

/** What a profile is made of, from a dry-run build. */
export interface ProfileSummary {
  agents: string[];
  workflows: Array<{ id: string; stages: string[] }>;
  nodes: string[];
  personas: string[];
  presets: number;
}

export type ProfileValidation = { ok: true; summary: ProfileSummary } | { ok: false; errors: string[] };

/** Where a request goes under a profile's routing: its archetype, the stages that run and whether a person signs off first. */
export interface RoutePlanView {
  archetype: string;
  stages: string[];
  approval: boolean;
}

export type RoutePlansResult = { ok: true; plans: RoutePlanView[] } | { ok: false; errors: string[] };

/** What the editor needs to offer choices: the tools an agent may hold and the personas of the profile being edited. */
export interface ProfileMeta {
  tools: Array<{ name: string; description: string; /** Can change files or run code that can. */ writes: boolean }>;
  personas: Array<{ id: string; name: string; title: string }>;
  /** Where profiles created in the editor are stored. */
  profilesFolder: string;
}

export interface ProfileManifestView {
  /** The manifest as written in the profile's own `profile.yaml`. */
  own: RawProfileManifest;
  /** What it resolves to once `extends` is applied; absent when it does not resolve (the `problem` says why). */
  resolved?: ProfileManifest;
  problem?: string;
  builtin: boolean;
}

export interface CreateProfileRequest {
  id: string;
  name: string;
  description?: string;
  from: string;
  mode?: 'extend' | 'copy';
}

export interface ProfileReloadResult {
  id: string;
  loadedAt: string;
  /** False when the files had not changed since the profile was loaded. */
  changed: boolean;
}

/** What the server can do with profiles, when its directory manages them. */
export interface ProfileAdmin {
  overview(): ProfileOverview;
  /**
   * Builds the profile the way a load would, without serving it. Never throws for a broken profile. `files` are proposed
   * contents for files of the profile, used in place of what is on disk for this check only: nothing is saved.
   */
  validate(id: string, files?: Record<string, string>): ProfileValidation;
  /**
   * How the profile's routing would classify each request, as it is on disk or, with `files`, with those proposed contents in
   * place of the files on disk (nothing is saved). Never throws for a broken profile.
   */
  routePlans(id: string, requests: ReadonlyArray<Record<string, unknown>>, files?: Record<string, string>): RoutePlansResult;
  /** Choices for the editor. `profileId` is the profile being edited, whose personas an agent may take (none without it). */
  meta(profileId?: string): ProfileMeta;
  /** The profile's manifest. */
  manifest(id: string): ProfileManifestView;
  /** Makes a user profile from another one. */
  create(request: CreateProfileRequest): ProfileListing;
  /** Deletes a user profile. Refused for a built-in one and for one that another profile extends. */
  remove(id: string): void;
  /** Saves the manifest of a user profile. */
  saveManifest(id: string, manifest: unknown): void;
  /** The definition files the profile uses, its own and inherited. */
  files(id: string): ProfileFileEntry[];
  readFile(id: string, path: string): { path: string; content: string; source: string; own: boolean };
  /** Saves a file into a user profile's own folder. */
  saveFile(id: string, path: string, content: string): { path: string; created: boolean };
  /** Removes a file from a user profile's own folder (an override reverts to the inherited file). */
  removeFile(id: string, path: string): { path: string; removed: string[] };
  /** Rebuilds the profile now. The old version keeps serving its unfinished runs. Throws `ServiceError` when it cannot be built. */
  reload(id: string): ProfileReloadResult;
}

export interface AppDirectory {
  names(): string[];
  defaultName(): string;
  /** Throws `ServiceError` (404 unknown, 422 cannot be loaded). */
  get(name: string): HostedApp;
  /** The application holding the initiative (running, or waiting for a decision), whichever version it was started on. */
  holding(initiativeId: string): HostedApp | undefined;
  runningCount(): number;
  runningInitiatives?(): Array<{ initiativeId: string; title: string; app: string }>;
  /** Present when profiles can be listed, validated and reloaded. */
  profiles?: ProfileAdmin;
}

export const unknownApplication = (name: string, available: readonly string[]) =>
  new ServiceError(404, `Unknown application '${name}'. Available: ${available.join(', ')}`);

/** A fixed set of applications. */
export function staticDirectory(apps: Record<string, HostedApp>, defaultName?: string): AppDirectory {
  const names = Object.keys(apps);
  if (names.length === 0) throw new Error('A server needs at least one application to host');
  const fallback = defaultName ?? names[0];
  if (!apps[fallback]) throw new Error(`Default application "${fallback}" is not hosted (have: ${names.join(', ')})`);
  return {
    names: () => names,
    defaultName: () => fallback,
    get(name) {
      if (!Object.hasOwn(apps, name)) throw unknownApplication(name, names);
      return apps[name];
    },
    holding: (initiativeId) => Object.values(apps).find((app) => app.service.has(initiativeId)),
    runningCount: () => Object.values(apps).reduce((sum, app) => sum + app.service.runningCount, 0),
    runningInitiatives: () => {
      const result: Array<{ initiativeId: string; title: string; app: string }> = [];
      for (const [appName, app] of Object.entries(apps)) {
        if (typeof (app.service as any).runningInitiatives === 'function') {
          for (const init of (app.service as any).runningInitiatives()) {
            result.push({ ...init, app: appName });
          }
        }
      }
      return result;
    },
  };
}
