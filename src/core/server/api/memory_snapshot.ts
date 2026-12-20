/**
 * HTTP API routes for versioned Memory Snapshot export and dry-run/commit import.
 *
 *   GET  /api/memory/export           exports current Mnemory entries & artifacts (valid even when empty)
 *   POST /api/memory/import/preview   validates a snapshot payload and returns counts, warnings, and dryRunToken
 *   POST /api/memory/import           commits a previewed snapshot in "merge" or "replace" mode with pre-import backup
 */
import { ServiceError } from '../../execution/errors.js';
import {
  MemorySnapshotService,
  type MemoryImportMode,
} from '../memory_snapshot_service.js';
import { APP_HEADER, NEXT, type ApiHandler } from './types.js';

function resolveProfileName(reqHeader: string | string[] | undefined, url: URL): string {
  const fromQuery = url.searchParams.get('app')?.trim();
  if (fromQuery) return fromQuery;
  const fromHeader = Array.isArray(reqHeader) ? reqHeader[0] : reqHeader;
  return fromHeader?.trim() || 'default';
}

export function createMemorySnapshotRoutes(service?: MemorySnapshotService): ApiHandler {
  let instance = service;
  const getService = () => {
    if (!instance) instance = new MemorySnapshotService();
    return instance;
  };

  return async (rq) => {
    const { req, res, url, route, sendJson, readJson, readJsonWithRaw } = rq;
    const profile = resolveProfileName(req.headers[APP_HEADER], url);

    if (route === 'GET /api/memory/export') {
      const agentId = url.searchParams.get('agentId')?.trim() || undefined;
      const format = (url.searchParams.get('format') ?? 'download').trim().toLowerCase();
      const snapshot = await getService().exportSnapshot({ profile, agentId });
      if (format === 'json') {
        return sendJson(res, 200, snapshot);
      }
      const bytes = Buffer.from(JSON.stringify(snapshot, null, 2), 'utf8');
      const stamp = snapshot.exportedAt.replace(/[:.]/g, '-');
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(bytes.length),
        'content-disposition': `attachment; filename="memories-${stamp}.json"`,
        'cache-control': 'no-store',
        'x-memory-snapshot-sha256': snapshot.sha256,
      });
      res.end(bytes);
      return;
    }

    if (route === 'POST /api/memory/import/preview') {
      const { raw, json } = await readJsonWithRaw(req);
      const payload = json && typeof json === 'object' && 'snapshot' in json ? (json as { snapshot: unknown }).snapshot : json;
      const preview = await getService().previewImport(payload, raw.byteLength, profile);
      return sendJson(res, 200, preview);
    }

    if (route === 'POST /api/memory/import') {
      const body = (await readJson(req).catch(() => ({}))) as {
        dryRunToken?: unknown;
        mode?: unknown;
        confirmReplace?: unknown;
      };
      const dryRunToken = typeof body?.dryRunToken === 'string' ? body.dryRunToken.trim() : '';
      if (!dryRunToken) throw new ServiceError(400, 'dryRunToken is required.');
      const mode = (typeof body?.mode === 'string' ? body.mode.trim().toLowerCase() : 'merge') as MemoryImportMode;
      const result = await getService().commitImport({
        dryRunToken,
        mode,
        confirmReplace: body?.confirmReplace === true,
      });
      return sendJson(res, 200, result);
    }

    return NEXT;
  };
}

export const memorySnapshotRoutes: ApiHandler = createMemorySnapshotRoutes();
