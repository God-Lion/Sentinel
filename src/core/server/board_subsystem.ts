/**
 * Board, Alerts, Trust, Home, and Autopilot subsystem wiring for `createServer`.
 */
import type { AppDirectory } from './app_directory.js';
import type { DailyLogWriter } from './log_writer.js';
import type { ServerServices } from './index.js';
import type { ApprovalDecisionInput } from './initiative_service.js';
import { ServiceError } from './initiative_service.js';
import { Scheduler, type ScheduleLauncher } from '../scheduler/scheduler.js';
import { describeOutcome } from './api/describe.js';
import { RunCancelledError } from '../pipelines/engine.js';
import { BoardService, useBoardService, type BoardLauncher, type BoardLaunchResult } from '../board/service.js';
import { Autopilot } from '../board/autopilot.js';
import { alertsFromEnv } from '../board/alerts.js';
import { parseDigestTime } from '../board/digest.js';
import { hippocampus } from '../memory/hippocampus.js';
import { getEntity, metaRoutineStore } from '../entity/index.js';
import { observeRoutines } from '../presence/announce.js';
import { getImprovementStore } from '../improvement/store.js';
import { startServerTrust } from '../trust/runtime.js';
import { startServerHome } from '../home/runtime.js';

export type RecordedRunner = (
  appName: string,
  initiative: Record<string, unknown>,
  component: 'Scheduler' | 'Board',
  decision?: ApprovalDecisionInput,
  unattended?: boolean
) => Promise<BoardLaunchResult>;

export function createSchedulerSubsystem(
  services: ServerServices,
  directory: AppDirectory,
  runRecorded: RecordedRunner,
  logWriter?: DailyLogWriter
): { scheduler: Scheduler | undefined; needScheduler: () => Scheduler } {
  const launcher: ScheduleLauncher = {
    defaultApp: () => directory.defaultName(),
    validate: (app, initiative) => void directory.get(app).service.preflight(initiative),
    isActive: (initiativeId) => directory.holding(initiativeId) !== undefined,
    async launch(app, initiative) {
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
  return { scheduler, needScheduler };
}

export function createBoardLauncher(
  directory: AppDirectory,
  runRecorded: RecordedRunner,
  getScheduler: () => Scheduler | undefined
): BoardLauncher {
  return {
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
      if (result.status === 'CANCELLED') getScheduler()?.recordOutcome(initiativeId, { error: new RunCancelledError() });
      return result;
    },
  };
}

export function createBoardSubsystem(params: {
  services: ServerServices;
  directory: AppDirectory;
  boardLauncher: BoardLauncher;
  logWriter?: DailyLogWriter;
}) {
  const { services, directory, boardLauncher, logWriter } = params;
  const alerts = services.board
    ? (services.board.alerts ?? alertsFromEnv(process.env, (level, message) => logWriter?.write({ level, component: 'Alerts', message })))
    : undefined;
  const board = services.board
    ? new BoardService({
        store: services.board.store,
        launcher: boardLauncher,
        alerts,
        digestAt: process.env.PIPELINE_DIGEST_AT,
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
  const entity = getEntity();
  if (board) {
    useBoardService(board);
    entity.attachServices({ board, store: services.board?.store, directory, alerts, routineStore: observeRoutines(metaRoutineStore(getImprovementStore)) });
    entity.startHeartbeat();
  }
  let wakeAutopilot = (): void => undefined;
  const trust = startServerTrust({ board, store: services.board?.store, profiles: () => directory.names(), directory, wake: () => wakeAutopilot(), log: (level, message) => logWriter?.write({ level, component: 'Trust', message }) });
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
  if (autopilot) entity.attachServices({ suspendAutopilot: (reason) => autopilot.halt(reason) });
  return { alerts, board, entity, trust, home, autopilot };
}
