import { apiJson, errorMessage } from './apiClient.js';

/** What one source reported for a poll: the server's PollerResult. */
export interface DaemonPollerResult {
  sourceId: string;
  itemsFound: number;
  tasksCreated: number;
  errors?: string[];
  durationMs: number;
  timestamp: number;
}

export interface DaemonSourceHealth {
  id: string;
  type: string;
  enabled: boolean;
  intervalMs: number;
  lastPoll?: string;
  lastError?: string;
}

export interface DaemonHealth {
  status: 'healthy' | 'degraded' | 'down';
  running: boolean;
  pollersCount: number;
  sources: DaemonSourceHealth[];
  githubListenerEnabled: boolean;
  activeLeases?: number;
  uptimeSeconds?: number;
}

export const DaemonApi = {
  /** Retrieves persistent background daemon health and poller status */
  async getHealth(): Promise<DaemonHealth> {
    return await apiJson<DaemonHealth>('/daemon/health', undefined, 'GET');
  },

  /** Triggers an immediate execution of event pollers (optionally filtered by sourceId) */
  async triggerPoller(sourceId?: string): Promise<{ ok: boolean; results: DaemonPollerResult[] }> {
    // the server answers with the results keyed by source id
    const res = await apiJson<{ ok: boolean; results: Record<string, DaemonPollerResult> | DaemonPollerResult[] }>('/daemon/poller/trigger', { sourceId }, 'POST');
    return { ok: res.ok, results: Array.isArray(res.results) ? res.results : Object.values(res.results ?? {}) };
  },
};
