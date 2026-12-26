/**
 * Master Daemon Supervisor.
 *
 * Coordinates long-running continuous background execution:
 * API server, ChannelGateway, EventPoller (GitHub, Email), HealthMonitor, and ProcessWatchdog.
 */
import type * as http from 'node:http';
import type {
  DaemonOptions,
  DaemonHealth,
  DaemonRemotePollerConfig,
  PollerResult,
  PollerSource,
} from './types.js';
import { EventPoller } from './event_poller.js';
import { GitHubListener } from './github_listener.js';
import { EmailPoller } from './email_poller.js';
import { HealthMonitor } from './health.js';
import { ProcessWatchdog } from './watchdog.js';
import { ChannelGateway } from '../channels/gateway.js';
import { GitHubAuthMonitor, sharedGitHubAuthMonitor } from './github_auth_guard.js';

export function remotePollersFromEnv(env: NodeJS.ProcessEnv = process.env): {
  serafort?: DaemonRemotePollerConfig;
  arelis?: DaemonRemotePollerConfig;
} {
  const serafortUrl = env.SERAFORT_URL?.trim();
  const arelisUrl = env.ARELIS_URL?.trim();
  return {
    serafort: serafortUrl
      ? {
          baseUrl: serafortUrl,
          tenantId: env.SERAFORT_TENANT_ID?.trim() || undefined,
          monitorToken: env.SERAFORT_MONITOR_TOKEN?.trim() || undefined,
          pollIntervalMs: Number(env.SERAFORT_POLL_INTERVAL_MS || 60_000),
        }
      : undefined,
    arelis: arelisUrl
      ? {
          baseUrl: arelisUrl,
          tenantId: env.ARELIS_TENANT_ID?.trim() || undefined,
          monitorToken: env.ARELIS_MONITOR_TOKEN?.trim() || undefined,
          pollIntervalMs: Number(env.ARELIS_POLL_INTERVAL_MS || 60_000),
        }
      : undefined,
  };
}

export class DaemonManager {
  private readonly options: DaemonOptions;
  private server?: http.Server;
  private readonly gateway?: ChannelGateway;
  private readonly poller: EventPoller;
  private readonly githubListener?: GitHubListener;
  private readonly emailPoller?: EmailPoller;
  private readonly health: HealthMonitor;
  private readonly watchdog: ProcessWatchdog;
  private readonly githubAuth: GitHubAuthMonitor;
  private running = false;

  constructor(options: DaemonOptions = {}, server?: http.Server, gateway?: ChannelGateway) {
    this.options = options;
    this.server = server;
    this.gateway = gateway;

    // 1. Initialize EventPoller and built-in sources
    this.poller = new EventPoller();

    const dispatcher = options.taskDispatcher;

    // GitHub Listener
    if (options.pollers?.github) {
      this.githubListener = new GitHubListener(options.pollers.github, dispatcher);
      this.poller.registerSource(this.githubListener);
    }

    // Email Poller
    if (options.pollers?.email) {
      this.emailPoller = new EmailPoller(options.pollers.email, dispatcher);
      this.poller.registerSource(this.emailPoller);
    }

    // Custom pollers
    if (options.pollers?.custom) {
      for (const customSource of options.pollers.custom) {
        this.poller.registerSource(customSource);
      }
    }

    // 2. Initialize Watchdog & GitHub CLI Auth Monitor
    this.watchdog = new ProcessWatchdog(options.watchdog);
    this.githubAuth = sharedGitHubAuthMonitor;

    // 3. Initialize HealthMonitor
    this.health = new HealthMonitor({
      server: this.server,
      gateway: this.gateway,
      poller: this.poller,
      watchdog: this.watchdog,
      githubAuth: this.githubAuth,
      serafort: options.pollers?.serafort?.baseUrl
        ? {
            baseUrl: options.pollers.serafort.baseUrl,
            tenantId: options.pollers.serafort.tenantId,
            monitorToken: options.pollers.serafort.monitorToken,
            timeoutMs: options.pollers.serafort.timeoutMs,
            fetchImpl: options.pollers.serafort.fetchImpl,
          }
        : undefined,
      arelis: options.pollers?.arelis?.baseUrl
        ? {
            baseUrl: options.pollers.arelis.baseUrl,
            tenantId: options.pollers.arelis.tenantId,
            monitorToken: options.pollers.arelis.monitorToken,
            scrapeMetrics: options.pollers.arelis.scrapeMetrics,
            timeoutMs: options.pollers.arelis.timeoutMs,
            fetchImpl: options.pollers.arelis.fetchImpl,
          }
        : undefined,
    });

    // 4. Register scheduled remote read-only telemetry pollers (SeraFort & Arelis)
    if (options.pollers?.serafort?.baseUrl) {
      this.poller.registerSource(this.createSerafortPollerSource(options.pollers.serafort));
    }
    if (options.pollers?.arelis?.baseUrl) {
      this.poller.registerSource(this.createArelisPollerSource(options.pollers.arelis));
    }
  }

