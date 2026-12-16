/**
 * Serves the profiles on disk as hosted applications, and keeps them current while the server runs.
 *
 *   - A profile is built the first time a request names it, not at startup, so a broken profile of the user's cannot
 *     keep the others, or the server, from starting.
 *   - A profile created after startup is found on the next request; one that is edited is rebuilt on the next request
 *     after the edit (the files are fingerprinted, at most once per `refreshMs`), or at once by `reload`.
 *   - A rebuild that fails keeps serving the last good version and reports the error in the listing.
 *   - A run belongs to the version of the profile it started on. The rebuilt profile gets a new `InitiativeService`;
 *     the old one stays reachable for decisions on its suspended initiatives and is dropped once it is idle.
 */
import { resolveAllowedRoots } from './allowed_roots.js';
import {
  WRITE_TOOL_NAMES,
  checkProfilePolicy,
  createProfileApplication,
  discoverProfiles,
  loadProfile,
  profileChain,
  profileFingerprint,
  readRawManifest,
  resolveManifest,
  userProfilesDir,
  type LoadedProfile,
  type ProfileCatalog,
  type ProfileSource,
} from '../app/profile.js';
import {
  ProfileEditError,
  assertProfileFileContent,
  assertProfileFilePath,
  createProfile,
  deleteProfileFile,
  deleteProfileFolder,
  dependentsOf,
  listProfileFiles,
  readProfileFile,
  writeProfileFile,
  writeProfileManifest,
} from '../app/profile_editor.js';
import { listAppTools } from '../app/agent_setup.js';
import { loadPersonas } from '../personas/registry.js';
import type { Application } from '../app/application.js';
import { ServiceError, type InitiativeService } from './initiative_service.js';
import type { AgentRunFn } from './agent_runner.js';
import type { SuspendedRunDB } from './suspended_runs.js';
import {
  unknownApplication,
  type AppDirectory,
  type HostedApp,
  type ProfileAdmin,
  type CreateProfileRequest,
  type ProfileListing,
  type ProfileManifestView,
  type ProfileMeta,
  type ProfileOverview,
  type ProfileReloadResult,
  type ProfileSummary,
  type ProfileValidation,
  type RoutePlansResult,
} from './app_directory.js';

type AnyApplication = Application<any, any, any>;

/** One built version of a profile. */
interface Generation {
  loaded: LoadedProfile;
  app: AnyApplication;
  hosted: HostedApp;
  service: InitiativeService;
  fingerprint: string;
  loadedAt: Date;
}

interface Entry {
  current: Generation;
  /** The last rebuild that failed, until a later one succeeds. `current` keeps serving. */
  error?: string;
  /** When the files were last compared with `current.fingerprint`. */
  checkedAt: number;
}

export interface ProfileManagerOptions {
  /** Where to look for profiles. Defaults to the built-in folder and the user's (`PIPELINE_PROFILES_DIR`). */
  roots?: ReadonlyArray<{ dir: string; builtin: boolean }>;
  /** Host only these profiles, in this order; the first is the default. Without it, every valid profile is hosted. */
  only?: readonly string[];
  /** The profile answering requests that name none. Defaults to the first one hosted. */
  default?: string;
  /** Replaces the model call of every agent (tests). */
  runAgent?: AgentRunFn;
  /** Least time between two looks at a profile's files. Default 1000; 0 checks on every request. */
  refreshMs?: number;
  /** Where `<envPrefix>_ALLOWED_ROOTS` is read from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Keeps runs waiting for an approval decision across restarts. Without it they live in memory only. */
  suspendedRuns?: SuspendedRunDB;
}

const errorText = (err: unknown): string => (err as { message?: string })?.message ?? String(err);

export class ProfileManager implements AppDirectory, ProfileAdmin {
  private readonly entries = new Map<string, Entry>();
  /** Profiles whose first build failed, with the files that failed: they are not rebuilt until those files change. */
  private readonly failedLoads = new Map<string, { error: string; fingerprint: string }>();
  /**
   * What a trial build said about profiles nobody has loaded yet, per files it looked at. The listing uses it so a broken
   * profile is shown as broken before anyone picks it; it is redone only after the profile's files change.
   */
  private readonly trialBuilds = new Map<string, { fingerprint: string; error?: string }>();
  /** Earlier versions that still hold a run or a pending decision. */
  private readonly retired: Generation[] = [];
  private readonly refreshMs: number;

  constructor(private readonly options: ProfileManagerOptions = {}) {
    this.refreshMs = options.refreshMs ?? 1000;
  }

