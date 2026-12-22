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
}

export interface DaemonOptions {
  port?: number;
  channels?: boolean;
  pollers?: {
    github?: GitHubListenerConfig;
    email?: EmailPollerConfig;
    custom?: PollerSource[];
  };
  watchdog?: WatchdogOptions;
  taskDispatcher?: (task: {
    title: string;
    description: string;
    source: string;
    metadata?: Record<string, unknown>;
  }) => Promise<string | undefined>;
}
