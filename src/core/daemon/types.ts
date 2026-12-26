/**
 * Types and interfaces for the Persistent Background Daemon subsystem.
 *
 * Coordinates continuous operation: event polling (GitHub, Email, Webhooks),
 * health telemetry, self-healing process watchdog, and graceful lifecycle management.
 */

export interface PollerResult {
  sourceId: string;
  itemsFound: number;
  tasksCreated: number;
  errors?: string[];
  durationMs: number;
  timestamp: number;
}

export interface PollerSource {
  id: string;
  name: string;
  intervalMs: number;
  enabled: boolean;
  /** Optional per-source poll timeout in milliseconds (overrides coordinator default). */
  timeoutMs?: number;
  runPoll(): Promise<PollerResult>;
}

export interface PollerStatus {
  id: string;
  name: string;
  enabled: boolean;
  intervalMs: number;
  isPolling: boolean;
  lastPollAt?: number;
  lastResult?: PollerResult;
  errorCount: number;
}

export interface GitHubListenerConfig {
  repo?: string;
  token?: string;
  webhookSecret?: string;
  pollIntervalMs?: number;
  branch?: string;
  enablePrReview?: boolean;
  enableIssueTriage?: boolean;
  /** GitHub REST API base URL (default `https://api.github.com`). */
  apiBaseUrl?: string;
  /** Optional injected fetch for tests or custom egress proxy. */
  fetch?: typeof fetch;
}

export interface GitHubEventPayload {
  action?: string;
  repository?: { full_name?: string; html_url?: string };
  sender?: { login?: string };
  pull_request?: {
    number: number;
    title: string;
    body?: string;
    html_url: string;
    head: { ref: string; sha: string };
  };
  issue?: {
    number: number;
    title: string;
    body?: string;
    html_url: string;
    labels?: Array<{ name: string }>;
  };
  ref?: string;
  commits?: Array<{ id: string; message: string; author: { name: string } }>;
}

export interface EmailMessage {
  id: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  date: number;
  headers?: Record<string, string>;
}

export interface EmailPollerConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  tls?: boolean;
  mailbox?: string;
  pollIntervalMs?: number;
  filterKeywords?: string[];
  autoTriage?: boolean;
  mock?: boolean;
  /** Injectable IMAP/mail client (defaults to `ImapInboundClient` when `host` is set). */
  inboundClient?: { fetchUnread(config: EmailPollerConfig): Promise<EmailMessage[]> };
}

export type HealthStatus = 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY';

export type WatchdogState = 'ok' | 'degraded' | 'recovering' | 'draining';

export type ProgressProofKind = 'token' | 'tool' | 'checkpoint' | 'test';

export interface ProgressProof {
  /** Monotonic sequence incremented only on non-repeating forward progress. */
  seq: number;
  at: number;
  kind: ProgressProofKind;
  /** Optional action/target digest used to detect identical repeating loops. */
  fingerprint?: string;
  activeToolSpan?: string;
}

export interface WatchdogSnapshot {
  status: WatchdogState;
  /** Control-plane liveness (timer loop is running). */
  processAlive: boolean;
  lastHeartbeat: number;
  /** Inference/execution-plane progress (gated against loops and stalls). */
  lastProgressAt: number;
  progressSeq: number;
  progressStalled: boolean;
  loopDetected: boolean;
  lastProgressKind?: ProgressProofKind;
  activeToolSpan?: string;
  draining: boolean;
  drainReason?: string;
  drainingSince?: number;
  restarts: number;
  consecutiveErrors: number;
  running: boolean;
}