  private createSerafortPollerSource(cfg: DaemonRemotePollerConfig): PollerSource {
    const intervalMs = Number(cfg.pollIntervalMs || 60_000);
    const tenantId = cfg.tenantId || 'serafort';
    const alerts = this.options.alerts;
    const auditStore = this.options.auditStore;
    return {
      id: 'serafort_health',
      name: 'SeraFort Health & Posture Poller',
      intervalMs,
      enabled: true,
      runPoll: async (): Promise<PollerResult> => {
        const start = Date.now();
        const result = await this.health.refreshSerafort();
        const durationMs = Date.now() - start;
        if (!result) {
          return { sourceId: 'serafort_health', itemsFound: 0, tasksCreated: 0, durationMs, timestamp: Date.now() };
        }
        const checkAndSignal = (
          key: string,
          bad: boolean,
          severity: 'warning' | 'critical',
          title: string,
          detail: string
        ) => {
          if (bad) alerts?.raise({ key, kind: 'serafort_posture_degraded', severity, title, detail, repeatAfterMs: 300_000 });
          else alerts?.resolve(key);
        };
        checkAndSignal(
          'serafort:reachable',
          !result.reachable,
          'critical',
          'SeraFort unreachable',
          result.error || `HTTP ${result.httpStatus} from ${result.url}`
        );
        if (result.reachable) {
          const rls = result.security?.rlsRoles;
          const evict = result.security?.redisEviction;
          checkAndSignal(
            'serafort:rls_roles',
            rls === 'fail' || rls === 'unknown',
            rls === 'fail' ? 'critical' : 'warning',
            'SeraFort RLS roles degraded',
            `security.rlsRoles=${rls}`
          );
          checkAndSignal(
            'serafort:redis_eviction',
            evict === 'fail' || evict === 'unknown',
            evict === 'fail' ? 'critical' : 'warning',
            'SeraFort Redis eviction policy degraded',
            `security.redisEviction=${evict}`
          );
          checkAndSignal(
            'serafort:redis',
            Boolean(result.redis && result.redis !== 'ok'),
            'critical',
            'SeraFort Redis unhealthy',
            `services.redis=${result.redis}`
          );
        }
        auditStore?.append({
          runId: `probe-serafort-${result.checkedAt}`,
          tenantId,
          workflowName: 'telemetry.serafort_probe',
          taskTree: {
            status: result.status,
            reachable: result.reachable,
            httpStatus: result.httpStatus,
            latencyMs: result.latencyMs,
            security: result.security ?? null,
            redis: result.redis ?? null,
            warnings: result.warnings,
          },
          tokenCount: 0,
          durationMs,
          actorId: 'sentinel:daemon',
          timestamp: new Date(result.checkedAt).toISOString(),
        });
        return {
          sourceId: 'serafort_health',
          itemsFound: result.warnings.length,
          tasksCreated: 0,
          errors: result.error ? [result.error] : undefined,
          durationMs,
          timestamp: Date.now(),
        };
      },
    };
  }

