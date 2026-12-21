/**
 * Starts the local API server for applications built by `createApplication` (entry: `src/server.ts`). One server
 * hosts them all; a request names the application it is for (`?app=<id>` or the `x-pipeline-app` header) and the
 * first one in the list answers requests that name none.
 *
 * Reads `SERVER_PORT` (which `pnpm start` and the Vite proxy use; the default application's
 * `<envPrefix>_SERVER_PORT` is honoured when it is unset) and, per application, `<envPrefix>_ALLOWED_ROOTS`.
 */
import type { ApiAuthenticator } from '../server/api_auth.js';
import type * as http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveAllowedRoots } from '../server/allowed_roots.js';
import { DEFAULT_PORT, startServer } from '../server/index.js';
import { registerServerDisposer } from '../subsystems/registry.js';
import { getSharedHandoffBus } from '../chat/handoff_bus.js';
import { checkpointDatabase, getDbDir } from '../utils/sqlite_file.js';
import { ProfileManager, type ProfileManagerOptions } from '../server/profile_manager.js';
import type { SuspendedRunDB } from '../server/suspended_runs.js';
import type { ScheduleStore } from '../scheduler/store.js';
import type { BoardStore } from '../board/store.js';
import type { PreferenceStore } from '../preferences/store.js';
import type { WorkspaceStore } from '../workspace/store.js';
import { REPO_ROOT, discoverProfiles, profileChain, resolveManifest, selfImprovementEnabled } from './profile.js';
import { createWorkflowHost } from './host.js';
import { attachServerKernel } from './kernel_runtime.js';
import type { ChannelGateway } from '../channels/gateway.js';
import { ImprovementService, useImprovementService } from '../improvement/service.js';
import { alertsNotifier, createA2ARuntime, useA2ARuntime } from '../a2a/index.js';
import { alertsFromEnv } from '../board/alerts.js';
import type { InitiativeLike, RunPlanSummary, RunReport } from '../server/app.js';
import type { Application } from './application.js';

type AnyApplication = Application<InitiativeLike, RunReport, RunPlanSummary>;

/** Flushes active handoff jobs and checkpoints core session WAL files during graceful server drain. */
export async function flushSessionStateOnDrain(signal?: AbortSignal): Promise<void> {
  if (!signal?.aborted) {
    await getSharedHandoffBus().waitForIdle(1_000).catch(() => undefined);
  }
  const dbDir = getDbDir();
  for (const name of ['board.db', 'chat.db', 'run_state.db', 'schedules.db']) {
    if (signal?.aborted) break;
    checkpointDatabase(resolve(dbDir, name), 'PASSIVE');
  }
}

/** `suspendedRuns` keeps the runs waiting for an approval decision across restarts; without it they live in memory only. */
export function startApplicationServer(apps: AnyApplication[], options: { suspendedRuns?: SuspendedRunDB; schedules?: ScheduleStore; board?: BoardStore; preferences?: PreferenceStore; workspaces?: WorkspaceStore; channels?: ChannelGateway; apiAuth?: ApiAuthenticator; onDrain?: (signal: AbortSignal) => Promise<void> | void } = {}): http.Server {
  if (apps.length === 0) throw new Error('startApplicationServer needs at least one application');
  if (new Set(apps.map((app) => app.id)).size !== apps.length) {
    throw new Error(`Application ids must be unique (got: ${apps.map((app) => app.id).join(', ')})`);
  }

  const [primary] = apps;
  const hosted = Object.fromEntries(
    apps.map((app) => {
      const allowedRootsSetting = `${app.envPrefix}_ALLOWED_ROOTS`;
      const allowedRoots = resolveAllowedRoots(process.env, app.envPrefix);
      const service = app.createInitiativeService({ allowedRoots, allowedRootsSetting, suspendedRuns: options.suspendedRuns?.scoped(app.id) });
      service.restore();
      return [
        app.id,
        {
          service,
          catalog: () => app.catalog({ presets: app.presets(), allowedRoots }),
          name: app.name,
          allowedRoots,
          allowedRootsSetting,
        },
      ] as const;
    })
  );
  const server = startServer({
    apps: hosted,
    defaultApp: primary.id,
    port: Number(process.env.SERVER_PORT || process.env[`${primary.envPrefix}_SERVER_PORT`] || DEFAULT_PORT),
    schedules: options.schedules,
    board: options.board,
    preferences: options.preferences,
    workspaces: options.workspaces,
    channels: options.channels,
    apiAuth: options.apiAuth,
    onDrain: options.onDrain ?? flushSessionStateOnDrain,
  });
  attachServerKernel(server);
  return server;
}