  // ---- AppDirectory ----

  private discover(): ProfileCatalog {
    return discoverProfiles(this.options.roots);
  }

  names(): string[] {
    const { profiles } = this.discover();
    if (!this.options.only) return [...profiles.keys()];
    return this.options.only.filter((id) => profiles.has(id));
  }

  defaultName(): string {
    const names = this.names();
    const wanted = this.options.default ?? this.options.only?.[0];
    if (wanted && names.includes(wanted)) return wanted;
    if (names.length === 0) throw new ServiceError(503, 'No profile is available');
    return names[0];
  }

  get(name: string): HostedApp {
    const { profiles } = this.discover();
    const hosted = this.options.only ? this.options.only.filter((id) => profiles.has(id)) : [...profiles.keys()];
    if (!hosted.includes(name)) throw unknownApplication(name, hosted);

    const entry = this.entries.get(name);
    if (!entry) {
      const failed = this.failedLoads.get(name);
      if (failed && failed.fingerprint === fingerprintOf(name, profiles)) throw new ServiceError(422, failed.error);
      return this.firstLoad(name, profiles).hosted;
    }
    this.refreshIfChanged(name, entry, profiles);
    return entry.current.hosted;
  }

  holding(initiativeId: string): HostedApp | undefined {
    this.pruneRetired();
    for (const { current } of this.entries.values()) if (current.service.has(initiativeId)) return current.hosted;
    const retired = this.retired.find((generation) => generation.service.has(initiativeId))?.hosted;
    return retired ?? this.holdingOnDisk(initiativeId);
  }

  /** After a restart no profile is loaded yet: the profile that held the run is loaded now, which takes its saved runs back. */
  private holdingOnDisk(initiativeId: string): HostedApp | undefined {
    let namespace: string | undefined;
    try {
      namespace = this.options.suspendedRuns?.namespaceOf(initiativeId);
    } catch {
      return undefined;
    }
    if (!namespace || !this.names().includes(namespace)) return undefined;
    try {
      const hosted = this.get(namespace);
      return hosted.service.has(initiativeId) ? hosted : undefined;
    } catch {
      // A profile that no longer builds cannot take the decision; the caller reports the unknown initiative
      return undefined;
    }
  }

  runningCount(): number {
    const generations = [...[...this.entries.values()].map((e) => e.current), ...this.retired];
    return generations.reduce((sum, generation) => sum + generation.service.runningCount, 0);
  }

  runningInitiatives(): Array<{ initiativeId: string; title: string; app: string }> {
    const generations = [...[...this.entries.values()].map((e) => e.current), ...this.retired];
    const result: Array<{ initiativeId: string; title: string; app: string }> = [];
    for (const gen of generations) {
      if (typeof (gen.service as any).runningInitiatives === 'function') {
        const appName = gen.loaded.manifest.name || 'unknown';
        for (const init of (gen.service as any).runningInitiatives()) {
          result.push({ ...init, app: appName });
        }
      }
    }
    return result;
  }

  get profiles(): ProfileAdmin {
    return this;
  }

  // ---- ProfileAdmin ----

  overview(): ProfileOverview {
    const { profiles, problems } = this.discover();
    const listed = this.options.only ? this.options.only.filter((id) => profiles.has(id)) : [...profiles.keys()];
    // The list must say what is true now, not what the last request that used a profile found: pick up edits first
    for (const id of listed) {
      const entry = this.entries.get(id);
      if (entry) this.refreshIfChanged(id, entry, profiles);
    }
    return {
      default: listed.length > 0 ? this.defaultName() : '',
      profiles: listed.map((id) => this.describe(profiles.get(id)!, profiles)),
      problems: problems.map((p) => ({ folder: p.dir, error: p.error })),
    };
  }

  validate(id: string, files?: Record<string, string>): ProfileValidation {
    // A malformed request is the caller's mistake (400), not a finding about the profile
    const overrides = files === undefined ? undefined : checkedOverrides(files);
    let loaded: LoadedProfile | undefined;
    try {
      loaded = loadProfile(id, this.discover().profiles, overrides);
      return { ok: true, summary: summarize(buildApp(loaded)) };
    } catch (err) {
      return { ok: false, errors: [errorText(err)] };
    } finally {
      loaded?.dispose();
    }
  }

