/**
 * Starts a configured server: listens on loopback with the daily log writer attached, restores the working folder, and prints
 * what it is serving. `server/index.ts` re-exports `startServer`, so callers import it from there.
 */
import * as http from 'node:http';
import { restoreWorkspaceRoot } from '../workspace/restore.js';
import { registerDynamicSecretsFromEnv } from '../telemetry/log_sanitizer.js';
import { startResourceSnapshotCollector } from '../telemetry/resource_snapshot.js';
import type { ApiAuthenticator } from './api_auth.js';
import type { AppDirectory, HostedApp } from './app_directory.js';
import type { BoardStore } from '../board/store.js';
import type { Catalog } from './catalog.js';
import type { ChannelGateway } from '../channels/gateway.js';
import type { ImprovementService } from '../improvement/service.js';
import { usePreferenceStore, type PreferenceStore } from '../preferences/store.js';
import type { ScheduleStore } from '../scheduler/store.js';
import type { WorkspaceStore } from '../workspace/store.js';
import { captureConsole } from './console_tee.js';
import { DailyLogWriter, resolveLogDir, resolveLogMode, resolveLogPruneHour, resolveLogRetentionDays } from './log_writer.js';
import { acquireServerLease, markServerLeaseDraining, releaseServerLease, sweepStaleServerLease } from './lease.js';
import { markServerDraining } from './upgrade.js';
import { getServerDrainController } from './http_dispatch.js';
import { assertProductionSecurityBoundaries } from '../security/provenance.js';
import { DEFAULT_PORT, createServer } from './index.js';
import { InitiativeService, describeLlm } from './initiative_service.js';
import { sharedGitHubAuthMonitor } from '../daemon/github_auth_guard.js';
import { ensureServerSubsystemRegistry } from '../subsystems/registry.js';

export interface StartServerOptions {
  /** The one application to host. Give this, or `apps`. */
  service?: InitiativeService;
  port?: number;
  /** Name shown in the startup banner. */
  name?: string;
  /** Folders initiatives may target. Empty means any folder, which the banner says. */
  allowedRoots?: string[];
  /** The setting that fills `allowedRoots`, named in that banner line. */
  allowedRootsSetting?: string;
  /** Published at `GET /api/catalog`, so the UI lists the agents and stages this application really has. */
  catalog?: () => Catalog;
  /** Several applications behind this one server, each with its own banner line. Replaces `service` and its options. */
  apps?: Record<string, HostedApp & { name?: string; allowedRoots?: string[]; allowedRootsSetting?: string }>;
  /** The application answering requests that name none. Defaults to the first of `apps`. */
  defaultApp?: string;
  /** Applications whose set changes while the server runs (`ProfileManager`). Replaces `service` and `apps`. */
  directory?: AppDirectory;
  /** With `directory`: one startup line per entry about the folders its runs may target. */
  banner?: Array<{ name: string; allowedRoots: string[]; allowedRootsSetting: string }>;
  /** Where schedules are kept. Without it scheduling is off. */
  schedules?: ScheduleStore;
  /** Proposed changes to agents. Without it `/api/improvements` answers 404. */
  improvements?: ImprovementService;
  /** Where the Task Board is kept. Without it the board stays in each browser and `/api/board` answers 404. */
  board?: BoardStore;
  /** Where the UI's own choices are kept (active profile, connected folders). Without it they last only as long as the page. */
  preferences?: PreferenceStore;
  /** Where workspace identities and their ledgers are kept. Without it `/api/workspaces` answers 404. */
  workspaces?: WorkspaceStore;
  /** Multi-channel messaging gateway (Telegram, Slack, Discord, Webhooks). Without it `/api/channels` answers 404. */
  channels?: ChannelGateway;
  /** Requests must pass this check (see `api_auth.ts`). Without it only the loopback and header checks apply. */
  apiAuth?: ApiAuthenticator;
  /** Optional hook invoked during graceful SIGTERM/SIGINT drain to flush checkpoints before sockets close. Strictly bounded inside `PIPELINE_DRAIN_GRACE_MS`. */
  onDrain?: (signal: AbortSignal) => Promise<void> | void;
}

/**
 * Runs an `onDrain` checkpoint hook within a strict fraction of `drainGraceMs`
 * (at most 40% of grace or 2000ms) so a slow WAL checkpoint can never stall
 * socket shutdown and provoke a forced `SIGKILL`.
 */
export async function runBoundedDrain(
  onDrain: ((signal: AbortSignal) => Promise<void> | void) | undefined,
  drainGraceMs: number
): Promise<{ timedOut: boolean; elapsedMs: number; budgetMs: number }> {
  const budgetMs = Math.min(2_000, Math.max(200, Math.floor(drainGraceMs * 0.4)));
  if (!onDrain) return { timedOut: false, elapsedMs: 0, budgetMs };
  const startedAt = Date.now();
  const ac = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => onDrain(ac.signal)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          ac.abort(new Error(`onDrain exceeded ${budgetMs}ms budget`));
          resolve();
        }, budgetMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { timedOut, elapsedMs: Date.now() - startedAt, budgetMs };
}

