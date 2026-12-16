/** Scheduled and recurring initiatives. */
import { localTimeZone } from '../../scheduler/cron.js';
import { NEXT, type ApiHandler, APP_HEADER } from './types.js';

export const scheduleRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, sendJson, readJson } = rq;
  const { needScheduler } = deps;

  // ---- scheduled and recurring initiatives ----
  if (route === 'GET /api/schedules') {
    const schedules = needScheduler();
    // `active` is false on a server that stands by because another one sharing the schedule file fires them
    return sendJson(res, 200, { schedules: schedules.list(url.searchParams.get('app') || undefined), active: schedules.active, zone: localTimeZone() });
  }
  if (route === 'POST /api/schedules') {
    const body = await readJson(req);
    // Like any other request, a new schedule is for the application the request names, unless the body says otherwise
    const named = url.searchParams.get('app') || (req.headers[APP_HEADER] as string | undefined);
    if (named && body && typeof body === 'object' && body.app === undefined) body.app = named;
    return sendJson(res, 201, needScheduler().create(body));
  }
  const scheduleMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)(\/run)?$/);
  if (scheduleMatch) {
    const id = decodeURIComponent(scheduleMatch[1]);
    const schedules = needScheduler();
    if (scheduleMatch[2]) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' });
      return sendJson(res, 202, schedules.runNow(id));
    }
    if (req.method === 'GET') return sendJson(res, 200, schedules.get(id));
    if (req.method === 'PATCH') return sendJson(res, 200, schedules.update(id, await readJson(req)));
    if (req.method === 'DELETE') {
      schedules.remove(id);
      return sendJson(res, 200, { deleted: id });
    }
    return sendJson(res, 405, { error: 'Use GET, PATCH or DELETE' });
  }

  return NEXT;
};
