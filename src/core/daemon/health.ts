/**
 * Daemon Health Monitor.
 *
 * Continuously aggregates health signals from all subsystem components:
 * Process memory, uptime, HTTP server, channel adapters, event pollers, and watchdog.
 */
import type * as http from 'node:http';
import type {
  DaemonHealth,
  HealthStatus,
  SubsystemHealth,
} from './types.js';
import type { EventPoller } from './event_poller.js';
import type { ProcessWatchdog } from './watchdog.js';
import type { ChannelGateway } from '../channels/gateway.js';
import type { GitHubAuthMonitor } from './github_auth_guard.js';
import { readServerLease } from '../server/lease.js';
import { probeSerafort, type SerafortProbeOptions, type SerafortProbeResult } from './serafort_probe.js';

export interface HealthMonitorOptions {
  server?: http.Server;
  gateway?: ChannelGateway;
  poller?: EventPoller;
  watchdog?: ProcessWatchdog;
  githubAuth?: GitHubAuthMonitor;
  serafort?: SerafortProbeOptions;
}

export class HealthMonitor {
  private readonly startedAt: number = Date.now();
  private server?: http.Server;
  private gateway?: ChannelGateway;
  private poller?: EventPoller;
  private watchdog?: ProcessWatchdog;
  private githubAuth?: GitHubAuthMonitor;
  private serafortConfig?: SerafortProbeOptions;
  private lastSerafortResult?: SerafortProbeResult;

  constructor(options: HealthMonitorOptions = {}) {
    this.server = options.server;
    this.gateway = options.gateway;
    this.poller = options.poller;
    this.watchdog = options.watchdog;
    this.githubAuth = options.githubAuth;
    this.serafortConfig = options.serafort;
  }

  attachSubsystems(options: HealthMonitorOptions): void {
    if (options.server) this.server = options.server;
    if (options.gateway) this.gateway = options.gateway;
    if (options.poller) this.poller = options.poller;
    if (options.watchdog) this.watchdog = options.watchdog;
    if (options.githubAuth) this.githubAuth = options.githubAuth;
    if (options.serafort) this.serafortConfig = options.serafort;
  }

  /**
   * Refreshes the cached remote SeraFort health probe snapshot (separate server over HTTPS).
   */
  async refreshSerafort(): Promise<SerafortProbeResult | undefined> {
    if (!this.serafortConfig?.baseUrl) return undefined;
    this.lastSerafortResult = await probeSerafort(this.serafortConfig);
    return this.lastSerafortResult;
  }

