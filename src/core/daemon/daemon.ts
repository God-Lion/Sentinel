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
  PollerResult,
} from './types.js';
import { EventPoller } from './event_poller.js';
import { GitHubListener } from './github_listener.js';
import { EmailPoller } from './email_poller.js';
import { HealthMonitor } from './health.js';
import { ProcessWatchdog } from './watchdog.js';
import { ChannelGateway } from '../channels/gateway.js';
import { GitHubAuthMonitor, sharedGitHubAuthMonitor } from './github_auth_guard.js';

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
    });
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