  routePlans(id: string, requests: ReadonlyArray<Record<string, unknown>>, files?: Record<string, string>): RoutePlansResult {
    const overrides = files === undefined ? undefined : checkedOverrides(files);
    let loaded: LoadedProfile | undefined;
    try {
      loaded = loadProfile(id, this.discover().profiles, overrides);
      const app = buildApp(loaded);
      const plans = requests.map((request) => {
        const plan = app.resolveExecutionPlan(request);
        return {
          archetype: String(plan.archetype),
          stages: Object.entries((plan.stages ?? {}) as Record<string, unknown>).filter(([, on]) => on === true).map(([stage]) => stage),
          approval: plan.approval === true,
        };
      });
      return { ok: true, plans };
    } catch (err) {
      return { ok: false, errors: [errorText(err)] };
    } finally {
      loaded?.dispose();
    }
  }

  reload(id: string): ProfileReloadResult {
    const { profiles } = this.discover();
    if (!profiles.has(id) || (this.options.only && !this.options.only.includes(id))) {
      throw unknownApplication(id, this.names());
    }
    const entry = this.entries.get(id);
    if (!entry) {
      const generation = this.firstLoad(id, profiles);
      return { id, loadedAt: generation.loadedAt.toISOString(), changed: true };
    }
    const fingerprint = fingerprintOf(id, profiles);
    const changed = fingerprint !== entry.current.fingerprint || entry.error !== undefined;
    if (changed) this.rebuild(id, entry, profiles, /* rethrow */ true);
    return { id, loadedAt: entry.current.loadedAt.toISOString(), changed };
  }

  // ---- editing (user profiles only) ----

  /** Where profiles made in the editor live. */
  private userRoot(): string {
    return this.options.roots?.find((root) => !root.builtin)?.dir ?? userProfilesDir();
  }

  /**
   * What the agents may read but not change, wherever a run is pointed: the folder user profiles live in (new ones
   * included) and each built-in profile. Without this an agent with write tools could rewrite the profile that defines it.
   */
  private protectedPaths(profiles: ReadonlyMap<string, ProfileSource>): string[] {
    if ((this.options.env ?? process.env).PIPELINE_ALLOW_PROFILES_IN_WORKSPACE === '1') return [];
    return [this.userRoot(), ...[...profiles.values()].filter((p) => p.builtin).map((p) => p.dir)];
  }

  private source(id: string): ProfileSource {
    const source = this.discover().profiles.get(id);
    if (!source) throw unknownApplication(id, this.names());
    return source;
  }

  /** The profile if it may be edited; a built-in one may not, it is copied first. */
  private editable(id: string): ProfileSource {
    const source = this.source(id);
    if (source.builtin) throw new ServiceError(403, `"${id}" is a built-in profile and cannot be changed. Make a copy of it and change that.`);
    return source;
  }

  /** Runs an editor operation, turning its refusals into the statuses the server answers with. */
  private edit<T>(operation: () => T): T {
    try {
      return operation();
    } catch (err) {
      if (err instanceof ProfileEditError) throw new ServiceError(err.status, err.message);
      throw err;
    }
  }

  /** After a change on disk: look at the files again on the next request instead of waiting out the refresh interval. */
  private touched(): void {
    for (const entry of this.entries.values()) entry.checkedAt = 0;
  }

  meta(profileId?: string): ProfileMeta {
    return {
      tools: listAppTools().map((tool) => ({ ...tool, writes: WRITE_TOOL_NAMES.has(tool.name) })),
      personas: profileId ? this.personasOf(profileId) : [],
      profilesFolder: this.userRoot(),
    };
  }

  /** The personas the profile has on disk (its own and inherited). A profile that does not resolve offers none. */
  private personasOf(id: string): ProfileMeta['personas'] {
    let loaded: LoadedProfile | undefined;
    try {
      loaded = loadProfile(id, this.discover().profiles);
      return loadPersonas(loaded.assets.PERSONAS_DIR).list().map((p) => ({ id: p.id, name: p.name, title: p.title }));
    } catch {
      return [];
    } finally {
      loaded?.dispose();
    }
  }

  manifest(id: string): ProfileManifestView {
    const source = this.source(id);
    const own = this.edit(() => readRawManifest(source.dir));
    try {
      return { own, resolved: resolveManifest(profileChain(id, this.discover().profiles)), builtin: source.builtin };
    } catch (err) {
      return { own, problem: errorText(err), builtin: source.builtin };
    }
  }

  files(id: string) {
    const { profiles } = this.discover();
    if (!profiles.has(id)) throw unknownApplication(id, this.names());
    return this.edit(() => listProfileFiles(profileChain(id, profiles)));
  }

