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

export type WatchdogState = 'ok' | 'degraded' | 'recovering' | 'draining';

export interface WatchdogHealthTelemetry {
  status: WatchdogState;
  processAlive?: boolean;
  restarts: number;
  consecutiveErrors?: number;
  lastHeartbeat: number;
  lastProgressAt?: number;
  progressSeq?: number;
  progressStalled?: boolean;
  loopDetected?: boolean;
  lastProgressKind?: 'token' | 'tool' | 'checkpoint' | 'test';
  activeToolSpan?: string;
  draining?: boolean;
  drainReason?: string;
  drainingSince?: number;
  canRenewLease?: boolean;
  leaseDenyReason?: string;
}

export interface ServerLeaseTelemetry {
  held: boolean;
  alive: boolean;
  stale: boolean;
  state?: 'active' | 'draining';
  pid?: number;
  port?: number;
  instanceId?: string;
  startedAt?: string;
  drainingSince?: string;
  drainReason?: string;
  handoffToPid?: number;
  ttlMs?: number;
  expiresAtMs?: number;
}

export interface DaemonHealth {
  status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'healthy' | 'degraded' | 'down';
  uptimeSeconds?: number;
  startedAt?: number;
  timestamp?: number;
  memory?: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
  };
  subsystems?: {
    server?: { running: boolean; port?: number };
    channels?: { running: boolean; activeAdapters: number };
    pollers?: { activeCount: number; pollers: Record<string, { id: string; name: string; enabled: boolean; errorCount: number }> };
    watchdog?: WatchdogHealthTelemetry;
    serverLease?: ServerLeaseTelemetry;
  };
  warnings?: string[];
  // Legacy optional fields kept for compatibility with older callers
  running?: boolean;
  pollersCount?: number;
  sources?: DaemonSourceHealth[];
  githubListenerEnabled?: boolean;
  activeLeases?: number;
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
