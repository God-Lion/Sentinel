/**
 * The applications this checkout can run: one per profile (built-in profiles and whatever a user created in
 * `profiles/`), each built by `createApplication` from the profile's data (see `app/profile.ts`). The server entry
 * (`src/server.ts`) hosts the ones it is asked for, side by side in one process: each application owns its agents,
 * workflows, host and node pack, so they do not share engine state.
 *
 * Applications are built once and kept. `reloadApplication` drops the kept one, so the next load reads the profile's files
 * again (after an edit); a run that already started keeps the instance it began with.
 */
import { discoverProfiles, createProfileApplication, loadProfile, type ProfileCatalog } from './app/profile.js';
import type { Application } from './app/index.js';

type AnyApplication = Application<any, any, any>;

const built = new Map<string, AnyApplication>();

/** Every profile on disk and the folders that could not be read as one. Reads the disk on each call. */
export function listProfiles(): ProfileCatalog {
  return discoverProfiles();
}

/** Ids of every valid profile, in the order the server prefers: the built-in ones first, the first is the default. */
export function applicationNames(): string[] {
  return [...discoverProfiles().profiles.keys()];
}

function build(name: string): AnyApplication {
  const cached = built.get(name);
  if (cached) return cached;
  const { profiles } = discoverProfiles();
  if (!profiles.has(name)) throw new Error(`Unknown application "${name}". Available: ${[...profiles.keys()].join(', ')}`);
  const app = createProfileApplication(loadProfile(name, profiles));
  built.set(name, app);
  return app;
}

/**
 * Loads the named applications (all of them when none are named), in the order given. The first is the server's
 * default. Asking for a name twice, or one that is not a profile, throws, and so does a named profile that fails to
 * build (a typo in its definitions), naming what is wrong.
 */
export async function loadApplications(names: readonly string[] = []): Promise<AnyApplication[]> {
  if (new Set(names).size !== names.length) throw new Error(`Application named twice: ${names.join(', ')}`);
  if (names.length > 0) return names.map(build);

  // Asked for everything: a broken profile of the user's is reported and left out, a broken built-in one stops the server
  const { profiles } = discoverProfiles();
  const apps: AnyApplication[] = [];
  for (const [id, source] of profiles) {
    try {
      apps.push(build(id));
    } catch (err) {
      if (source.builtin) throw err;
      console.warn(`Profile "${id}" was left out: ${(err as Error).message}`);
    }
  }
  return apps;
}

export async function loadApplication(name: string): Promise<AnyApplication> {
  return (await loadApplications([name]))[0];
}

/** Forgets the built application, so the next load reads its profile again. */
export function reloadApplication(name: string): void {
  built.delete(name);
}
