/**
 * HTTP API routes for SQLite backup snapshots, integrity verification, and restore.
 */
import {
  createBackupSnapshot,
  listBackupSnapshots,
  resolveBackupDir,
  resolveEncryptionKey,
  restoreBackupSnapshot,
  s3ConfigFromEnv,
} from '../../utils/sqlite_backup.js';
import { NEXT, type ApiHandler } from './types.js';

export const backupRoutes: ApiHandler = async (rq) => {
  const { req, res, url, route, sendJson, readJson } = rq;
  const backupDir = resolveBackupDir();

  if (route === 'GET /api/backups') {
    return sendJson(res, 200, {
      snapshots: listBackupSnapshots(backupDir),
      backupDir,
      encryptedByDefault: Boolean(resolveEncryptionKey()),
      s3Configured: Boolean(s3ConfigFromEnv()),
    });
  }

  if (route === 'POST /api/backups') {
    const body = (await readJson(req).catch(() => ({}))) as { label?: unknown } | undefined;
    const label = typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : undefined;
    const keepRaw = Number(process.env.PIPELINE_BACKUP_KEEP);
    const manifest = await createBackupSnapshot({
      backupDir,
      label,
      ...(Number.isInteger(keepRaw) && keepRaw > 0 && { keepCount: keepRaw }),
    });
    return sendJson(res, 201, { manifest });
  }

  const actionMatch = url.pathname.match(/^\/api\/backups\/([^/]+)\/(verify|restore)$/);
  if (req.method === 'POST' && actionMatch) {
    const id = decodeURIComponent(actionMatch[1]);
    const action = actionMatch[2];
    if (action === 'verify') {
      const result = await restoreBackupSnapshot(id, { backupDir, dryRun: true });
      return sendJson(res, 200, { result });
    }
    const body = (await readJson(req).catch(() => ({}))) as { confirm?: unknown } | undefined;
    if (body?.confirm !== true) {
      return sendJson(res, 400, { error: 'Restore overwrites database files and requires { "confirm": true }' });
    }
    const result = await restoreBackupSnapshot(id, { backupDir, dryRun: false });
    return sendJson(res, 200, { result });
  }

  return NEXT;
};
