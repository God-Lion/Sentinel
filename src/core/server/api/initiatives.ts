/** Initiatives: starting a run, deciding at its gate, stopping it, and re-attaching to its event stream. */
import { randomUUID } from 'node:crypto';
import { ServiceError } from '../initiative_service.js';
import type { ServerEvent } from '../context.js';
import type { RunRecord } from '../run_journal.js';
import { RunCancelledError } from '../../pipelines/engine.js';
import { triggerAutoHealAfterCrash } from '../../improvement/auto_heal.js';
import { translateEventToThought } from '../../entity/index.js';
import { describeOutcome, describeRequest, describeRunError } from './describe.js';
import { NEXT, type ApiHandler, APP_HEADER } from './types.js';

export const initiativeRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, pick, sendJson, readJson } = rq;
  const { directory, journal, logWriter, entity, scheduler, board } = deps;

  // Re-attach to a run whose stream dropped: replays what was missed, then follows it live.
  const eventsMatch = url.pathname.match(/^\/api\/initiatives\/([^/]+)\/events$/);
  if (req.method === 'GET' && eventsMatch) {
    const id = decodeURIComponent(eventsMatch[1]);
    const run = journal.get(id);
    if (!run) throw new ServiceError(404, `No run of initiative '${id}' is recorded (the server may have restarted)`);
    const after = Number(url.searchParams.get('after') ?? req.headers['last-event-id'] ?? 0);
    run.subscribe(res, Number.isFinite(after) && after > 0 ? Math.floor(after) : 0);
    return;
  }

  // Stop a run the operator no longer wants: ends its agent turns, reverts its changes, discards a parked one
  const cancelMatch = url.pathname.match(/^\/api\/initiatives\/([^/]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    const id = decodeURIComponent(cancelMatch[1]);
    const result = pick(id).service.cancel(id);
    // A run parked at the gate that is discarded will never report back, so its schedule is told here
    if (result.status === 'CANCELLED') {
      scheduler?.recordOutcome(id, { error: new RunCancelledError() });
      board?.recordOutcome(id, { error: new RunCancelledError() });
    }
    logWriter?.write({ level: 'warn', component: 'Server', message: `stop requested for initiative ${id}: ${result.status}` });
    return sendJson(res, 200, { initiativeId: id, ...result });
  }

  const decisionMatch = url.pathname.match(/^\/api\/initiatives\/([^/]+)\/decision$/);
  if (route === 'POST /api/initiatives' || (req.method === 'POST' && decisionMatch)) {
    const body = await readJson(req);

    // Validate and start before committing to a stream so client errors get proper status codes.
    // The run is recorded in the journal, and this response is just its first subscriber: if it
    // drops, the run carries on and the client re-attaches through GET .../events.
    const initiativeId = decisionMatch ? decodeURIComponent(decisionMatch[1]) : String(body?.initiative?.initiativeId ?? '');
    const { service } = pick(decisionMatch ? initiativeId : undefined);
    const recording: { run?: RunRecord } = {};
    const record = (): RunRecord => {
      if (!recording.run) {
        recording.run = journal.open(initiativeId);
        recording.run.subscribe(res);
      }
      return recording.run;
    };
    const runTag = randomUUID().slice(0, 8);
    const emit = (event: ServerEvent) => {
      logWriter?.writeEvent(event, runTag);
      record().push(event.type, event);
      const thought = translateEventToThought(event, { currentTaskTitle: body?.initiative?.title });
      if (thought) {
        entity.monologue.think(thought.text, { state: thought.state, tone: thought.tone });
      }
    };
    logWriter?.write({
      level: 'info',
      component: 'Server',
      message: decisionMatch
        ? `decision received for initiative ${decodeURIComponent(decisionMatch[1])}`
        : describeRequest(body?.initiative),
      runId: runTag,
    });

    try {
      const report = decisionMatch
        ? await service.decide(decodeURIComponent(decisionMatch[1]), body, emit)
        : await service.submit(body.initiative, emit);
      logWriter?.write({
        level: report.status === 'FAILED_EXECUTION' ? 'error' : 'info',
        component: 'Server',
        message: describeOutcome(report),
        runId: runTag,
      });
      // A firing that waited for approval ends here; tell its schedule how
      if (decisionMatch) {
        scheduler?.recordOutcome(initiativeId, { status: report.status, summary: describeOutcome(report) });
        board?.recordOutcome(initiativeId, { report });
      }
      const reqProfile = url.searchParams.get('app') || (req.headers[APP_HEADER] as string | undefined) || directory.defaultName();
      record().finish('result', report);
      if (report.status === 'FAILED_EXECUTION') {
        void triggerAutoHealAfterCrash(directory, { initiativeId, profile: reqProfile, report, runId: runTag, title: body?.initiative?.title }, logWriter).catch(() => {});
      }
    } catch (err: any) {
      logWriter?.write({ component: 'Server', runId: runTag, ...describeRunError(err) });
      // A refused request (not awaiting a decision, bad input) did not end the firing; a run that broke or was stopped did
      if (decisionMatch && !(err instanceof ServiceError && err.status < 500)) {
        scheduler?.recordOutcome(initiativeId, { error: err });
        board?.recordOutcome(initiativeId, { error: err });
      }
      if (!(err instanceof RunCancelledError) && !(err instanceof ServiceError && err.status < 500)) {
        const reqProfile = url.searchParams.get('app') || (req.headers[APP_HEADER] as string | undefined) || directory.defaultName();
        void triggerAutoHealAfterCrash(directory, { initiativeId, profile: reqProfile, error: err, runId: runTag, title: body?.initiative?.title }, logWriter).catch(() => {});
      }
      if (!recording.run) throw err; // nothing streamed yet: plain JSON error below
      recording.run.finish('error', { message: err?.message ?? String(err), ...(err instanceof RunCancelledError && { cancelled: true }) });
    }
    return;
  }

  return NEXT;
};
