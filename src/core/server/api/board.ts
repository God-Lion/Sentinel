/** The Task Board: tasks, goals, settings and budget, Autopilot, alerts and the digest. */
import { routerProfile } from '../../board/router_profile.js';
import { placeTask } from '../../a2a/task_placement.js';
import { delegationCards } from '../../a2a/delegation_cards.js';
import { getA2ARuntime } from '../../a2a/state.js';
import { renderDigest } from '../../board/digest.js';
import type { BoardService } from '../../board/service.js';
import { NEXT, type ApiContext, type ApiDeps, type ApiHandler, APP_HEADER } from './types.js';

/** A request under `/api/board/`, with the board it is for. */
interface BoardRequest {
  rq: ApiContext;
  deps: ApiDeps;
  tasks: BoardService;
  /** The application a request is for: the one it names, else the default. A task belongs to the application it was made on. */
  appName: string;
}

/** Each part below answers the board requests it knows and `NEXT` for the rest. They cover different paths, so their order does not matter. */
const BOARD_PARTS: ReadonlyArray<(b: BoardRequest) => unknown> = [taskListRoutes, settingsRoutes, goalRoutes, reportRoutes, taskRoutes];

export const boardRoutes: ApiHandler = async (rq, deps) => {
  const { req, url } = rq;
  if (!url.pathname.startsWith('/api/board/')) return NEXT;

  const b: BoardRequest = {
    rq,
    deps,
    tasks: deps.needBoard(),
    appName: url.searchParams.get('app') || (req.headers[APP_HEADER] as string | undefined) || deps.directory.defaultName(),
  };
  for (const part of BOARD_PARTS) {
    if ((await part(b)) !== NEXT) return;
  }
  return NEXT;
};

import { z } from 'zod';

export const BaseBoardTaskSchema = z.object({
  id: z.string(),
  app: z.string(),
  title: z.string(),
  description: z.string().optional().default(''),
  status: z.string(),
  assignee: z.any().nullable().optional(),
  priority: z.number().optional().default(0),
  highImpact: z.boolean().optional().default(false),
  autonomous: z.boolean().optional(),
  targetDirectory: z.string().optional(),
  workspaceRoot: z.string().optional(),
  budgetUsd: z.number().optional().default(0),
  origin: z.string().optional(),
  createdBy: z.string().optional(),
  parentTaskId: z.string().nullable().optional(),
  rootTaskId: z.string().optional(),
  depth: z.number().optional().default(0),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  artifactIds: z.array(z.string()).default([]),
  totalTokens: z.number().default(0),
  costUsd: z.number().default(0),
  created_by_run_id: z.any().optional(),
  createdByRunId: z.any().optional(),
  fingerprint: z.any().optional(),
  verification_commands: z.any().optional(),
  source_artifact_ids: z.any().optional(),
  claimed_by: z.any().optional(),
}).passthrough();

export const PublicBoardTaskSchema = BaseBoardTaskSchema.omit({
  created_by_run_id: true,
  createdByRunId: true,
  fingerprint: true,
  verification_commands: true,
  source_artifact_ids: true,
  claimed_by: true,
});

/**
 * Sanitizes and projects a board task to remove internal database fields
 * (created_by_run_id, fingerprint, verification_commands, absolute workspace roots).
 */
export function projectPublicTaskDto(task: any): any {
  if (!task || typeof task !== 'object') return task;
  const parsed = PublicBoardTaskSchema.parse(task);
  const copy: Record<string, unknown> = { ...parsed };
  delete copy.created_by_run_id;
  delete copy.createdByRunId;
  delete copy.fingerprint;
  delete copy.verification_commands;
  delete copy.source_artifact_ids;
  delete copy.claimed_by;

  if (copy.workspaceRoot && typeof copy.workspaceRoot === 'string') {
    copy.workspaceRoot = copy.workspaceRoot.split(/[/\\]/).pop() || 'workspace';
  }
  if (copy.targetDirectory && typeof copy.targetDirectory === 'string') {
    copy.targetDirectory = copy.targetDirectory.split(/[/\\]/).pop() || 'workspace';
  }

  return copy;
}

