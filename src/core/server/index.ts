/**
 * Local API server behind the UI: runs the real ADK pipeline (live LLM, sandboxed fs, rollback,
 * Claude Code) and streams progress to the browser as Server-Sent Events.
 *
 *   GET  /api/health
 *   GET  /api/mcp/catalog                                               (the servers .mcp.json declares: redacted, never started; what to fix in the file)
 *   GET  /api/catalog                                                  (agents, stages and gates the pipeline is made of)
 *   GET  /api/apps                                                     (names of the hosted applications and the default)
 *   GET  /api/profiles                                                 (every profile: status, version, runs; folders that are not profiles)
 *   POST /api/profiles/:id/validate  { files? }                        (dry-run build, optionally of unsaved file contents: what the profile is made of, or what is wrong)
 *   POST /api/profiles/:id/reload                                      (rebuild now; runs already started keep their version)
 *   GET  /api/profile-meta                                             (tools an agent may use, and with ?profile=<id> the personas of that profile; where profiles are stored)
 *   POST /api/profiles  { id, name, from, mode }                       (create a profile by extending or copying another)
 *   DELETE /api/profiles/:id                                           (delete a user profile nothing extends)
 *   GET|PUT /api/profiles/:id/manifest                                 (the profile.yaml; built-in profiles are read-only)
 *   GET  /api/profiles/:id/files                                       (every definition file the profile uses, own or inherited)
 *   GET|PUT|DELETE /api/profiles/:id/file  ?path= | { path, content }  (one definition file; PUT and DELETE act on the profile's own folder)
 *   POST /api/connect                       { folder }                (also gives the folder its workspace identity: a crypto id and a hash-chained ledger of everything done there)
 *   POST /api/workspaces/open               { folder? }               (the identity of a folder without connecting it; the server's own workspace when none is named)
 *   GET  /api/workspaces                                              (every workspace that has been connected)
 *   GET  /api/workspaces/:id                                          (its identity)
 *   GET  /api/workspaces/:id/chain  ?limit=&before=                   (the ledger, newest block first)
 *   GET  /api/workspaces/:id/verify                                   (does every block still hash to what the next one recorded)
 *   GET  /api/workspaces/:id/suggestions  ?kind=prompts|missions&app= (Quick Prompts and Quick Missions made from this workspace, its history and what its people pick)
 *   POST /api/workspaces/:id/feedback  { kind, key, action, category?, title? }  (a suggestion was picked or turned down)
 *   DELETE /api/workspaces/:id/feedback                               (forget what has been learned about what its people pick)
 *   POST /api/initiatives                   { initiative }           -> SSE
 *   POST /api/initiatives/:id/decision      { decision, ... }        -> SSE
 *   GET  /api/initiatives/:id/events?after=N                         -> SSE (re-attach: replays events after N)
 *   GET  /api/preferences                                            (what the UI keeps between visits: the active profile, connected folders, warnings read)
 *   PUT|DELETE /api/preferences/:key  { value }                      (set or forget one; only the keys the UI knows are accepted)
 *   POST /api/preferences/import  { values }                         (one-time move of what a browser kept; never overwrites a value already set)
 *   GET|POST /api/board/tasks  ?app=&since=                          (the Task Board: tasks of the app; `since` is the revision a client already has. The personal assistant's board holds every profile's tasks plus the work it delegated)
 *   POST /api/board/delegations/:taskId/cancel                      (stops work the assistant delegated to another profile)
 *   GET|PATCH|DELETE /api/board/tasks/:id                            (one task; PATCH edits one that is not running, or moves it between Backlog and To Do)
 *   POST /api/board/tasks/:id/run|cancel|decision                    (start it, stop it, or give the approver's verdict; follow a run on /api/initiatives/:id/events)
 *   GET  /api/board/triage[?limit=]                                 (backlog ideas worth putting away, with the reason; suggestions only)
 *   POST /api/board/tasks/:id/archive {reason?}|restore|dismiss-triage (put a backlog idea away, bring it back, or say "keep it" to a suggestion)
 *   POST /api/board/import  { tasks }                                (one-time import of a board kept in the browser)
 *   GET|PUT /api/board/settings                                      (Autopilot's switch, spend limits and the other limits that keep unattended work bounded)
 *   POST /api/board/settings/reset                                   (every limit back to its default)
 *   POST /api/board/budget/extend {amountUsd}                        (add to today's budget only)
 *   POST /api/board/budget/reset                                     (count today's spending from nothing)
 *   GET  /api/board/autopilot                                      (is it on, why it waits, what it is running, what today has cost)
 *   GET|POST /api/board/goals  ?app=                                 (standing goals a person sets: the goal planner adds the next tasks toward them when the board is idle)
 *   GET|PATCH|DELETE /api/board/goals/:id, POST /api/board/goals/:id/plan   (one goal; pause or resume it; ask for its next step now)
 *   GET  /api/board/digest?hours=12[&format=markdown]               (what happened while nobody was looking: what needs a person, what got done and on which branch, what it cost)
 *   POST /api/board/digest/send[?hours=12]                         (post the digest to the alerts webhook now, to try it)
 *   GET  /api/board/alerts                                       (what needs a person: runs waiting at the gate, a stalled Autopilot, provider trouble; also POSTed to PIPELINE_ALERT_WEBHOOK)
 *   GET|POST /api/schedules  ?app=                                   (scheduled and recurring initiatives: once, every N, cron)
 *   GET|PATCH|DELETE /api/schedules/:id                              (one schedule, with its firing history)
 *   POST /api/schedules/:id/run                                      (fire it now, off its timetable)
 *   GET  /api/improvements  ?profile=&status=&level=                 (proposed changes to agents; only when PIPELINE_SELF_IMPROVEMENT=1)
 *   GET  /api/improvements/:id                                       (one proposal, with the diff against the file as it is now)
 *   POST /api/improvements/:id/approve|reject|rollback  { decidedBy?, note? }   (a person decides; approving writes the profile)
 *   GET  /api/improvements/:id/patch                                 (an engine tool proposal's patch, to apply by hand with git apply)
 *   POST /api/improvements/:id/applied  { decidedBy?, note? }        (records that a person applied an engine tool patch by hand)
 *   GET  /api/graphify/stats     POST /api/graphify/{query,dependencies,path}
 *   GET  /api/mnemory/{status,health}   POST /api/mnemory/{recall,remember}
 *   DELETE /api/mnemory/memories/:id    POST /api/mnemory/reset  { confirm: "RESET" }  (hard reset: memories, artifacts, lessons)
 *   GET|POST /api/delegation/threads    GET /api/delegation/threads/:id
 *   POST /api/delegation/threads/:id/{messages,resolve,escalate}
 *   POST /api/delegation/delegate       POST /api/delegation/routines/execute
 *   GET  /api/daemon/{status,health}    POST /api/daemon/poller/trigger   POST /api/daemon/github/webhook
 *
 * Bound to loopback, same-origin only (the Vite dev server proxies /api here).
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { envInt, PRIMARY_SLM_BASE_URL, PRIMARY_SLM_MODEL, SECONDARY_SLM_BASE_URL, SECONDARY_SLM_MODEL } from '../config/env.js';
import { IdleWorkController, idleWorkSettings } from '../runtime/idle_work.js';
import { registerActivitySource, shouldDeferBackgroundWork } from '../models/vram_policy.js';
import { createFailurePostmortemJobs, localModelCall } from '../runtime/idle_jobs.js';
import { createBoardGroomingJob } from '../runtime/idle_board.js';
import { createFrictionSynthesisJob } from '../runtime/idle_friction.js';
import { WORKSPACE_PATH } from '../config/env_defaults.js';
import { createAstRefreshJob, createLessonSynthesisJob, createMemoryCompactionJob, createModelWarmupJob } from '../runtime/idle_dream.js';
import { idleStoreFromEnv } from '../runtime/idle_store.js';
import { getImprovementStore } from '../improvement/store.js';
import { sanitizeLogValue, registerDynamicSecretsFromEnv } from '../telemetry/log_sanitizer.js';
import { runWithTenant } from '../tenancy/tenant_context.js';
import { defaultRateLimiter } from './rate_limiter.js';
import { PIPELINE_DEFAULT_TENANT_ID } from '../config/env.js';
import { dispatchCustomRoute, loadCustomRoutes } from './routes/index.js';
import { API_HANDLERS, APP_HEADER, NEXT, type ApiContext, type ApiDeps } from './api/index.js';
import { describeOutcome, describeRequest, describeRunError } from './api/describe.js';
import { InitiativeService, ServiceError, onRunSpend, type ApprovalDecisionInput } from './initiative_service.js';
import { staticDirectory, type AppDirectory, type HostedApp } from './app_directory.js';
import { KnowledgeService } from './knowledge_service.js';
import type { ServerEvent } from './context.js';
import type { Catalog } from './catalog.js';
import type { DailyLogWriter } from './log_writer.js';
import { closeDecisionReceiptStore } from '../telemetry/decision_receipts.js';
import { RunJournal } from './run_journal.js';
import { RunCancelledError } from '../pipelines/engine.js';
import { triggerAutoHealAfterCrash } from '../improvement/auto_heal.js';
import { Scheduler, type ScheduleLauncher, type SchedulerOptions } from '../scheduler/scheduler.js';
import type { ScheduleStore } from '../scheduler/store.js';
import type { ImprovementService } from '../improvement/service.js';
import { BoardService, runCostUsd, useBoardService, type BoardLauncher, type BoardLaunchResult } from '../board/service.js';
import type { BoardStore } from '../board/store.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { reapOrphanedWorktrees } from '../runtime/worktree.js';
import { Autopilot, type AutopilotOptions } from '../board/autopilot.js';
import { Alerts, alertsFromEnv } from '../board/alerts.js';
import { parseDigestTime } from '../board/digest.js';
import type { PreferenceStore } from '../preferences/store.js';
import { WorkspaceService } from '../workspace/service.js';
import type { WorkspaceStore } from '../workspace/store.js';
import { rootKey } from '../workspace/identity.js';
import { getLessonStore } from '../memory/lessons.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { hippocampus } from '../memory/hippocampus.js';
import { ChannelGateway } from '../channels/gateway.js';
import { startServerPresence, serveSockets } from '../presence/server.js';
import { startServerTrust } from '../trust/runtime.js';
import { startServerHome } from '../home/runtime.js';
import { observeRoutines } from '../presence/announce.js';
import { getPresenceBus } from '../presence/bus.js';
import { startChatPrimer } from '../channels/chat_primer.js';
import { isPrimarySlmBusy } from '../channels/slm_dispatcher.js';
import { getSlmScheduler } from '../models/slm_lanes.js';
import { isLocalRequest } from './local_origin.js';
import { getSharedDaemon } from '../daemon/index.js';
import type { ApiAuthenticator, ApiPrincipal } from './api_auth.js';
import { getEntity, metaRoutineStore, translateEventToThought } from '../entity/index.js';
import { getDbDir } from '../utils/sqlite_file.js';

/** The port the API listens on (`SERVER_PORT`; a profile's own `<PREFIX>_SERVER_PORT` is honoured when it is unset). */
export const DEFAULT_PORT = envInt('SERVER_PORT', 8787);
export const CLIENT_HEADER = 'x-pipeline-client';
export { APP_HEADER };
/** The largest request body the API accepts (`PIPELINE_MAX_BODY_BYTES`). */
const MAX_BODY_BYTES = envInt('PIPELINE_MAX_BODY_BYTES', 1024 * 1024);