  /**
   * Generates a comprehensive health report.
   */
  getReport(): DaemonHealth {
    const now = Date.now();
    const uptimeSeconds = Math.floor((now - this.startedAt) / 1000);
    const mem = process.memoryUsage();

    const memoryMb = {
      rssMb: Math.round(mem.rss / (1024 * 1024)),
      heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
      heapTotalMb: Math.round(mem.heapTotal / (1024 * 1024)),
      externalMb: Math.round(mem.external / (1024 * 1024)),
    };

    const warnings: string[] = [];

    // Subsystem status inspections
    const subsystems: SubsystemHealth = {};

    // 1. Server
    if (this.server) {
      const isListening = this.server.listening;
      let port: number | undefined;
      const addr = this.server.address();
      if (addr && typeof addr === 'object') {
        port = addr.port;
      }
      subsystems.server = { running: isListening, port };
      if (!isListening) warnings.push('HTTP API server is not listening');
    }

    // 2. Channels
    if (this.gateway) {
      const isRunning = this.gateway.running;
      const activeAdapters = this.gateway.listAdapters().length;
      subsystems.channels = { running: isRunning, activeAdapters };
    }

    // 3. Pollers
    if (this.poller) {
      const pollerStatus = this.poller.getStatus();
      const activeCount = Object.values(pollerStatus).filter((p) => p.enabled).length;
      subsystems.pollers = { activeCount, pollers: pollerStatus };

      for (const [id, p] of Object.entries(pollerStatus)) {
        if (p.errorCount > 0) {
          warnings.push(`Poller "${id}" encountered ${p.errorCount} consecutive errors`);
        }
      }
    }

    // 4. Watchdog
    if (this.watchdog) {
      const wd = this.watchdog.getStatus();
      const renewal = this.watchdog.canRenewLease(now);
      subsystems.watchdog = {
        status: wd.status,
        processAlive: wd.processAlive,
        restarts: wd.restarts,
        consecutiveErrors: wd.consecutiveErrors,
        lastHeartbeat: wd.lastHeartbeat,
        lastProgressAt: wd.lastProgressAt,
        progressSeq: wd.progressSeq,
        progressStalled: wd.progressStalled,
        loopDetected: wd.loopDetected,
        lastProgressKind: wd.lastProgressKind,
        activeToolSpan: wd.activeToolSpan,
        draining: wd.draining,
        drainReason: wd.drainReason,
        drainingSince: wd.drainingSince,
        canRenewLease: renewal.renewable,
        leaseDenyReason: renewal.reason,
      };
      if (wd.status === 'recovering') {
        warnings.push('Watchdog is currently executing recovery');
      } else if (wd.draining) {
        warnings.push(`Watchdog is draining${wd.drainReason ? ` (${wd.drainReason})` : ''}`);
      } else if (wd.loopDetected) {
        warnings.push('Watchdog detected repeated progress fingerprint (possible tool loop)');
      } else if (wd.progressStalled) {
        warnings.push('Watchdog progress plane is stalled');
      }
    }

    // 4b. Server lease (server.lease.json)
    try {
      const leaseInfo = readServerLease();
      if (leaseInfo.lease) {
        subsystems.serverLease = {
          held: true,
          alive: leaseInfo.alive,
          stale: leaseInfo.stale,
          state: leaseInfo.lease.state ?? 'active',
          pid: leaseInfo.lease.pid,
          port: leaseInfo.lease.port,
          instanceId: leaseInfo.lease.instanceId,
          startedAt: leaseInfo.lease.startedAt,
          drainingSince: leaseInfo.lease.drainingSince,
          drainReason: leaseInfo.lease.drainReason,
          handoffToPid: leaseInfo.lease.handoffToPid,
          ttlMs: leaseInfo.lease.ttlMs,
          expiresAtMs: leaseInfo.lease.expiresAtMs,
        };
        if (leaseInfo.lease.state === 'draining') {
          warnings.push(`Server lease is draining${leaseInfo.lease.drainReason ? ` (${leaseInfo.lease.drainReason})` : ''}`);
        } else if (leaseInfo.stale) {
          warnings.push('Server lease file is stale');
        }
      } else {
        subsystems.serverLease = {
          held: false,
          alive: false,
          stale: leaseInfo.stale,
        };
      }
    } catch {
      // Best-effort lease inspection
    }

    // 5. GitHub CLI Auth
    if (this.githubAuth) {
      const gh = this.githubAuth.getStatus();
      if (gh) {
        subsystems.githubAuth = gh;
        if (gh.installed && !gh.authenticated) {
          warnings.push(`GitHub CLI is not authenticated (${gh.error ?? 'run pnpm colab:github-auth'})`);
        }
      }
    }

    // 6. Remote SeraFort Control Plane (cached snapshot from refreshSerafort())
    if (this.lastSerafortResult) {
      const sf = this.lastSerafortResult;
      subsystems.serafort = {
        reachable: sf.reachable,
        status: sf.status,
        httpStatus: sf.httpStatus,
        url: sf.url,
        checkedAt: sf.checkedAt,
        latencyMs: sf.latencyMs,
        security: sf.security,
        redis: sf.redis,
        error: sf.error,
      };
      for (const w of sf.warnings) {
        warnings.push(w);
      }
    }

    // Evaluate health state
    let status: HealthStatus = 'HEALTHY';

    if (
      (this.server && !this.server.listening) ||
      (this.watchdog && this.watchdog.getStatus().status === 'recovering') ||
      memoryMb.heapUsedMb > 1500
    ) {
      status = 'UNHEALTHY';
    } else if (warnings.length > 0) {
      status = 'DEGRADED';
    }

    return {
      status,
      uptimeSeconds,
      startedAt: this.startedAt,
      timestamp: now,
      memory: memoryMb,
      subsystems,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }
}