/** Reading the board, adding to it, importing, and stopping work the assistant delegated. */
async function taskListRoutes({ rq, tasks, appName }: BoardRequest) {
  const { req, res, url, route, sendJson, readJson } = rq;

  if (route === 'GET /api/board/tasks') {
    const since = Number(url.searchParams.get('since'));
    // The personal assistant's board is the whole system's (`?scope=profile` asks for its own tasks only); a specialist's is its own
    const everything = appName === routerProfile() && url.searchParams.get('scope') !== 'profile';
    // Work the assistant handed to other profiles is read from the A2A ledger, not kept on the board, so the board's revision does
    // not say whether it changed: a board that shows any is sent whole every time
    const delegated = everything ? delegationCards(getA2ARuntime()?.ledger ?? { recent: () => [] }) : [];
    // A client that is up to date is not sent the whole board again
    if (Number.isFinite(since) && since > 0 && since === tasks.revision && delegated.length === 0) return sendJson(res, 200, { revision: since, unchanged: true });
    if (!everything) {
      const snap = tasks.snapshot(appName);
      return sendJson(res, 200, { ...snap, tasks: snap.tasks.map(projectPublicTaskDto) });
    }
    const board = tasks.snapshot();
    const allTasks = [...delegated, ...board.tasks].map(projectPublicTaskDto);
    return sendJson(res, 200, { ...board, tasks: allTasks, scope: 'all' });
  }
  if (route === 'POST /api/board/tasks') {
    const body = await readJson(req);
    let target = appName;
    if (body && typeof body === 'object' && typeof body.app === 'string' && body.app.trim()) {
      // The profile was chosen (by the person, or in answer to the question below)
      target = body.app.trim();
    } else if (appName === routerProfile() && body && typeof body === 'object') {
      // Made on the personal assistant's board: it goes to the specialist that does this kind of work
      const placement = await placeTask([body.title, body.description].filter((part): part is string => typeof part === 'string').join('. '));
      if (placement.kind === 'ask') return sendJson(res, 409, { error: placement.question, needsProfile: true, candidates: placement.candidates });
      if (placement.kind === 'placed') target = placement.app;
    }
    return sendJson(res, 201, projectPublicTaskDto(tasks.create(target, body)));
  }
  if (route === 'POST /api/board/import') {
    const body = await readJson(req);
    const imported = tasks.importTasks(appName, body?.tasks);
    return sendJson(res, 200, imported);
  }

  // Stops work the assistant delegated (it runs in another profile, not on the board): the delegation's own cancel
  const delegationCancel = req.method === 'POST' ? url.pathname.match(/^\/api\/board\/delegations\/([^/]+)\/cancel$/) : null;
  if (delegationCancel) {
    const runtime = getA2ARuntime();
    if (!runtime) return sendJson(res, 404, { error: 'Delegation to other profiles is not available on this server.' });
    const result = runtime.runner.cancel(decodeURIComponent(delegationCancel[1]));
    return sendJson(res, result.cancelled ? 200 : 409, result);
  }
  return NEXT;
}

/** What Autopilot may spend, and how it is doing. */
async function settingsRoutes({ rq, deps, tasks }: BoardRequest) {
  const { req, res, route, sendJson, readJson } = rq;
  const { autopilot } = deps;

  if (route === 'GET /api/board/settings') return sendJson(res, 200, { settings: tasks.settings() });
  if (route === 'PUT /api/board/settings') {
    const settings = tasks.saveSettings(await readJson(req));
    autopilot?.wake();
    return sendJson(res, 200, { settings, autopilot: autopilot?.status() });
  }
  // A person changed what Autopilot may spend: it looks for work now, not at its next tick
  if (route === 'POST /api/board/settings/reset') {
    const settings = tasks.resetSettings();
    autopilot?.wake();
    return sendJson(res, 200, { settings, autopilot: autopilot?.status() });
  }
  if (route === 'POST /api/board/budget/extend') {
    const settings = tasks.extendBudget(await readJson(req));
    autopilot?.wake();
    return sendJson(res, 200, { settings, autopilot: autopilot?.status() });
  }
  if (route === 'POST /api/board/budget/reset') {
    const settings = tasks.resetSpending();
    autopilot?.wake();
    return sendJson(res, 200, { settings, autopilot: autopilot?.status() });
  }
  if (route === 'GET /api/board/autopilot') return sendJson(res, 200, { autopilot: autopilot?.status() ?? null });
  return NEXT;
}