export const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(sanitizeLogValue(body)));
};

/**
 * Sends a body as it is. `sendJson` redacts text that looks like a secret, which is right for logs and run reports but
 * would change a file the editor is showing, and saving that back would write the redaction to disk.
 */
export const sendJsonUnredacted = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

/** The body exactly as it arrived, and parsed: a webhook signature is over the bytes, which parsing and re-serializing would change. */
export async function readJsonWithRaw(req: http.IncomingMessage): Promise<{ raw: Buffer; json: any }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new ServiceError(413, 'Request body too large');
    }
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks);
  if (size === 0) return { raw, json: {} };
  try {
    return { raw, json: JSON.parse(raw.toString('utf-8')) };
  } catch {
    throw new ServiceError(400, 'Body must be valid JSON');
  }
}

export async function readJson(req: http.IncomingMessage): Promise<any> {
  return (await readJsonWithRaw(req)).json;
}

export { describeRequest, describeRunError, describeOutcome };

export interface ServerServices {
  knowledge?: KnowledgeService;
  /** When set, initiative runs are also written to the daily log file. Off by default. */
  logWriter?: DailyLogWriter;
  /** Where run events are kept so a dropped stream can be re-attached. Defaults to a fresh in-memory journal. */
  journal?: RunJournal;
  /** Describes the agents and workflow stages the application runs. Without it `GET /api/catalog` answers 404. */
  catalog?: () => Catalog;
  /**
   * Scheduled and recurring initiatives. Without it `/api/schedules` answers 404. The scheduler starts when the server
   * starts listening and stops when it closes; `autoStart: false` leaves the clock to the caller (tests).
   */
  schedules?: { store: ScheduleStore; autoStart?: boolean } & Partial<Omit<SchedulerOptions, 'store' | 'launcher'>>;
  /** Proposed changes to agents, for a person to approve. Without it `/api/improvements` answers 404. */
  improvements?: ImprovementService;
  /**
   * The Task Board, kept here so every browser sees the same one. Without it `/api/board` answers 404. Autopilot starts when
   * the server starts listening and stops when it closes; `autoStart: false` leaves its clock to the caller (tests).
   */
  board?: { store: BoardStore; autoStart?: boolean; alerts?: Alerts } & Partial<
    Pick<AutopilotOptions, 'now' | 'tickMs' | 'leaseMs' | 'maxConsecutiveFailures' | 'maxProviderFailures' | 'providerBackoffMs' | 'followUpMs' | 'log'>
  >;
  /** What the UI keeps between visits, so it is the same in every browser. Without it `/api/preferences` answers 404. */
  preferences?: PreferenceStore;
  /** Workspace identities and their ledgers, and the suggestions made for them. Without it `/api/workspaces` answers 404 and `/api/connect` gives no identity. */
  workspaces?: { store: WorkspaceStore };
  /** Multi-channel messaging gateway (Telegram, Slack, Discord, Webhooks). */
  channels?: ChannelGateway | { gateway: ChannelGateway; autoStart?: boolean };
  /**
   * When set, every request except the webhooks must pass it (`x-pipeline-token`, or a bearer `Authorization`; see `api_auth.ts`).
   * Absent: the loopback and header checks alone apply (what the tests use).
   */
  apiAuth?: ApiAuthenticator;
}