  readFile(id: string, path: string) {
    const { profiles } = this.discover();
    if (!profiles.has(id)) throw unknownApplication(id, this.names());
    return this.edit(() => readProfileFile(profileChain(id, profiles), path));
  }

  create(request: CreateProfileRequest): ProfileListing {
    const { profiles } = this.discover();
    this.edit(() => createProfile(this.userRoot(), profiles, request));
    this.touched();
    const after = this.discover().profiles;
    return this.describe(after.get(request.id)!, after);
  }

  saveManifest(id: string, manifest: unknown): void {
    const source = this.editable(id);
    this.edit(() => writeProfileManifest(source, manifest));
    this.touched();
  }

  saveFile(id: string, path: string, content: string) {
    const source = this.editable(id);
    const result = this.edit(() => writeProfileFile(source, path, content));
    this.touched();
    return result;
  }

  removeFile(id: string, path: string) {
    const source = this.editable(id);
    const result = this.edit(() => deleteProfileFile(source, path));
    this.touched();
    return result;
  }

  remove(id: string): void {
    const source = this.editable(id);
    const { profiles } = this.discover();
    const dependents = dependentsOf(id, profiles);
    if (dependents.length > 0) {
      const names = dependents.map((d) => `"${d}"`).join(', ');
      throw new ServiceError(409, `"${id}" cannot be deleted: ${names} extend${dependents.length === 1 ? 's' : ''} it. Delete or change ${dependents.length === 1 ? 'that profile' : 'those profiles'} first.`);
    }
    this.edit(() => deleteProfileFolder(this.userRoot(), source));

    // Initiatives still running or waiting for a decision on it finish on the version they have
    const entry = this.entries.get(id);
    this.entries.delete(id);
    this.failedLoads.delete(id);
    this.trialBuilds.delete(id);
    if (entry) this.retire(entry.current);
    this.touched();
  }

  // ---- loading ----

  private build(id: string, profiles: ReadonlyMap<string, ProfileSource>): Generation {
    const loaded = loadProfile(id, profiles);
    try {
      const app = buildApp(loaded);
      const allowedRoots = resolveAllowedRoots(this.options.env ?? process.env, loaded.manifest.envPrefix);
      const service = app.createInitiativeService({
        allowedRoots,
        runAgent: this.options.runAgent,
        protectedPaths: this.protectedPaths(profiles),
        suspendedRuns: this.options.suspendedRuns?.scoped(id),
      });
      return {
        loaded,
        app,
        service,
        hosted: { service, catalog: () => app.catalog({ presets: app.presets(), allowedRoots }) },
        fingerprint: profileFingerprint(loaded.chain),
        loadedAt: new Date(),
      };
    } catch (err) {
      loaded.dispose();
      throw err;
    }
  }

  private firstLoad(id: string, profiles: ReadonlyMap<string, ProfileSource>): Generation {
    let generation: Generation;
    try {
      generation = this.build(id, profiles);
    } catch (err) {
      const message = `Profile '${id}' cannot be loaded: ${errorText(err)}`;
      this.failedLoads.set(id, { error: message, fingerprint: fingerprintOf(id, profiles) });
      throw new ServiceError(422, message);
    }
    this.failedLoads.delete(id);
    this.entries.set(id, { current: generation, checkedAt: Date.now() });
    // The first version loaded in this process takes back the runs that were waiting when it last stopped
    generation.service.restore();
    return generation;
  }

  /** Looks at the files (at most once per `refreshMs`) and rebuilds when they changed. A failed rebuild keeps the old version. */
  private refreshIfChanged(id: string, entry: Entry, profiles: ReadonlyMap<string, ProfileSource>): void {
    const now = Date.now();
    if (now - entry.checkedAt < this.refreshMs) return;
    entry.checkedAt = now;
    if (fingerprintOf(id, profiles) === entry.current.fingerprint) return;
    this.rebuild(id, entry, profiles, false);
  }

  private rebuild(id: string, entry: Entry, profiles: ReadonlyMap<string, ProfileSource>, rethrow: boolean): void {
    let next: Generation;
    try {
      next = this.build(id, profiles);
    } catch (err) {
      entry.error = errorText(err);
      // Remember what was looked at, so the same broken files are not rebuilt on every request
      entry.current = { ...entry.current, fingerprint: fingerprintOf(id, profiles) };
      if (rethrow) throw new ServiceError(422, `Profile '${id}' cannot be loaded, the previous version keeps serving: ${entry.error}`);
      return;
    }
    const previous = entry.current;
    entry.current = next;
    entry.error = undefined;
    entry.checkedAt = Date.now();
    this.retire(previous);
  }

