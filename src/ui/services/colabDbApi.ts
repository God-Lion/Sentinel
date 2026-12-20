/**
 * Typed UI client for the `/api/colab/db/*` endpoints.
 * Respects the UI/Core boundary: uses `import type` only from `src/core/`.
 */
import type {
  ColabDbExportFormat,
  ColabDbJob,
  ColabDbPullRequest,
  ColabDbStatusResponse,
} from '../../core/server/colab_db_service.js';
import { apiFetch, apiJson, apiUrl } from './apiClient.js';

export type {
  ColabDbDatabaseSummary,
  ColabDbExportFormat,
  ColabDbJob,
  ColabDbJobStatus,
  ColabDbParsedReport,
  ColabDbPullRequest,
  ColabDbSourceMode,
  ColabDbStatusResponse,
} from '../../core/server/colab_db_service.js';

export const colabDbExportUrl = (format: ColabDbExportFormat = 'bundle'): string =>
  apiUrl(`/colab/db/export?format=${encodeURIComponent(format)}`);

function parseDownloadFilename(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = header.match(/filename="?([^";]+)"?/i);
  return match?.[1]?.trim() || fallback;
}

export const ColabDbApi = {
  getStatus: (): Promise<ColabDbStatusResponse> =>
    apiJson<ColabDbStatusResponse>('/colab/db/status', undefined, 'GET'),

  startPull: (request: ColabDbPullRequest): Promise<{ job: ColabDbJob }> =>
    apiJson<{ job: ColabDbJob }>('/colab/db/pull', request, 'POST'),

  getJob: (id: string): Promise<{ job: ColabDbJob }> =>
    apiJson<{ job: ColabDbJob }>(`/colab/db/jobs/${encodeURIComponent(id)}`, undefined, 'GET'),

  async downloadExport(format: ColabDbExportFormat = 'bundle'): Promise<{ fileName: string; sizeBytes: number }> {
    const res = await apiFetch(`/colab/db/export?format=${encodeURIComponent(format)}`, undefined, 'GET');
    const blob = await res.blob();
    const fallback =
      format === 'json' ? 'colab-db-parsed.json' : format === 'summary' ? 'colab-db-summary.md' : 'colab-db.tar.gz';
    const fileName = parseDownloadFilename(res.headers.get('content-disposition'), fallback);
    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
    return { fileName, sizeBytes: blob.size };
  },
};