export interface SubsystemHealth {
  server?: {
    running: boolean;
    port?: number;
  };
  channels?: {
    running: boolean;
    activeAdapters: number;
  };
  scheduler?: {
    running: boolean;
  };
  autopilot?: {
    running: boolean;
  };
  pollers?: {
    activeCount: number;
    pollers: Record<string, PollerStatus>;
  };
  watchdog?: {
    status: WatchdogState;
    processAlive?: boolean;
    restarts: number;
    consecutiveErrors?: number;
    lastHeartbeat: number;
    lastProgressAt?: number;
    progressSeq?: number;
    progressStalled?: boolean;
    loopDetected?: boolean;
    lastProgressKind?: ProgressProofKind;
    activeToolSpan?: string;
    draining?: boolean;
    drainReason?: string;
    drainingSince?: number;
    canRenewLease?: boolean;
    leaseDenyReason?: string;
  };
  serverLease?: {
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
  };
  githubAuth?: {
    installed: boolean;
    authenticated: boolean;
    source: string;
    restored: boolean;
    checkedAt: number;
    error?: string;
  };
  serafort?: {
    reachable: boolean;
    status: HealthStatus;
    httpStatus: number;
    url: string;
    checkedAt: number;
    latencyMs: number;
    security?: {
      rlsRoles: 'ok' | 'fail' | 'unknown' | 'skipped';
      redisEviction: 'ok' | 'fail' | 'unknown' | 'skipped';
    };
    redis?: string;
    error?: string;
  };
  arelis?: {
    reachable: boolean;
    status: HealthStatus;
    httpStatus: number;
    url: string;
    checkedAt: number;
    latencyMs: number;
    database?: string;
    redis?: string;
    serafortJwks?: string;
    killSwitchActive?: boolean;
    workerQueueCounts?: Record<string, number>;
    metrics?: {
      workerKillSwitchBlocksTotal?: number;
      workerAuthDecisionsTotal?: number;
      scrapingErrorsTotal?: number;
      httpRequestsTotal?: number;
    };
    error?: string;
  };
}

export interface DaemonHealth {
  status: HealthStatus;
  uptimeSeconds: number;
  startedAt: number;
  timestamp: number;
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
  };
  subsystems: SubsystemHealth;
  warnings?: string[];
}

export interface WatchdogOptions {
  heartbeatIntervalMs?: number;
  /** Max time without accepted forward progress before `progressStalled` flips true. Default: 120_000 ms. */
  progressStallMs?: number;
  /** Consecutive identical progress fingerprints required to flag `loopDetected`. Default: 3. */
  maxRepeatedFingerprint?: number;
  maxConsecutiveErrors?: number;
  autoRecover?: boolean;
  onCrash?: (error: Error) => Promise<void> | void;
  onRecover?: () => Promise<void> | void;
  /** Called synchronously during `enterDrain()` so lease files persist `draining` before SIGTERM/exit. */
  onDrain?: (reason?: string) => Promise<void> | void;
  /** Exit the process after an uncaughtException so corrupted state cannot continue (defaults to true outside tests). */
  exitOnUncaught?: boolean;
  /** Hook invoked with exit code on fatal uncaughtException (defaults to `process.exit`). */
  onFatalExit?: (code: number) => void;
}

export interface DaemonRemotePollerConfig {
  baseUrl?: string;
  tenantId?: string;
  monitorToken?: string;
  pollIntervalMs?: number;
  scrapeMetrics?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface DaemonOptions {
  port?: number;
  channels?: boolean;
  pollers?: {
    github?: GitHubListenerConfig;
    email?: EmailPollerConfig;
    serafort?: DaemonRemotePollerConfig;
    arelis?: DaemonRemotePollerConfig;
    custom?: PollerSource[];
  };
  watchdog?: WatchdogOptions;
  alerts?: {
    raise(input: {
      key: string;
      kind: 'serafort_posture_degraded' | 'arelis_health_degraded';
      severity: 'info' | 'warning' | 'critical';
      title: string;
      detail?: string;
      repeatAfterMs?: number;
    }): boolean;
    resolve(key: string): void;
  };
  auditStore?: {
    append(job: {
      runId: string;
      tenantId: string;
      workflowName: string;
      taskTree: Record<string, unknown>;
      tokenCount: number;
      durationMs: number;
      actorId: string;
      timestamp: string;
    }): unknown;
  };
  taskDispatcher?: (task: {
    title: string;
    description: string;
    source: string;
    metadata?: Record<string, unknown>;
  }) => Promise<string | undefined>;
}