export type { HostedApp, AppDirectory } from './app_directory.js';

/** Several applications behind one server. Each request picks one (see `APP_HEADER`); `default` answers the rest. */
export interface HostedApps {
  apps: Record<string, HostedApp>;
  /** Defaults to the first application. */
  default?: string;
}

function isDirectory(target: unknown): target is AppDirectory {
  return !!target && typeof (target as AppDirectory).get === 'function' && typeof (target as AppDirectory).names === 'function';
}

function directoryOf(target: InitiativeService | HostedApps | AppDirectory, services: ServerServices): AppDirectory {
  if (target instanceof InitiativeService) return staticDirectory({ default: { service: target, catalog: services.catalog } });
  if (isDirectory(target)) return target;
  return staticDirectory(target.apps, target.default);
}

/**
 * The HTTP surface. Give it one `InitiativeService`, `{ apps }` to host several applications in one process, or an
 * `AppDirectory` whose set of applications changes while it runs (`ProfileManager`);
 * routes are the same either way and act on the application the request names, falling back to the one that owns the
 * initiative in the path (a decision goes to the run it belongs to) and then to the default.
 */
export function createServer(target: InitiativeService | HostedApps | AppDirectory, services: ServerServices = {}): http.Server {
  registerDynamicSecretsFromEnv();
  const knowledge = services.knowledge ?? new KnowledgeService();
  const logWriter = services.logWriter;
  const journal = services.journal ?? new RunJournal();
  const directory = directoryOf(target, services);

  /**
   * Runs an initiative on behalf of the scheduler or the board the way the HTTP handler runs a submitted one: journalled
   * (so the UI can attach) and logged. With a decision it resumes the initiative waiting at the gate instead. It never
   * rejects: a failed run comes back as `error`, with what the run said before it failed.
   */
  const runRecorded = (
    appName: string,
    initiative: Record<string, unknown>,
    component: 'Scheduler' | 'Board',
    decision?: ApprovalDecisionInput,
    unattended = component === 'Scheduler'
  ): Promise<BoardLaunchResult> => {
    const initiativeId = String(initiative.initiativeId);
    const { service } = (decision ? directory.holding(initiativeId) : undefined) ?? directory.get(appName);
    const runTag = randomUUID().slice(0, 8);
    const run = journal.open(initiativeId);
    const events: BoardLaunchResult['events'] = [];
    const entity = getEntity();
    const emit = (event: ServerEvent) => {
      logWriter?.writeEvent(event, runTag);
      run.push(event.type, event);
      events.push({ at: Date.now(), event });
      const thought = translateEventToThought(event, { currentTaskTitle: (initiative as any)?.title });
      if (thought) {
        entity.monologue.think(thought.text, { state: thought.state, tone: thought.tone });
      }
    };
    logWriter?.write({
      level: 'info',
      component,
      message: decision ? `decision received for initiative ${initiativeId}` : `${component === 'Scheduler' ? 'scheduled' : 'board'} ${describeRequest(initiative)}`,
      runId: runTag,
    });
    return (async (): Promise<BoardLaunchResult> => {
      try {
        const report = decision ? await service.decide(initiativeId, decision, emit) : await service.submit(initiative, emit, { unattended });
        logWriter?.write({ level: report.status === 'FAILED_EXECUTION' ? 'error' : 'info', component: 'Server', message: describeOutcome(report), runId: runTag });
        run.finish('result', report);
        if (report.status === 'FAILED_EXECUTION') {
          void triggerAutoHealAfterCrash(directory, { initiativeId, profile: appName, report, runId: runTag, title: (initiative as any)?.title }, logWriter).catch(() => {});
        }
        return { report, events };
      } catch (err: any) {
        logWriter?.write({ component: 'Server', runId: runTag, ...describeRunError(err) });
        run.finish('error', { message: err?.message ?? String(err), ...(err instanceof RunCancelledError && { cancelled: true }) });
        if (!(err instanceof RunCancelledError) && !(err instanceof ServiceError && err.status < 500)) {
          void triggerAutoHealAfterCrash(directory, { initiativeId, profile: appName, error: err, runId: runTag, title: (initiative as any)?.title }, logWriter).catch(() => {});
        }
        return { error: err, events };
      }
    })();
  };

  const launcher: ScheduleLauncher = {
    defaultApp: () => directory.defaultName(),
    validate: (app, initiative) => void directory.get(app).service.preflight(initiative),
    isActive: (initiativeId) => directory.holding(initiativeId) !== undefined,
    async launch(app, initiative) {
      // A schedule fires with nobody watching, so it spends from the same daily budget as Autopilot and stops when it is used up
      const budget = services.board?.store;
      if (budget) {
        const now = Date.now();
        const limit = budget.dailyLimit(now);
        if (budget.spentToday(now) >= limit) {
          throw new ServiceError(429, `Today's budget of $${limit} is used up, so this scheduled run did not start. It resets tomorrow, or extend the budget on the board.`);
        }
      }
      const { report, error } = await runRecorded(app, initiative, 'Scheduler');
      if (error !== undefined) throw error;
      return { status: report!.status, summary: describeOutcome(report!) };
    },
  };
  const scheduler = services.schedules
    ? new Scheduler({
        ...services.schedules,
        launcher,
        log: services.schedules.log ?? ((level, message) => logWriter?.write({ level, component: 'Scheduler', message })),
      })
    : undefined;
  const needScheduler = (): Scheduler => {
    if (!scheduler) throw new ServiceError(404, 'Scheduling is turned off on this server');
    return scheduler;
  };

  const boardLauncher: BoardLauncher = {
    defaultApp: () => directory.defaultName(),
    validate: (app, initiative) => void directory.get(app).service.preflight(initiative),
    assignableAgents: (app) => directory.get(app).service.assignableAgents(),
    hasGate: (app) => directory.get(app).service.humanApproval !== 'none',
    getApprovalDiff: (app, initiativeId) => directory.get(app).service.getApprovalDiff(initiativeId),
    activeRuns: () => directory.runningCount(),
    planFollowUps: (app, prompt, workspaceRoot) => directory.get(app).service.planFollowUps({ prompt, workspaceRoot }),
    planGoal: (app, prompt, workspaceRoot) => directory.get(app).service.planGoal({ prompt, workspaceRoot }),
    launch: (app, initiative, decision, options) => runRecorded(app, initiative, 'Board', decision, options?.unattended === true),
    isActive: (initiativeId) => directory.holding(initiativeId) !== undefined,
    cancel(initiativeId) {
      const holder = directory.holding(initiativeId);
      if (!holder) throw new ServiceError(404, `Initiative '${initiativeId}' is not running and not waiting for a decision`);
      const result = holder.service.cancel(initiativeId);
      // A schedule's firing that is discarded at the gate is told here, the same as on the initiative's own route
      if (result.status === 'CANCELLED') scheduler?.recordOutcome(initiativeId, { error: new RunCancelledError() });
      return result;
    },
  };
  // Where a person hears that unattended work needs them: the log, the board, and a webhook when PIPELINE_ALERT_WEBHOOK is set
  const alerts = services.board
    ? (services.board.alerts ?? alertsFromEnv(process.env, (level, message) => logWriter?.write({ level, component: 'Alerts', message })))
    : undefined;
  const board = services.board
    ? new BoardService({
        store: services.board.store,
        launcher: boardLauncher,
        alerts,
        digestAt: process.env.PIPELINE_DIGEST_AT,
        // The planner is shown what went wrong before on this kind of work, and what the owner prefers: the run's own artifacts and
        // the board are already in what it reads, so those lobes are left out
        recallMemory: async (query, workspace) =>
          hippocampus.formatReference(await hippocampus.assembleContext({ text: query, workspace, lobes: ['lessons', 'preferences', 'memories'] }), 1500),
        log: (level, message) => logWriter?.write({ level, component: 'Board', message }),
      })
    : undefined;
  const digestSetting = process.env.PIPELINE_DIGEST_AT?.trim();
  if (board && digestSetting && !/^(off|0|false)$/i.test(digestSetting)) {
    if (!parseDigestTime(digestSetting)) logWriter?.write({ level: 'warn', component: 'Board', message: `PIPELINE_DIGEST_AT='${digestSetting}' is not a time like 07:00, so no morning digest is sent` });
    else if (!board.digestScheduled) logWriter?.write({ level: 'warn', component: 'Board', message: 'PIPELINE_DIGEST_AT is set but PIPELINE_ALERT_WEBHOOK is not, so no morning digest is sent' });
  }
  // The agents' board tools talk to the board of the server that was started last, as the lesson and improvement stores do
  const entity = getEntity();
  if (board) {
    useBoardService(board);
    entity.attachServices({ board, store: services.board?.store, directory, alerts, routineStore: observeRoutines(metaRoutineStore(getImprovementStore)) });
    entity.startHeartbeat();
  }
  // The owner's standing permissions for the approval gate; a budget they approve wakes Autopilot
  let wakeAutopilot = (): void => undefined;
  const trust = startServerTrust({ board, store: services.board?.store, profiles: () => directory.names(), directory, wake: () => wakeAutopilot(), log: (level, message) => logWriter?.write({ level, component: 'Trust', message }) });
  // Seraph's hands in the house, when Home Assistant is set up: what waits for the owner is settled with the rest of what waits
  const home = startServerHome({ trust, log: (level, message) => logWriter?.write({ level, component: 'Home', message }) });
  const autopilot =
    board && services.board
      ? new Autopilot({
          ...services.board,
          board,
          store: services.board.store,
          launcher: boardLauncher,
          alerts,
          trust,
          onIdle: async () => {
            await entity.idle();
          },
          log: services.board.log ?? ((level, message) => logWriter?.write({ level, component: 'Autopilot', message })),
        })
      : undefined;
  wakeAutopilot = () => autopilot?.wake();
  // A workspace that fails its check switches Autopilot off (and says why), so it cannot go on piling work onto a broken tree
  if (autopilot) entity.attachServices({ suspendAutopilot: (reason) => autopilot.halt(reason) });
  const needBoard = (): BoardService => {
    if (!board) throw new ServiceError(404, 'The server-side board is turned off on this server');
    return board;
  };

  // Workspaces: what a folder has been through is read from the board, the lessons and the memory client as it is asked for
  const workspaces = services.workspaces
    ? new WorkspaceService(services.workspaces.store, {
        tasks: (root) => board?.tasks().filter((t) => t.workspaceRoot && rootKey(t.workspaceRoot) === rootKey(root)) ?? [],
        lessons: (root) => getLessonStore().recent(root, 20),
        artifacts: () => mnemoryClient.listArtifacts(),
        memories: () => mnemoryClient.listMemories(),
        presets: (app) => {
          try {
            return directory.get(app || directory.defaultName()).catalog?.().presets ?? [];
          } catch {
            return [];
          }
        },
      })
    : undefined;
  const needWorkspaces = (): WorkspaceService => {
    if (!workspaces) throw new ServiceError(404, 'Workspace identities are turned off on this server');
    return workspaces;
  };
  const ledgerListeners: Array<() => void> = [];
  if (workspaces && board) {
    const swallow = (what: string, fn: () => unknown) => {
      // The ledger is a record of the work, never a condition of it: a failure to write it is logged and the work goes on
      void Promise.resolve()
        .then(fn)
        .catch((err) => logWriter?.write({ level: 'warn', component: 'Workspace', message: `could not write ${what} to the ledger: ${err?.message ?? err}` }));
    };
    ledgerListeners.push(board.onCreated((task) => swallow(`creation of ${task.id}`, () => workspaces.recordTaskCreated(task))));
    ledgerListeners.push(
      board.onSettled((event) =>
        swallow(`end of ${event.taskId}`, () => {
          const task = board.get(event.taskId);
          return workspaces.recordTaskSettled(task, event);
        })
      )
    );
  }

  const needImprovements = (): ImprovementService => {
    if (!services.improvements) throw new ServiceError(404, 'Self-improvement is turned off on this server (set PIPELINE_SELF_IMPROVEMENT=1)');
    return services.improvements;
  };

  const channelsConfig = services.channels
    ? ('gateway' in services.channels ? services.channels : { gateway: services.channels, autoStart: true })
    : undefined;
  const channelsGateway = channelsConfig?.gateway;
  if (channelsGateway?.activity) {
    registerActivitySource(channelsGateway.activity);
  }
  // Quiet hours: with channels to listen to and PIPELINE_IDLE_WORK=1, the local models do maintenance while nobody is talking
  // to them and step aside the moment somebody does. The scout is the small model (Ollama), the architect the large one (LM Studio).
  const idleSettings = idleWorkSettings();
  // What the quiet-hours jobs have worked out and when each last ran, kept across restarts (PIPELINE_IDLE_DB)
  const idleStore = channelsGateway && idleSettings.enabled ? idleStoreFromEnv() : undefined;
  const idleWork =
    channelsGateway && idleSettings.enabled
      ? new IdleWorkController({
          store: idleStore,
          activity: channelsGateway.activity,
          idleAfterMs: idleSettings.idleAfterMs,
          pollMs: idleSettings.pollMs,
          slots: idleSettings.slots,
          busy: () => directory.runningCount() > 0 || shouldDeferBackgroundWork().defer,
          log: (level, message) => logWriter?.write({ level, component: 'IdleWork', message }),
        })
      : undefined;
  if (idleWork && idleStore) {
    const scout = localModelCall({ baseUrl: SECONDARY_SLM_BASE_URL, model: SECONDARY_SLM_MODEL });
    const architect = localModelCall({ baseUrl: PRIMARY_SLM_BASE_URL, model: PRIMARY_SLM_MODEL });
    for (const job of createFailurePostmortemJobs({
      runs: () => getImprovementStore().recentRunsAll(50, { excludeSelfMaintenance: true }),
      lessons: () => getLessonStore(),
      scout,
      architect,
      store: idleStore,
    })) {
      idleWork.register(job);
    }
    // The dreaming: lessons generalized, code graphs refreshed after runs changed files, duplicate memories merged
    idleWork.register(createLessonSynthesisJob({ lessons: () => getLessonStore(), architect, store: idleStore }));
    idleWork.register(createAstRefreshJob({ runs: () => getImprovementStore().recentRunsAll(100), store: idleStore }));
    idleWork.register(createModelWarmupJob());
    idleWork.register(createMemoryCompactionJob({ memory: mnemoryClient }));
    // Briefs and evidence-backed friction proposals for the backlog; strictly read-only, never auto-executed
    if (board) {
      idleWork.register(createBoardGroomingJob({ backlog: () => board.tasksWithStatus('backlog'), scout, architect, store: idleStore }));
      idleWork.register(
        createFrictionSynthesisJob({
          lessons: () => getLessonStore(),
          tasks: () => board.snapshot().tasks,
          createBacklogTask: (card) =>
            board.create(directory.defaultName(), {
              ...card,
              origin: 'agent',
              requestedBy: 'idle-friction',
              status: 'backlog',
            }),
          architect,
          store: idleStore,
          workspaceRoot: WORKSPACE_PATH,
        })
      );
    }
  }
  if (channelsGateway) {
    channelsGateway.attachServices({
      board,
      launcher: boardLauncher,
      scheduler,
      alerts,
      defaultApp: directory.defaultName(),
      directory,
    });
  }
  // The chat model reads the start of its prompt while nobody is talking (PIPELINE_CHAT_PRIME=0 turns it off)
  const primer = startChatPrimer({
    activity: channelsGateway?.activity,
    bus: getPresenceBus(),
    busy: () => directory.runningCount() > 0 || isPrimarySlmBusy() || getSlmScheduler().snapshot().engines.primary.inFlight.length > 0,
    log: (level, message) => logWriter?.write({ level, component: 'ChatPrimer', message }),
  });
  const presence = startServerPresence({ board, alerts, scheduler, gateway: channelsGateway, graphStore: idleStore, logWriter });

  const deps: ApiDeps = {
    services,
    directory,
    knowledge,
    journal,
    logWriter,
    entity,
    scheduler,
    board,
    alerts,
    autopilot,
    workspaces,
    channelsGateway,
    idleWork,
    idleStore,
    needScheduler,
    needBoard,
    needWorkspaces,
    needImprovements,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const isHealthCheck = req.method === 'GET' && url.pathname === '/api/health';
      const isGithubAuthFrame = req.method === 'GET' && url.pathname === '/api/auth/github/frame';
      const isChannelWebhook = req.method === 'POST' && url.pathname.startsWith('/api/channels/webhook/');
      const isDaemonWebhook = req.method === 'POST' && url.pathname === '/api/daemon/github/webhook';
      const isExternalWebhook = isChannelWebhook || isDaemonWebhook;

      // CSRF / DNS-rebinding guard: only same-machine pages may drive a server that can write files (unless external webhook)
      let principal: ApiPrincipal | undefined;
      if (!isExternalWebhook) {
        if (!isLocalRequest({ host: req.headers.host, origin: req.headers.origin, 'x-forwarded-for': req.headers['x-forwarded-for'] }, req.socket.remoteAddress)) {
          return sendJson(res, 403, { error: 'Forbidden origin' });
        }
        // Same-origin iframe navigations cannot attach custom headers; frame-ancestors 'self' + isLocalRequest + apiAuth protect it
        if (!isGithubAuthFrame && req.headers[CLIENT_HEADER] !== 'ui') {
          return sendJson(res, 403, { error: `Missing ${CLIENT_HEADER} header` });
        }
        // The header above is a constant any program can send; the token is what says the caller was let in
        if (services.apiAuth) {
          principal = await services.apiAuth.authenticate(req.headers);
          if (!principal) {
            return sendJson(res, 401, { error: `Missing or invalid credentials: send ${services.apiAuth.describe()}` });
          }
        }
      }

      // Explicit tenant binding via AsyncLocalStorage for incoming requests
      const tenantHeader = typeof req.headers['x-pipeline-tenant-id'] === 'string' ? req.headers['x-pipeline-tenant-id'].trim() : '';
      const tenantId = principal?.tenantId || (services.apiAuth ? PIPELINE_DEFAULT_TENANT_ID : (tenantHeader || PIPELINE_DEFAULT_TENANT_ID));

      return await runWithTenant({ tenantId, userId: principal?.subject, roles: principal?.roles, principal }, async () => {
        // Rate limiting middleware: partitioned by tenantId and userId (or client IP)
        if (!isHealthCheck) {
          const clientIdentifier = principal?.subject || req.socket.remoteAddress || 'anonymous';
          const rl = await defaultRateLimiter.check(tenantId, clientIdentifier);
          res.setHeader('X-RateLimit-Limit', defaultRateLimiter.maxRequests);
          res.setHeader('X-RateLimit-Remaining', rl.remaining);
          res.setHeader('X-RateLimit-Reset', rl.resetSeconds);
          if (!rl.allowed) {
            res.setHeader('Retry-After', rl.resetSeconds);
            return sendJson(res, 429, {
              error: 'Too Many Requests: Rate limit exceeded',
              retryAfterSeconds: rl.resetSeconds,
            });
          }
        }

        // A person acting in the UI (starting a run, deciding, editing the board) counts as someone speaking, so quiet-hours work steps
        // aside. Reading does not: the UI polls with GETs on a timer, and that would keep the system "busy" for as long as a tab is open.
        // Webhooks are not the UI; the ones that carry a person's message reach the gateway, which records them itself.
        if (!isExternalWebhook && url.pathname.startsWith('/api/') && req.method && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
          channelsGateway?.activity.touch('http');
        }

        const route = `${req.method} ${url.pathname}`;

        /** The application a request is for: the one it names, else the one holding `initiativeId`, else the default. */
        const pick = (initiativeId?: string): HostedApp => {
          const asked = url.searchParams.get('app') || (req.headers[APP_HEADER] as string | undefined);
          if (asked) return directory.get(asked);
          if (initiativeId) {
            const holder = directory.holding(initiativeId);
            if (holder) return holder;
          }
          return directory.get(directory.defaultName());
        };

        const rq: ApiContext = { req, res, url, route, pick, sendJson, sendJsonUnredacted, readJson, readJsonWithRaw, isChannelWebhook };
        for (const handle of API_HANDLERS) {
          if ((await handle(rq, deps)) !== NEXT) return;
        }

        // Check custom / pluggable server routes
        const handledCustom = await dispatchCustomRoute(req, res, {
          services,
          directory,
          pick,
          sendJson,
          sendJsonUnredacted,
          readJson,
          url,
          req,
          res,
        });
        if (handledCustom) return;

        return sendJson(res, 404, { error: 'Not found' });
      });
    } catch (err: any) {
      const status = err instanceof ServiceError ? err.status : 500;
      if (res.headersSent) {
        req.socket?.destroy();
        return void res.end();
      }
      const body =
        err instanceof ServiceError
          ? { error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }
          : { error: err?.message ?? String(err) };
      sendJson(res, status, body);
      if (status === 413) res.on('finish', () => req.socket?.destroy());
      return;
    }
  });

  // The entity's whole cognitive stream (heartbeat, dreams, reflection, perception as well as run thoughts) goes to the file too
  const stopThoughtLog = logWriter ? entity.monologue.onThought((thought) => logWriter.writeThought({ ...thought, at: thought.timestamp })) : undefined;
  // Runs the board did not launch (a person at the UI, a schedule, the entity's own routines) spend from the same daily budget: the
  // board charges the ones it launched itself when they settle, so a run that is one of its tasks is left to it
  if (services.board) {
    const budget = services.board.store;
    const stopSpend = onRunSpend((e) => {
      if (e.usage.totalTokens <= 0 || budget.get(e.initiativeId)) return;
      budget.addExternalSpend({
        initiativeId: e.initiativeId,
        profile: e.profile,
        source: e.unattended ? 'unattended' : 'ui',
        status: e.status,
        startedAt: e.startedAt,
        finishedAt: e.finishedAt,
        tokens: e.usage.totalTokens,
        costUsd: runCostUsd(e.usage, budget.settings().usdPerMillionTokens),
      });
    });
    server.on('close', stopSpend);
  }
  server.on('close', () => {
    ledgerListeners.forEach((stop) => stop());
    stopThoughtLog?.();
    entity.stopHeartbeat();
    // Before the idle store closes below: a live graph refresh writes its time there
    void presence?.stop();
    void primer?.stop();
    home?.stop();
    trust?.close();
    closeDecisionReceiptStore();
  });
  serveSockets(server, { presence, gateway: channelsGateway, authenticate: services.apiAuth });
  if (scheduler && services.schedules?.autoStart !== false) {
    server.on('listening', () => scheduler.start());
    server.on('close', () => scheduler.stop());
  }
  // What the last shutdown left running, or waiting for a decision that can no longer come, is closed once the server is up. This
  // does not wait for Autopilot's lease: a lease from a process that was just killed lasts a minute, and a dead run must not show as running that long
  if (board) {
    server.on('listening', () => {
      void Promise.resolve()
        .then(async () => {
          board.reconcile();
          if (process.env.VITEST) return;
          const bStore = services.board?.store;
          const activeTaskIds = new Set([
            ...(bStore?.running().map((t) => t.id) ?? []),
            ...(bStore?.awaitingApproval().map((t) => t.id) ?? []),
          ]);
          const reaped = await reapOrphanedWorktrees(getWorkspaceRoot(), { activeTaskIds });
          if (reaped.removedWorktrees.length > 0 || reaped.removedBranches.length > 0) {
            logWriter?.write({
              level: 'info',
              component: 'Worktree',
              message:
                `Reaped ${reaped.removedWorktrees.length} orphaned worktree(s) and ${reaped.removedBranches.length} empty branch(es)` +
                (reaped.keptBranchesWithCommits.length > 0 ? ` (kept ${reaped.keptBranchesWithCommits.length} branch(es) with commits)` : ''),
            });
          }
        })
        .catch(() => undefined);
    });
  }
  if (autopilot && services.board?.autoStart !== false) {
    server.on('listening', () => autopilot.start());
    server.on('close', () => autopilot.stop());
  }
  if (idleWork) {
    server.on('listening', () => idleWork.start());
    // The idle-state database is closed once the jobs that use it have stopped: an open file also blocks removing it on Windows
    server.on('close', () => void idleWork.stop().finally(() => idleStore?.close()));
  }
  if (channelsGateway && channelsConfig?.autoStart !== false) {
    server.on('listening', () => void channelsGateway.start().catch((err) => logWriter?.write({ level: 'warn', component: 'Channels', message: `failed to start channel gateway: ${err}` })));
    server.on('close', () => void channelsGateway.stop().catch(() => undefined));
  }

  const daemon = getSharedDaemon({
    pollers: {
      github: {
        repo: process.env.GITHUB_REPOSITORY,
        token: process.env.GITHUB_TOKEN,
        webhookSecret: process.env.GITHUB_WEBHOOK_SECRET,
        pollIntervalMs: Number(process.env.GITHUB_POLL_INTERVAL_MS || 60000),
      },
      email: {
        host: process.env.EMAIL_HOST,
        port: Number(process.env.EMAIL_PORT || 993),
        user: process.env.EMAIL_USER,
        password: process.env.EMAIL_PASSWORD,
        pollIntervalMs: Number(process.env.EMAIL_POLL_INTERVAL_MS || 60000),
      },
    },
    taskDispatcher: async (task) => {
      entity.perceive('daemon', `Dispatched event task "${task.title}"`, { source: task.source, metadata: task.metadata });
      if (board) {
        const created = board.create(directory.defaultName(), {
          title: task.title,
          description: task.description,
          origin: 'agent',
          requestedBy: task.source,
        });
        return created.id;
      }
      return undefined;
    },
  });
  daemon.attachServer(server);
  if (process.env.PIPELINE_DAEMON === '1' || process.env.GITHUB_REPOSITORY || process.env.EMAIL_HOST) {
    server.on('listening', () => void daemon.start().catch((err) => logWriter?.write({ level: 'warn', component: 'Daemon', message: `failed to start background daemon: ${err}` })));
    server.on('close', () => void daemon.stop().catch(() => undefined));
  }

  const customRoutesPath = fileURLToPath(new URL('./routes', import.meta.url));
  server.on('listening', () => void loadCustomRoutes(customRoutesPath).catch(() => undefined));

  const crashFile = process.env.PIPELINE_CRASH_FILE?.trim() || path.join(getDbDir(), 'last_crash.json');
  server.on('listening', () => handlePriorCrashRecovery(crashFile, directory, logWriter, autopilot));
  return server;
}