/** Goals: what a person wants done, which the planner breaks into tasks. */
async function goalRoutes({ rq, tasks, appName }: BoardRequest) {
  const { req, res, url, route, sendJson, readJson } = rq;

  if (route === 'GET /api/board/goals') return sendJson(res, 200, { goals: tasks.goals(appName) });
  if (route === 'POST /api/board/goals') return sendJson(res, 201, tasks.createGoal(appName, await readJson(req)));
  const goalMatch = url.pathname.match(/^\/api\/board\/goals\/([^/]+)(?:\/(plan))?$/);
  if (goalMatch) {
    const id = decodeURIComponent(goalMatch[1]);
    switch (`${req.method} ${goalMatch[2] ?? ''}`) {
      case 'GET ':
        return sendJson(res, 200, { goal: tasks.getGoal(id) });
      case 'PATCH ':
        return sendJson(res, 200, { goal: tasks.updateGoal(id, await readJson(req)) });
      case 'DELETE ':
        tasks.removeGoal(id);
        return sendJson(res, 200, { deleted: id });
      case 'POST plan':
        return sendJson(res, 200, { goal: await tasks.planGoalNow(id) });
    }
    return sendJson(res, 405, { error: 'Method not allowed here' });
  }
  return NEXT;
}

/** What a person is told: the alerts, and the digest of what happened. */
async function reportRoutes({ rq, deps, tasks, appName }: BoardRequest) {
  const { res, url, route, sendJson } = rq;
  const { alerts } = deps;

  if (route === 'GET /api/board/triage') {
    const limit = Number(url.searchParams.get('limit'));
    return sendJson(res, 200, { flags: tasks.grooming.triage(appName === routerProfile() ? undefined : appName, Number.isFinite(limit) && limit > 0 ? { limit } : {}) });
  }
  if (route === 'GET /api/board/alerts') return sendJson(res, 200, { alerts: alerts?.recent() ?? [], webhook: alerts?.webhook ?? false });
  // Posts the digest to the alerts' webhook now, to try it; the scheduled one (PIPELINE_DIGEST_AT) is unaffected
  if (route === 'POST /api/board/digest/send') {
    const sent = await tasks.sendDigestNow(Number(url.searchParams.get('hours') ?? 12));
    return sendJson(res, 200, { sent, webhook: alerts?.webhook ?? false, scheduled: tasks.digestScheduled });
  }
  if (route === 'GET /api/board/digest') {
    const digest = tasks.digest(Number(url.searchParams.get('hours') ?? 12));
    // `?format=markdown` is the text a webhook or a channel would post; the default is the data
    return url.searchParams.get('format') === 'markdown' ? sendJson(res, 200, { markdown: renderDigest(digest) }) : sendJson(res, 200, { digest });
  }
  return NEXT;
}

/** One task: read it, change it, delete it, run it, stop it, or decide at its gate. */
async function taskRoutes({ rq, tasks }: BoardRequest) {
  const { req, res, url, sendJson, readJson } = rq;

  const taskMatch = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)(?:\/(run|cancel|decision|archive|restore|dismiss-triage))?$/);
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1]);
    switch (`${req.method} ${taskMatch[2] ?? ''}`) {
      case 'GET ':
        return sendJson(res, 200, { task: projectPublicTaskDto(tasks.get(id)) });
      case 'PATCH ':
        return sendJson(res, 200, { task: projectPublicTaskDto(tasks.update(id, await readJson(req))) });
      case 'DELETE ':
        tasks.remove(id);
        return sendJson(res, 200, { deleted: id });
      case 'POST run':
        return sendJson(res, 202, tasks.run(id));
      case 'POST cancel':
        return sendJson(res, 200, { initiativeId: id, ...tasks.cancel(id) });
      case 'POST archive': {
        const body = await readJson(req);
        return sendJson(res, 200, { task: projectPublicTaskDto(tasks.grooming.archive(id, body && typeof body === 'object' ? (body as { reason?: string }).reason : undefined)) });
      }
      case 'POST restore':
        return sendJson(res, 200, { task: projectPublicTaskDto(tasks.grooming.restore(id)) });
      case 'POST dismiss-triage':
        tasks.grooming.dismiss(id);
        return sendJson(res, 200, { dismissed: id });
      case 'POST decision':
        return sendJson(res, 202, tasks.decide(id, await readJson(req)));
    }
    return sendJson(res, 405, { error: 'Method not allowed here' });
  }
  return NEXT;
}
