/** Profiles: what can be hosted, whether it is sound, and editing the ones a user made. */
import { ServiceError } from '../initiative_service.js';
import { NEXT, type ApiHandler } from './types.js';

export const profileRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, sendJson, sendJsonUnredacted, readJson } = rq;
  const { directory } = deps;

  // ---- profiles: what can be hosted, whether it is sound, and editing the ones a user made ----
  const profileAdmin = () => {
    if (!directory.profiles) throw new ServiceError(404, 'This server does not manage profiles');
    return directory.profiles;
  };
  if (route === 'GET /api/profiles') return sendJson(res, 200, profileAdmin().overview());
  if (route === 'GET /api/profile-meta') return sendJson(res, 200, profileAdmin().meta(url.searchParams.get('profile') ?? undefined));
  if (route === 'POST /api/profiles') return sendJson(res, 201, profileAdmin().create(await readJson(req)));

  const profileMatch = url.pathname.match(/^\/api\/profiles\/([^/]+)(?:\/(manifest|files|file|validate|reload))?$/);
  if (profileMatch) {
    const id = decodeURIComponent(profileMatch[1]);
    const admin = profileAdmin();
    const queryPath = url.searchParams.get('path') ?? '';
    switch (`${req.method} ${profileMatch[2] ?? ''}`) {
      case 'DELETE ':
        admin.remove(id);
        return sendJson(res, 200, { deleted: id });
      case 'GET manifest':
        return sendJson(res, 200, admin.manifest(id));
      case 'PUT manifest':
        admin.saveManifest(id, await readJson(req));
        return sendJson(res, 200, admin.manifest(id));
      case 'GET files':
        return sendJson(res, 200, { files: admin.files(id) });
      case 'GET file':
        return sendJsonUnredacted(res, 200, admin.readFile(id, queryPath));
      case 'PUT file': {
        const body = await readJson(req);
        return sendJson(res, 200, admin.saveFile(id, body?.path, body?.content));
      }
      case 'DELETE file':
        return sendJson(res, 200, admin.removeFile(id, queryPath));
      case 'POST validate': {
        const body = await readJson(req);
        return sendJson(res, 200, admin.validate(id, body?.files));
      }
      case 'POST reload':
        return sendJson(res, 200, admin.reload(id));
    }
  }

  return NEXT;
};
