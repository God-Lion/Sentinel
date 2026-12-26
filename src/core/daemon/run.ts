/**
 * Standalone Daemon Process CLI Entrypoint.
 *
 * Runs the complete agent pipeline in persistent daemon mode with live
 * server, channel gateway, external event pollers, and self-healing watchdog.
 */
import '../config/bootstrap_hardware.js';
import '../config/env.js';
import { main, channelsFromEnv } from '../server.js';
import { cleanupLms } from '../config/lms.js';
import { alertsFromEnv } from '../board/alerts.js';
import { auditStoreFromEnv } from '../telemetry/audit_store.js';
import { DaemonManager, remotePollersFromEnv } from './daemon.js';

export async function runDaemon() {
  console.log('----------------------------------------------------');
  console.log('🤖 Enterprise Multi-Agent Pipeline Daemon Starting');
  console.log('----------------------------------------------------');

  const server = await main();
  const gateway = channelsFromEnv();
  const remotePollers = remotePollersFromEnv();
  const alerts = alertsFromEnv();
  const auditStore = auditStoreFromEnv();

  const daemon = new DaemonManager(
    {
      alerts,
      auditStore,
      pollers: {
        github: {
          repo: process.env.GITHUB_REPOSITORY,
          token: process.env.GITHUB_TOKEN,
          webhookSecret: process.env.GITHUB_WEBHOOK_SECRET,
          pollIntervalMs: Number(process.env.GITHUB_POLL_INTERVAL_MS || 60000),
        },
        email: {
          host: process.env.EMAIL_HOST,
          port: Number(process.env.EMAIL_PORT || 993),
          user: process.env.EMAIL_USER,
          password: process.env.EMAIL_PASSWORD,
          pollIntervalMs: Number(process.env.EMAIL_POLL_INTERVAL_MS || 60000),
          filterKeywords: process.env.EMAIL_FILTER_KEYWORDS
            ? process.env.EMAIL_FILTER_KEYWORDS.split(',').map((k) => k.trim())
            : undefined,
        },
        serafort: remotePollers.serafort,
        arelis: remotePollers.arelis,
      },
    },
    server,
    gateway
  );

  await daemon.start();

  const shutdown = async (signal: string) => {
    console.log(`\n[Daemon] Received ${signal}, shutting down gracefully...`);
    await daemon.stop();
    cleanupLms();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  console.log('[Daemon] Ready and listening for events. Press Ctrl+C to exit.');
  return daemon;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  runDaemon().catch((err) => {
    console.error('[Daemon] Fatal error during startup:', err);
    process.exit(1);
  });
}