  private createArelisPollerSource(cfg: DaemonRemotePollerConfig): PollerSource {
    const intervalMs = Number(cfg.pollIntervalMs || 60_000);
    const tenantId = cfg.tenantId || 'arelis';
    const alerts = this.options.alerts;
    const auditStore = this.options.auditStore;
    return {
      id: 'arelis_health',
      name: 'Arelis Health & Metrics Poller',
      intervalMs,
      enabled: true,
      runPoll: async (): Promise<PollerResult> => {
        const start = Date.now();
        const result = await this.health.refreshArelis();
        const durationMs = Date.now() - start;
        if (!result) {
          return { sourceId: 'arelis_health', itemsFound: 0, tasksCreated: 0, durationMs, timestamp: Date.now() };
        }
        const checkAndSignal = (
          key: string,
          bad: boolean,
          severity: 'warning' | 'critical',
          title: string,
          detail: string
        ) => {
          if (bad) alerts?.raise({ key, kind: 'arelis_health_degraded', severity, title, detail, repeatAfterMs: 300_000 });
          else alerts?.resolve(key);
        };
        checkAndSignal(
          'arelis:reachable',
          !result.reachable,
          'critical',
          'Arelis unreachable',
          result.error || `HTTP ${result.httpStatus} from ${result.url}`
        );
        if (result.reachable) {
          checkAndSignal(
            'arelis:database',
            Boolean(result.database && !['healthy', 'ok'].includes(result.database)),
            'critical',
            'Arelis database unhealthy',
            `database.status=${result.database}`
          );
          checkAndSignal(
            'arelis:redis',
            Boolean(result.redis && !['healthy', 'ok', 'skipped'].includes(result.redis)),
            'warning',
            'Arelis Redis degraded',
            `redis.status=${result.redis}`
          );
          checkAndSignal(
            'arelis:serafort_jwks',
            Boolean(result.serafortJwks && !['healthy', 'ok', 'skipped'].includes(result.serafortJwks)),
            'warning',
            'Arelis SeraFort JWKS degraded',
            `serafort_jwks.status=${result.serafortJwks}`
          );
          checkAndSignal(
            'arelis:kill_switch',
            Boolean(result.killSwitchActive),
            'critical',
            'Arelis worker kill-switch ACTIVE',
            'worker_queue.kill_switch_active=true'
          );
        }
        auditStore?.append({
          runId: `probe-arelis-${result.checkedAt}`,
          tenantId,
          workflowName: 'telemetry.arelis_probe',
          taskTree: {
            status: result.status,
            reachable: result.reachable,
            httpStatus: result.httpStatus,
            latencyMs: result.latencyMs,
            database: result.database ?? null,
            redis: result.redis ?? null,
            serafortJwks: result.serafortJwks ?? null,
            killSwitchActive: Boolean(result.killSwitchActive),
            workerQueueCounts: result.workerQueueCounts ?? null,
            metrics: result.metrics ?? null,
            warnings: result.warnings,
          },
          tokenCount: 0,
          durationMs,
          actorId: 'sentinel:daemon',
          timestamp: new Date(result.checkedAt).toISOString(),
        });
        return {
          sourceId: 'arelis_health',
          itemsFound: result.warnings.length,
          tasksCreated: 0,
          errors: result.error ? [result.error] : undefined,
          durationMs,
          timestamp: Date.now(),
        };
      },
    };
  }

  /** Exposes HealthMonitor for direct refresh/testing. */
  getHealthMonitor(): HealthMonitor {
    return this.health;
  }

  /**
   * Attaches or updates the active HTTP server instance.
   */
  attachServer(server: http.Server): void {
    this.server = server;
    this.health.attachSubsystems({ server });
  }

  /**
   * Starts all daemon services.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // 1. Start Watchdog & GitHub CLI Auth Monitor
    this.watchdog.start();
    if (process.env.NODE_ENV !== 'test') {
      this.githubAuth.start();
    }

    // 2. Start Channel Gateway if present
    if (this.gateway && !this.gateway.running) {
      await this.gateway.start();
    }

    // 3. Start Event Poller
    await this.poller.start();

    console.log('[DaemonManager] Background daemon started successfully');
  }

  /**
   * Stops all daemon services gracefully.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    // 1. Stop Event Poller
    await this.poller.stop();

    // 2. Stop Channel Gateway
    if (this.gateway && this.gateway.running) {
      await this.gateway.stop();
    }

    // 3. Stop Watchdog & GitHub CLI Auth Monitor
    this.watchdog.stop();
    this.githubAuth.stop();

    // 4. Close HTTP Server if managed
    if (this.server && this.server.listening) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    }

    console.log('[DaemonManager] Background daemon stopped');
  }

  /**
   * Manually triggers a poll cycle for one or all sources.
   */
  async triggerPoll(sourceId?: string): Promise<Record<string, PollerResult>> {
    return this.poller.triggerPoll(sourceId);
  }

  /**
   * Returns current health report.
   */
  getHealth(): DaemonHealth {
    return this.health.getReport();
  }

  /**
   * Exposes internal components for testing and inspection.
   */
  getPoller(): EventPoller {
    return this.poller;
  }

  getGitHubListener(): GitHubListener | undefined {
    return this.githubListener;
  }

  getEmailPoller(): EmailPoller | undefined {
    return this.emailPoller;
  }

  getWatchdog(): ProcessWatchdog {
    return this.watchdog;
  }

  isRunning(): boolean {
    return this.running;
  }
}

/** Singleton shared daemon instance */
let sharedDaemon: DaemonManager | undefined;

export function getSharedDaemon(options?: DaemonOptions): DaemonManager {
  if (!sharedDaemon) {
    sharedDaemon = new DaemonManager(options);
  }
  return sharedDaemon;
}

export function resetSharedDaemon(): void {
  sharedDaemon = undefined;
}