/**
 * Checks `db/last_crash.json` after startup and triggers autonomous crash healing only for real crashes
 * (skipping deliberate SIGTERM/SIGINT restarts and legacy signal-null entries). Halts Autopilot after
 * repeated crashes (`crashCount >= 2`) so a crashing task cannot immediately re-trigger a crash loop.
 */
export function handlePriorCrashRecovery(
  crashFile: string,
  directory: AppDirectory,
  logWriter?: DailyLogWriter,
  autopilot?: { halt?: (reason: string) => void }
): void {
  try {
    if (!existsSync(crashFile)) return;
    const crashData = JSON.parse(readFileSync(crashFile, 'utf8')) as { exitCode?: number | null; signal?: string | null; crashCount?: number };
    unlinkSync(crashFile);
    if (crashData.exitCode == null && (!crashData.signal || crashData.signal === 'SIGTERM' || crashData.signal === 'SIGINT')) {
      logWriter?.write({
        level: 'info',
        component: 'CrashRecovery',
        message: `Prior process stopped by signal (${crashData.signal ?? 'unspecified'}); skipping crash auto-heal.`,
      });
      return;
    }
    if ((crashData.crashCount ?? 1) >= 2 && typeof autopilot?.halt === 'function') {
      const reason = `Paused Autopilot after ${crashData.crashCount} rapid server crashes (exit code ${crashData.exitCode ?? 'unknown'}); inspect logs and resume manually.`;
      autopilot.halt(reason);
      logWriter?.write({ level: 'warn', component: 'CrashRecovery', message: reason });
    }
    logWriter?.write({
      level: 'warn',
      component: 'CrashRecovery',
      message: `Recovered from prior process crash (exit code ${crashData.exitCode}). Telemetry ready for improver diagnosis.`,
    });
    console.log(`\n[CrashRecovery] Recovered from prior process crash (exit code ${crashData.exitCode}).`);
    void triggerAutoHealAfterCrash(directory, { source: 'server_crash', exitCode: crashData.exitCode ?? undefined }, logWriter).catch(() => {});
  } catch {}
}

export { startServer, type StartServerOptions } from './start.js';