  /**
   * Frees a profile that is built but unused: its application and agents are dropped, and the next request builds it again. Refused
   * (false) when it is not built or still holds a run or a pending decision. This is how an idle profile stops costing memory.
   */
  release(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || !entry.current.service.idle) return false;
    this.entries.delete(id);
    this.retire(entry.current);
    return true;
  }

  private retire(generation: Generation): void {
    if (generation.service.idle) generation.loaded.dispose();
    else this.retired.push(generation);
  }

  private pruneRetired(): void {
    for (let i = this.retired.length - 1; i >= 0; i--) {
      if (this.retired[i].service.idle) this.retired.splice(i, 1)[0].loaded.dispose();
    }
  }

  /** Builds a profile nobody has loaded, to find out whether it can be, and forgets the result. `undefined` means it builds. */
  private trialBuildError(id: string, profiles: ReadonlyMap<string, ProfileSource>): string | undefined {
    const fingerprint = fingerprintOf(id, profiles);
    const known = this.trialBuilds.get(id);
    if (known && known.fingerprint === fingerprint) return known.error;

    let error: string | undefined;
    let loaded: LoadedProfile | undefined;
    try {
      loaded = loadProfile(id, profiles);
      buildApp(loaded);
    } catch (err) {
      error = `Profile '${id}' cannot be loaded: ${errorText(err)}`;
    } finally {
      loaded?.dispose();
    }
    this.trialBuilds.set(id, { fingerprint, error });
    return error;
  }

  private describe(source: ProfileSource, profiles: ReadonlyMap<string, ProfileSource>): ProfileListing {
    const entry = this.entries.get(source.id);
    const runs =
      (entry?.current.service.heldCount ?? 0) +
      this.retired.filter((g) => g.loaded.source.id === source.id).reduce((sum, g) => sum + g.service.heldCount, 0);

    let manifest: ReturnType<typeof resolveManifest> | undefined;
    let manifestError: string | undefined;
    try {
      manifest = resolveManifest(profileChain(source.id, profiles));
    } catch (err) {
      manifestError = errorText(err);
    }
    const error = entry?.error ?? (entry ? undefined : this.failedLoads.get(source.id)?.error ?? this.trialBuildError(source.id, profiles)) ?? manifestError;
    return {
      id: source.id,
      name: manifest?.name ?? source.id,
      description: manifest?.description,
      extends: manifest?.extends,
      builtin: source.builtin,
      ui: manifest?.ui,
      workflow: manifest?.workflow,
      humanApproval: manifest?.humanApproval,
      status: error ? 'error' : entry ? 'loaded' : 'unloaded',
      ...(error && { error, serving: !!entry }),
      ...(entry && { loadedAt: entry.current.loadedAt.toISOString() }),
      runs,
    };
  }
}

/** Builds the application, and for a profile a user made, also checks the rules such a profile must keep. */
function buildApp(loaded: LoadedProfile): AnyApplication {
  const app = createProfileApplication(loaded);
  if (!loaded.source.builtin) {
    const problems = checkProfilePolicy(app);
    if (problems.length > 0) throw new Error(problems.join(' '));
  }
  return app;
}

const MAX_OVERRIDES = 50;

/** Proposed file contents for a trial build: each path must be a file a profile may hold, each content acceptable text. */
function checkedOverrides(files: unknown): Record<string, string> {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new ServiceError(400, '`files` must map file paths to text');
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length > MAX_OVERRIDES) throw new ServiceError(400, `At most ${MAX_OVERRIDES} files can be checked at once`);
  try {
    return Object.fromEntries(entries.map(([path, content]) => [assertProfileFilePath(path), assertProfileFileContent(content)]));
  } catch (err) {
    if (err instanceof ProfileEditError) throw new ServiceError(err.status, err.message);
    throw err;
  }
}

function fingerprintOf(id: string, profiles: ReadonlyMap<string, ProfileSource>): string {
  try {
    return profileFingerprint(profileChain(id, profiles));
  } catch {
    return 'unresolvable';
  }
}

function summarize(app: AnyApplication): ProfileSummary {
  return {
    agents: [...app.agents.keys()].sort(),
    workflows: app.listWorkflows().map((w) => ({ id: w.id, stages: [...w.stages.keys()] })),
    nodes: app.pack.nodeNames(),
    personas: app.personas.list().map((p) => p.id),
    presets: app.presets().length,
  };
}
