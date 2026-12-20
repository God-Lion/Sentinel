/**
 * HTTP API routes for deterministic Colab / local session-state bundle exports.
 *
 *   GET  /api/session/export              creates and downloads a `.tar.gz` bundle (or JSON metadata with `?format=json`)
 *   POST /api/session/export              creates a bundle and returns its manifest + download URL
 *   GET  /api/session/exports             lists saved session bundles
 *   GET  /api/session/exports/:id         downloads a previously saved `.tar.gz` bundle
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type * as http from 'node:http';
import {
  exportSessionBundle,
  listSessionBundles,
  resolveSessionBundleFile,
  resolveSessionExportDir,
} from '../../utils/session_export.js';
import { getWorkspaceRoot } from '../../runtime/tools.js';
import { NEXT, type ApiHandler } from './types.js';

function sendArchive(res: http.ServerResponse, filePath: string, extraHeaders: Record<string, string> = {}): void {
  const bytes = readFileSync(filePath);
  const fileName = path.basename(filePath);
  res.writeHead(200, {
    'content-type': 'application/gzip',
    'content-length': String(bytes.length),
    'content-disposition': `attachment; filename="${fileName}"`,
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(bytes);
}

function keepCountFromEnv(): number | undefined {
  const raw = Number(process.env.PIPELINE_SESSION_EXPORT_KEEP);
  return Number.isInteger(raw) && raw > 0 ? raw : 10;
}

const EXPORT_IDEMPOTENCY_TTL_MS = 10 * 60_000;
const recentIdempotentExports = new Map<string, { expiresAt: number; payload: Record<string, unknown> }>();

function lookupIdempotentExport(key: string): Record<string, unknown> | undefined {
  const now = Date.now();
  for (const [k, v] of recentIdempotentExports) {
    if (v.expiresAt <= now) recentIdempotentExports.delete(k);
  }
  return recentIdempotentExports.get(key)?.payload;
}

export const sessionExportRoutes: ApiHandler = async (rq) => {
  const { req, res, url, route, sendJson, readJson } = rq;
  const outputDir = resolveSessionExportDir();

  if (route === 'GET /api/session/export') {
    const label = url.searchParams.get('label')?.trim() || undefined;
    const format = url.searchParams.get('format')?.trim().toLowerCase();
    const result = await exportSessionBundle({
      rootDir: getWorkspaceRoot(),
      outputDir,
      label,
      keepCount: keepCountFromEnv(),
    });
    const downloadUrl = `/api/session/exports/${encodeURIComponent(result.bundleId)}`;
    if (format === 'json') {
      return sendJson(res, 200, { ...result, downloadUrl });
    }
    return sendArchive(res, result.filePath, {
      'x-session-bundle-id': result.bundleId,
      'x-session-bundle-sha256': result.sha256,
    });
  }

  if (route === 'POST /api/session/export') {
    const rawKey = req.headers['idempotency-key'];
    const idempotencyKey = (Array.isArray(rawKey) ? rawKey[0] : rawKey)?.trim();
    if (idempotencyKey) {
      const cached = lookupIdempotentExport(idempotencyKey);
      if (cached) return sendJson(res, 200, { ...cached, deduplicated: true });
    }
    const body = (await readJson(req).catch(() => ({}))) as { label?: unknown } | undefined;
    const label = typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : undefined;
    const result = await exportSessionBundle({
      rootDir: getWorkspaceRoot(),
      outputDir,
      label,
      keepCount: keepCountFromEnv(),
    });
    const payload = {
      ...result,
      downloadUrl: `/api/session/exports/${encodeURIComponent(result.bundleId)}`,
    };
    if (idempotencyKey) {
      recentIdempotentExports.set(idempotencyKey, { expiresAt: Date.now() + EXPORT_IDEMPOTENCY_TTL_MS, payload });
    }
    return sendJson(res, 201, payload);
  }

  if (route === 'GET /api/session/exports') {
    const bundles = listSessionBundles(outputDir).map((b) => ({
      ...b,
      downloadUrl: `/api/session/exports/${encodeURIComponent(b.bundleId)}`,
    }));
    return sendJson(res, 200, { outputDir, bundles });
  }

  const downloadMatch = url.pathname.match(/^\/api\/session\/exports\/([^/]+)$/);
  if (req.method === 'GET' && downloadMatch) {
    const id = decodeURIComponent(downloadMatch[1]);
    const filePath = resolveSessionBundleFile(id, outputDir);
    if (!filePath) return sendJson(res, 404, { error: `Session bundle not found: ${id}` });
    return sendArchive(res, filePath);
  }

  return NEXT;
};
