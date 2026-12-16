/**
 * What a section of the built-in API is given, and how it says whether the request was its own.
 *
 * A section is one function over one family of routes (`board.ts`, `teaching.ts`, ...). It answers a request it knows by
 * returning whatever `sendJson` returns, and answers `NEXT` for one it does not, so the next section is asked.
 */
import type * as http from 'node:http';
import type { ServerServices } from '../index.js';
import type { AppDirectory, HostedApp } from '../app_directory.js';
import type { KnowledgeService } from '../knowledge_service.js';
import type { DailyLogWriter } from '../log_writer.js';
import type { RunJournal } from '../run_journal.js';
import type { getEntity } from '../../entity/index.js';
import type { Scheduler } from '../../scheduler/scheduler.js';
import type { BoardService } from '../../board/service.js';
import type { Alerts } from '../../board/alerts.js';
import type { Autopilot } from '../../board/autopilot.js';
import type { WorkspaceService } from '../../workspace/service.js';
import type { ImprovementService } from '../../improvement/service.js';
import type { ChannelGateway } from '../../channels/gateway.js';
import type { IdleWorkController } from '../../runtime/idle_work.js';
import type { idleStoreFromEnv } from '../../runtime/idle_store.js';

/** Returned by a section that does not know the request. */
export const NEXT = Symbol('next-api-section');

/** Names the hosted application a request is for (or `?app=<name>`); without either the default application answers. */
export const APP_HEADER = 'x-pipeline-app';

/** The request in front of a section. */
export interface ApiContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  /** `"<METHOD> <pathname>"`, for routes that match exactly. */
  route: string;
  /** The application a request is for: the one it names, else the one holding `initiativeId`, else the default. */
  pick: (initiativeId?: string) => HostedApp;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  /** Sends a body as it is: `sendJson` redacts text that looks like a secret, which would change a file the editor is showing. */
  sendJsonUnredacted: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<any>;
  /** The body exactly as it arrived, and parsed: a webhook signature is over the bytes. */
  readJsonWithRaw: (req: http.IncomingMessage) => Promise<{ raw: Buffer; json: any }>;
  isChannelWebhook: boolean;
}

/** What the server was built from; the same for every request. The optional ones are absent when that feature is turned off. */
export interface ApiDeps {
  services: ServerServices;
  directory: AppDirectory;
  knowledge: KnowledgeService;
  journal: RunJournal;
  logWriter?: DailyLogWriter;
  entity: ReturnType<typeof getEntity>;
  scheduler?: Scheduler;
  board?: BoardService;
  alerts?: Alerts;
  autopilot?: Autopilot;
  workspaces?: WorkspaceService;
  channelsGateway?: ChannelGateway;
  idleWork?: IdleWorkController;
  idleStore?: NonNullable<ReturnType<typeof idleStoreFromEnv>>;
  /** Each answers 404 when its feature is turned off, so a section can use the result without checking. */
  needScheduler: () => Scheduler;
  needBoard: () => BoardService;
  needWorkspaces: () => WorkspaceService;
  needImprovements: () => ImprovementService;
}

export type ApiHandler = (rq: ApiContext, deps: ApiDeps) => unknown;
