/**
 * Typed UI client for `/api/memory/export` and `/api/memory/import/*`.
 * Uses `import type` only from `src/core/` to respect the UI/Core boundary.
 */
import type {
  MemoryImportMode,
  MemoryImportPreview,
  MemoryImportResult,
  MemorySnapshotEnvelope,
} from '../../core/server/memory_snapshot_service.js';
import type { RestoreResult } from '../../core/utils/sqlite_backup.js';
import { apiFetch, apiJson } from './apiClient.js';

export type {
  MemoryImportMode,
  MemoryImportPreview,
  MemoryImportResult,
  MemorySnapshotEnvelope,
} from '../../core/server/memory_snapshot_service.js';

function parseFilename(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = header.match(/filename="?([^";]+)"?/i);
  return match?.[1]?.trim() || fallback;
}

export const MemorySnapshotApi = {
  async downloadExport(agentId?: string): Promise<{ fileName: string; sizeBytes: number }> {
    const query = agentId && agentId !== 'all' ? `?agentId=${encodeURIComponent(agentId)}&format=download` : '?format=download';
    const res = await apiFetch(`/memory/export${query}`, undefined, 'GET');
    const blob = await res.blob();
    const fileName = parseFilename(res.headers.get('content-disposition'), 'memories-snapshot.json');
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
    return { fileName, sizeBytes: blob.size };
  },

  previewImport(snapshot: unknown): Promise<MemoryImportPreview> {
    return apiJson<MemoryImportPreview>('/memory/import/preview', { snapshot }, 'POST');
  },

  commitImport(options: {
    dryRunToken: string;
    mode: MemoryImportMode;
    confirmReplace?: boolean;
  }): Promise<MemoryImportResult> {
    return apiJson<MemoryImportResult>('/memory/import', options, 'POST');
  },

  restoreBackup(backupId: string): Promise<{ result: RestoreResult }> {
    return apiJson<{ result: RestoreResult }>(`/backups/${encodeURIComponent(backupId)}/restore`, { confirm: true }, 'POST');
  },
};