/** Listens on loopback with the daily log writer attached, and prints what it is serving. */
export function startServer(options: StartServerOptions): http.Server {
  assertProductionSecurityBoundaries();
  registerDynamicSecretsFromEnv();
  if (process.env.NODE_ENV !== 'test') {
    sweepStaleServerLease();
  }
  if (options.preferences) {
    usePreferenceStore(options.preferences);
  }
  const { port = DEFAULT_PORT } = options;
  const logWriter = new DailyLogWriter({
    dir: resolveLogDir(),
    mode: resolveLogMode(),
    retentionDays: resolveLogRetentionDays(),
    pruneHour: resolveLogPruneHour(),
  });
  const schedules = options.schedules ? { store: options.schedules } : undefined;
  const board = options.board ? { store: options.board } : undefined;
  // What the terminal shows is what the file records
  const stopConsoleLog = captureConsole(logWriter);

  const banner: Array<{ name: string; allowedRoots: string[]; allowedRootsSetting: string }> = [];
  let server: http.Server;
  if (options.directory) {
    const names = options.directory.names();
    banner.push(...(options.banner ?? names.map((name) => ({ name, allowedRoots: [], allowedRootsSetting: 'allowed roots' }))));
    server = createServer(options.directory, { logWriter, schedules, improvements: options.improvements, board, preferences: options.preferences, workspaces: options.workspaces ? { store: options.workspaces } : undefined, channels: options.channels, apiAuth: options.apiAuth });
  } else if (options.apps) {
    const entries = Object.entries(options.apps);
    if (entries.length === 0) throw new Error('startServer needs at least one application in `apps`');
    for (const [id, app] of entries) {
      banner.push({ name: app.name ?? id, allowedRoots: app.allowedRoots ?? [], allowedRootsSetting: app.allowedRootsSetting ?? 'allowed roots' });
    }
    const hosted = Object.fromEntries(entries.map(([id, { service, catalog }]) => [id, { service, catalog }]));
    server = createServer({ apps: hosted, default: options.defaultApp }, { logWriter, schedules, improvements: options.improvements, board, preferences: options.preferences, workspaces: options.workspaces ? { store: options.workspaces } : undefined, channels: options.channels, apiAuth: options.apiAuth });
  } else {
    if (!options.service) throw new Error('startServer needs a `service`, `apps` or a `directory`');
    banner.push({ name: options.name ?? 'Pipeline', allowedRoots: options.allowedRoots ?? [], allowedRootsSetting: options.allowedRootsSetting ?? 'allowed roots' });
    server = createServer(options.service, { logWriter, catalog: options.catalog, schedules, improvements: options.improvements, board, preferences: options.preferences, workspaces: options.workspaces ? { store: options.workspaces } : undefined, channels: options.channels, apiAuth: options.apiAuth });
  }

  // Runs whose task names no folder work in the one connected last, not in the default workspace, also right after a restart
  const restoredRoot = options.workspaces ? restoreWorkspaceRoot(options.workspaces, banner.map((b) => b.allowedRoots)) : undefined;
  const subsystems = ensureServerSubsystemRegistry(server);
  let leaseInstanceId: string | undefined;
  let stopResourceCollector: (() => void) | undefined;

  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    try {
      const lease = acquireServerLease({ port: boundPort, command: process.argv.join(' '), force: true });
      leaseInstanceId = lease.instanceId;
      subsystems.registerDisposer('server-lease', () => {
        releaseServerLease(leaseInstanceId);
      }, 'server');
    } catch {
      // Non-fatal in read-only or ephemeral test environments
    }
    if (restoredRoot) console.log(`Working folder: ${restoredRoot} (the folder connected last; runs without a folder of their own use it)`);
    const { provider, model } = describeLlm();
    const names = banner.map((b) => b.name).join(' + ');
    console.log(`${names} API listening on http://127.0.0.1:${port}  (LLM: ${provider} / ${model})`);
    const keep = resolveLogRetentionDays();
    const hour = String(resolveLogPruneHour()).padStart(2, '0');
    console.log(
      `Writing ${logWriter.mode} daily logs to ${logWriter.dir} (${keep > 0 ? `keeping ${keep} days, pruned nightly at ${hour}:00` : 'no pruning'})`
    );
    logWriter.startPruning();
    if (options.schedules) console.log('Scheduling on: /api/schedules (PIPELINE_SCHEDULE_DB=off turns it off)');
    if (options.board) console.log('Task Board on the server: /api/board (PIPELINE_BOARD_DB=off keeps the board in the browser)');
    if (options.apiAuth) console.log(`API credentials required: ${options.apiAuth.describe()}. The UI dev server adds the shared token itself; PIPELINE_API_AUTH=off turns this off.`);
    else console.warn('API token NOT required (PIPELINE_API_AUTH=off): any program on this machine can start runs.');
    if (options.channels) console.log('Multi-channel messaging on: /api/channels (webhook endpoint: /api/channels/webhook/:channel)');
    if (options.workspaces) console.log('Workspace identities on the server: /api/workspaces (PIPELINE_WORKSPACE_DB=off keeps them in memory only)');
    if (options.preferences) console.log('UI preferences on the server: /api/preferences (PIPELINE_PREFS_DB=off keeps them for the page only)');
    if (options.improvements) console.log('Self-improvement on: /api/improvements (agents propose, a person approves; PIPELINE_SELF_IMPROVEMENT unset turns it off)');
    for (const b of banner) {
      if (b.allowedRoots.length === 0) {
        console.log(`${b.allowedRootsSetting}=*: ${banner.length > 1 ? `${b.name} initiatives` : 'initiatives'} may target any folder on this machine (unset it to confine them to the workspace).`);
      }
    }
    if (process.env.NODE_ENV !== 'test') {
      stopResourceCollector = startResourceSnapshotCollector();
      sharedGitHubAuthMonitor.start();
      void sharedGitHubAuthMonitor.checkNow().then((gh) => {
        if (gh.authenticated) {
          console.log(`GitHub CLI auth: ready (${gh.source}${gh.restored ? ', auto-restored' : ''})`);
        } else if (gh.installed) {
          console.warn(`GitHub CLI auth: not authenticated (${gh.error ?? 'run pnpm colab:github-auth or set PIPELINE_GH_TOKEN'})`);
        }
      }).catch(() => {});
    }
  });
  // Reuse the server's single-owner DrainController (installed by `createServer`) so
  // both `POST /api/admin/drain` and SIGTERM/SIGINT share one drain state, one in-flight
  // request tracker, and one `subsystems.drainAll()` + `onDrain` checkpoint path.
  const sharedDrain = getServerDrainController(server);
  if (options.onDrain) {
    const onDrainHook = options.onDrain;
    subsystems.registerLifecycle(
      'start-server-on-drain',
      {
        drain: async (signalObj) => {
          const { timedOut, elapsedMs, budgetMs } = await runBoundedDrain(onDrainHook, drainGraceMs);
          if (timedOut) {
            console.warn(
              `[ServerDrain] onDrain checkpoint flush timed out after ${elapsedMs}ms (budget=${budgetMs}ms); proceeding to close sockets.`
            );
          } else if (signalObj?.aborted) {
            console.warn(`[ServerDrain] onDrain aborted after ${elapsedMs}ms.`);
          }
        },
      },
      'server'
    );
  }

  const drainGraceMs = Math.max(500, Number(process.env.PIPELINE_DRAIN_GRACE_MS) || 5_000);
  let signalDrainStarted = false;
  const initiateDrain = (signal: NodeJS.Signals) => {
    if (signalDrainStarted) return;
    signalDrainStarted = true;
    const drainStartedAt = Date.now();
    if (leaseInstanceId) {
      try {
        markServerLeaseDraining({ instanceId: leaseInstanceId, reason: signal, graceMs: drainGraceMs });
      } catch {
        // Non-fatal: still proceed with HTTP/subsystem drain
      }
    }
    const state = sharedDrain
      ? sharedDrain.beginDrain(drainGraceMs)
      : { draining: true, activeRequests: 0, drainMs: drainGraceMs, drainingSince: drainStartedAt };
    if (!sharedDrain) {
      markServerDraining(server);
    }
    console.warn(
      `[ServerDrain] Received ${signal} on 127.0.0.1:${port}; entering drain state ` +
        `(inFlightRequests=${state.activeRequests}, graceMs=${drainGraceMs}). Upstream proxies may observe 503/ECONNREFUSED until respawn completes.`
    );
    const forceTimer = setTimeout(() => {
      const remaining = sharedDrain?.activeRequests ?? 0;
      console.warn(
        `[ServerDrain] Drain grace period (${drainGraceMs}ms) elapsed with inFlightRequests=${remaining}; closing server.`
      );
      server.closeAllConnections?.();
    }, drainGraceMs);
    forceTimer.unref();

    subsystems.registerDisposer(
      'start-server-drain-timer',
      () => {
        clearTimeout(forceTimer);
        const elapsed = Date.now() - drainStartedAt;
        console.log(`[ServerDrain] Clean drain complete in ${elapsed}ms after ${signal}.`);
      },
      'server'
    );

    if (!sharedDrain) {
      void runBoundedDrain((sig) => subsystems.drainAll(sig), drainGraceMs)
        .catch((err) => {
          console.warn(`[ServerDrain] Checkpoint flush hook error: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          server.close(() => clearTimeout(forceTimer));
        });
    }
  };

  const onSigterm = () => initiateDrain('SIGTERM');
  const onSigint = () => initiateDrain('SIGINT');
  if (process.env.NODE_ENV !== 'test') {
    process.once('SIGTERM', onSigterm);
    process.once('SIGINT', onSigint);
  }

  subsystems.registerDisposer(
    'start-server-teardown',
    () => {
      process.removeListener('SIGTERM', onSigterm);
      process.removeListener('SIGINT', onSigint);
      stopResourceCollector?.();
      stopResourceCollector = undefined;
      sharedGitHubAuthMonitor.stop();
      // Anything the shutdown prints still lands in the file; give it a moment to be written before the console is released
      void logWriter.flush().finally(stopConsoleLog);
    },
    'server'
  );
  return server;
}