/**
 * Starts the local API server over the profiles on disk: built-in ones and the user's, including profiles created or
 * edited after startup (see `ProfileManager`). `names` restricts the hosted set and orders it; the first is the default.
 * A profile is built when it is first used, so a broken one is reported then, not at startup.
 */
export function startProfileServer(options: ProfileManagerOptions & { port?: number; schedules?: ScheduleStore; board?: BoardStore; preferences?: PreferenceStore; workspaces?: WorkspaceStore; channels?: ChannelGateway; apiAuth?: ApiAuthenticator; onDrain?: (signal: AbortSignal) => Promise<void> | void } = {}): http.Server {
  if (options.only) {
    if (new Set(options.only).size !== options.only.length) throw new Error(`Application named twice: ${options.only.join(', ')}`);
    const available = [...discoverProfiles(options.roots).profiles.keys()];
    for (const name of options.only) {
      if (!available.includes(name)) throw new Error(`Unknown application "${name}". Available: ${available.join(', ')}`);
    }
  }
  const manager = new ProfileManager(options);
  const names = manager.names();
  if (names.length === 0) throw new Error('No profile found. Built-in profiles live in src/profiles, yours in PIPELINE_PROFILES_DIR (default profiles/).');
  const { profiles } = discoverProfiles(options.roots);
  const banner = names.map((name) => {
    let prefix = name.toUpperCase().replace(/-/g, '_');
    try {
      prefix = resolveManifest(profileChain(name, profiles)).envPrefix;
    } catch {
      // A broken profile is reported when it is first used; its startup line uses the default prefix
    }
    const setting = `${prefix}_ALLOWED_ROOTS`;
    return { name, allowedRoots: resolveAllowedRoots(process.env, prefix), allowedRootsSetting: setting };
  });
  const primary = manager.defaultName();
  const primaryPrefix = banner.find((b) => b.name === primary)!.allowedRootsSetting.replace(/_ALLOWED_ROOTS$/, '');
  // Off unless asked for: agents proposing changes to other agents' prompts is something to switch on knowingly
  // Engine tool proposals are patches for this source tree; they need it (`src/` next to the server, which a build without it lacks)
  const improvements = selfImprovementEnabled()
    ? new ImprovementService(manager.profiles, undefined, { repoRoot: REPO_ROOT, operationNames: () => Object.keys(createWorkflowHost().operations) })
    : undefined;
  useImprovementService(improvements);
  // The assistant hands work to the other profiles through this directory (src/core/a2a); a profile is built when first handed work
  const a2a = createA2ARuntime({
    directory: manager,
    registry: { roots: options.roots },
    // A task that went to the background tells the owner when it ends, through the same alerts (log and webhook) the board uses
    notify: alertsNotifier(alertsFromEnv()),
    // A profile that has been idle a while is released (rebuilt on its next task)
    releaseProfile: (id) => manager.release(id),
  });
  useA2ARuntime(a2a);
  a2a.start();
  const server = startServer({
    directory: manager,
    improvements,
    banner,
    schedules: options.schedules,
    board: options.board,
    preferences: options.preferences,
    workspaces: options.workspaces,
    channels: options.channels,
    apiAuth: options.apiAuth,
    onDrain: options.onDrain ?? flushSessionStateOnDrain,
    port: options.port ??Number(process.env.SERVER_PORT || process.env[`${primaryPrefix}_SERVER_PORT`] || DEFAULT_PORT),
  });
  // The runtime's timer and stores end with the server
  attachServerKernel(server);
  registerServerDisposer(
    server,
    'a2a-runtime',
    () => {
      useA2ARuntime(undefined);
      a2a.stop();
    },
    'feature'
  );
  return server;
}

/** Runs `main` (sync or async) when `moduleUrl` (the caller's `import.meta.url`) is the script node was started with. */
export function runAsEntry(moduleUrl: string, main: () => unknown): void {
  if (process.argv[1] && moduleUrl === pathToFileURL(process.argv[1]).href) {
    Promise.resolve()
      .then(main)
      .catch((err) => {
        console.error(err);
        process.exit(1);
      });
  }
}
