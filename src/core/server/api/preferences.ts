/** What the UI keeps between visits. */
import { ServiceError } from '../initiative_service.js';
import { NEXT, type ApiHandler } from './types.js';

export const preferenceRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, sendJson, readJson } = rq;
  const { services } = deps;

  // ---- what the UI keeps between visits ----
  if (url.pathname === '/api/preferences' || url.pathname.startsWith('/api/preferences/')) {
    const prefs = services.preferences;
    if (!prefs) throw new ServiceError(404, 'Saving preferences on the server is turned off on this server');
    if (route === 'GET /api/preferences') return sendJson(res, 200, { preferences: prefs.all() });
    if (route === 'POST /api/preferences') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ServiceError(400, 'body must be an object');
      for (const [key, value] of Object.entries(body)) prefs.set(key, value);
      return sendJson(res, 200, { preferences: prefs.all() });
    }
    if (route === 'POST /api/preferences/import') {
      const values = (await readJson(req))?.values;
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new ServiceError(400, 'values must be an object');
      for (const [key, value] of Object.entries(values)) prefs.setIfAbsent(key, value);
      return sendJson(res, 200, { preferences: prefs.all() });
    }
    const keyMatch = url.pathname.match(/^\/api\/preferences\/([^/]+)$/);
    if (keyMatch) {
      const key = decodeURIComponent(keyMatch[1]);
      if (req.method === 'PUT') return sendJson(res, 200, prefs.set(key, (await readJson(req))?.value));
      if (req.method === 'DELETE') {
        prefs.delete(key);
        return sendJson(res, 200, { deleted: key });
      }
    }
  }

  return NEXT;
};
