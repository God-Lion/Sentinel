/** Workspaces: identity, ledger, and what to suggest. */
import * as path from 'node:path';
import { ServiceError } from '../initiative_service.js';
import { getWorkspaceRoot } from '../../runtime/tools.js';
import { NEXT, type ApiHandler, APP_HEADER } from './types.js';

export const workspaceRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, pick, sendJson, readJson } = rq;
  const { needWorkspaces } = deps;

  // ---- workspaces: identity, ledger, and what to suggest ----
  if (url.pathname === '/api/workspaces' || url.pathname.startsWith('/api/workspaces/')) {
    const ws = needWorkspaces();
    if (route === 'GET /api/workspaces') return sendJson(res, 200, { workspaces: ws.store.list() });
    if (route === 'POST /api/workspaces/open') {
      const body = await readJson(req);
      const { service } = pick();
      const folder = typeof body?.folder === 'string' && body.folder.trim() ? path.resolve(body.folder) : getWorkspaceRoot();
      if (!service.allowsFolder(folder)) throw new ServiceError(403, `Folder '${folder}' is outside the allowed workspace roots`);
      return sendJson(res, 200, { workspace: ws.open({ root: folder, name: path.basename(folder) || 'workspace' }) });
    }
    const wsMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)(?:\/(chain|verify|suggestions|feedback))?$/);
    if (wsMatch) {
      const id = decodeURIComponent(wsMatch[1]);
      switch (`${req.method} ${wsMatch[2] ?? ''}`) {
        case 'GET ':
          return sendJson(res, 200, { workspace: ws.store.require(id) });
        case 'GET chain': {
          const limit = Number(url.searchParams.get('limit'));
          const before = Number(url.searchParams.get('before'));
          return sendJson(res, 200, { chain: ws.chain(id, { ...(limit > 0 && { limit }), ...(url.searchParams.has('before') && Number.isFinite(before) && { before }) }) });
        }
        case 'GET verify':
          return sendJson(res, 200, { verification: ws.verify(id) });
        case 'GET suggestions': {
          const kind = url.searchParams.get('kind');
          if (kind !== 'prompts' && kind !== 'missions') throw new ServiceError(400, 'kind must be "prompts" or "missions"');
          return sendJson(res, 200, await ws.suggestions(id, kind, url.searchParams.get('app') || (req.headers[APP_HEADER] as string | undefined)));
        }
        case 'POST feedback':
          ws.feedback(id, (await readJson(req)) ?? {});
          return sendJson(res, 200, { ok: true });
        case 'DELETE feedback':
          ws.store.resetFeedback(id);
          return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 405, { error: 'Method not allowed here' });
    }
  }

  return NEXT;
};
