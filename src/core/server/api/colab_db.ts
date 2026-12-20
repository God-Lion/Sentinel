/**
 * HTTP API routes for pulling and exporting Google Colab SQLite snapshots (`scripts/pull_colab_db.py`).
 *
 *   GET  /api/colab/db/status             returns Python availability, last pull report, and active job state
 *   POST /api/colab/db/pull               starts an allowlisted pull job (returns 202 with job record)
 *   GET  /api/colab/db/jobs/:id           polls job status and sanitized log tail
 *   GET  /api/colab/db/export             downloads the latest pulled bundle (?format=bundle|json|summary)
 */
import { ServiceError } from '../../execution/errors.js';
import {
  ColabDbService,
  type ColabDbExportFormat,
  type ColabDbPullRequest,
} from '../colab_db_service.js';
import { NEXT, type ApiHandler } from './types.js';

function parseExportFormat(raw: string | null): ColabDbExportFormat {
  const normalized = (raw ?? 'bundle').trim().toLowerCase();
  if (normalized === 'bundle' || normalized === 'json' || normalized === 'summary') {
    return normalized;
  }
  throw new ServiceError(400, `Unsupported export format "${raw}". Expected bundle, json, or summary.`);
}

function parsePullBody(body: unknown): ColabDbPullRequest {
  if (!body || typeof body !== 'object') return {};
  const obj = body as Record<string, unknown>;
  return {
    ...(typeof obj.mode === 'string' && { mode: obj.mode as ColabDbPullRequest['mode'] }),
    ...(typeof obj.session === 'string' && { session: obj.session }),
    ...(typeof obj.remoteDbDir === 'string' && { remoteDbDir: obj.remoteDbDir }),
    ...(typeof obj.force === 'boolean' && { force: obj.force }),
    ...(typeof obj.sourceDir === 'string' && { sourceDir: obj.sourceDir }),
    ...(typeof obj.sourceArchive === 'string' && { sourceArchive: obj.sourceArchive }),
    ...(typeof obj.cleanupStage === 'boolean' && { cleanupStage: obj.cleanupStage }),
  };
}

export function createColabDbRoutes(service?: ColabDbService): ApiHandler {
  let instance = service;
  const getService = () => {
    if (!instance) instance = new ColabDbService();
    return instance;
  };

  return async (rq) => {
    const { req, res, url, route, sendJson, readJson } = rq;

    if (route === 'GET /api/colab/db/status') {
      return sendJson(res, 200, getService().getStatus());
    }

    if (route === 'POST /api/colab/db/pull') {
      const body = await readJson(req).catch(() => ({}));
      const job = getService().startPull(parsePullBody(body));
      return sendJson(res, 202, { job });
    }

    const jobMatch = url.pathname.match(/^\/api\/colab\/db\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && jobMatch) {
      const id = decodeURIComponent(jobMatch[1]);
      const job = getService().getJob(id);
      if (!job) return sendJson(res, 404, { error: `Colab DB pull job not found: ${id}` });
      return sendJson(res, 200, { job });
    }

    if (route === 'GET /api/colab/db/export') {
      const format = parseExportFormat(url.searchParams.get('format'));
      const payload = getService().buildExport(format);
      res.writeHead(200, {
        'content-type': payload.contentType,
        'content-length': String(payload.bytes.length),
        'content-disposition': `attachment; filename="${payload.fileName}"`,
        'cache-control': 'no-store',
        'x-colab-db-sha256': payload.sha256,
      });
      res.end(payload.bytes);
      return;
    }

    return NEXT;
  };
}

export const colabDbRoutes: ApiHandler = createColabDbRoutes();
