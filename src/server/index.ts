/**
 * Standalone API Server Entry Point (`pnpm server` / `pnpm api`).
 * 
 * Hosts every multi-agent profile in one dedicated server process.
 * Separated from src/core to maintain a strict boundary between the headless
 * multi-agent SDK and the HTTP / WebSocket transport layer.
 */
import '../core/config/bootstrap_hardware.js';
import '../core/config/env.js';
import { runAsEntry, startProfileServer } from '../core/app/server.js';
import { suspendedRunsFromEnv } from '../core/server/suspended_runs.js';
import { lessonStoreFromEnv, useLessonStore } from '../core/memory/lessons.js';
import { apiAuthFromEnv } from '../core/server/api_auth.js';
import { assertProductionSecurityBoundaries } from '../core/security/provenance.js';
import { auditStoreFromEnv } from '../core/telemetry/audit_store.js';
import { alertsFromEnv } from '../core/board/alerts.js';
import { bootstrapConnectorsFromEnv } from './connectors_bootstrap.js';
import { mnemoryClient } from '../core/memory/mnemory/client.js';
import { mnemoryStoreFromEnv } from '../core/memory/mnemory/store.js';
import { telemetryPipeline } from '../core/telemetry/event_stream.js';
import { scheduleStoreFromEnv } from '../core/scheduler/store.js';
import { improvementStoreFromEnv, useImprovementStore } from '../core/improvement/store.js';
import { boardStoreFromEnv } from '../core/board/store.js';
import { preferenceStoreFromEnv, usePreferenceStore } from '../core/preferences/store.js';
import { chatStoreFromEnv, getChatStore, useChatStore } from '../core/chat/store.js';
import { logChannelChats } from '../core/chat/channel_log.js';
import { workspaceStoreFromEnv } from '../core/workspace/store.js';
import { ChannelGateway, WebAdapter, classifierFromEnv, configFromEnv, createAdapters } from '../core/channels/index.js';
import { ensureLmsReady } from '../core/config/lms.js';

const listed = (process.env.PIPELINE_APPS ?? '').split(',').map((name) => name.trim()).filter(Boolean);

export function channelsFromEnv(): ChannelGateway | undefined {
  if (process.env.PIPELINE_CHANNELS === 'off') return undefined;
  const config = configFromEnv();
  if (!config.enabled.includes('web')) {
    config.enabled.push('web');
  }
  const adapters = createAdapters(config);
  if (!adapters.some((a) => a.id === 'web')) {
    adapters.push(new WebAdapter());
  }
  if (adapters.length === 0) return undefined;
  const gateway = new ChannelGateway({ adapters, config, intentClassifier: classifierFromEnv() });
  logChannelChats(gateway, getChatStore);
  return gateway;
}

export async function main(names: readonly string[] = process.argv.length > 2 ? process.argv.slice(2) : listed) {
  assertProductionSecurityBoundaries();
  await ensureLmsReady();
  useLessonStore(lessonStoreFromEnv());
  useImprovementStore(improvementStoreFromEnv());
  useChatStore(chatStoreFromEnv());
  const prefStore = preferenceStoreFromEnv();
  usePreferenceStore(prefStore);
  const auditStore = auditStoreFromEnv();
  telemetryPipeline.auditQueue.attach(auditStore);
  const alerts = alertsFromEnv();
  try {
    const marketplace = await bootstrapConnectorsFromEnv({ alerts, auditStore });
    const unmount = () => {
      void marketplace.unmountAll().catch(() => undefined);
    };
    process.once('SIGINT', unmount);
    process.once('SIGTERM', unmount);
  } catch (err) {
    console.warn(`[ConnectorsBootstrap] skipped: ${(err as Error)?.message ?? String(err)}`);
  }
  mnemoryClient.usePersistence(mnemoryStoreFromEnv());
  // One-time (and idempotent) copy of the stored memories into the in-process vector engine
  mnemoryClient
    .backfillEngine()
    .then((r) => r.engine && r.copied + r.failed > 0 && console.log(`[Mnemory] backfilled ${r.copied}/${r.total} memories into the engine${r.failed ? ` (${r.failed} failed)` : ''}`))
    .catch((err) => console.warn(`[Mnemory] backfill skipped: ${err?.message ?? err}`));
  const board = boardStoreFromEnv();
  if (board) {
    const sweep = board.sweepOrphanedRuns();
    if (sweep.recoveredTasks.length > 0 || sweep.expiredLeases > 0) {
      console.warn(
        `[StartupSweep] Recovered ${sweep.recoveredTasks.length} orphaned task(s) (${sweep.failedTasks.length} failed), ` +
          `interrupted ${sweep.interruptedRuns} open run(s), pruned ${sweep.expiredLeases} expired lease(s).`
      );
    }
  }
  return startProfileServer({
    apiAuth: apiAuthFromEnv(),
    only: names.length > 0 ? names : undefined,
    suspendedRuns: suspendedRunsFromEnv(),
    schedules: scheduleStoreFromEnv(),
    board,
    preferences: prefStore,
    workspaces: workspaceStoreFromEnv(),
    channels: channelsFromEnv(),
  });
}

process.on('uncaughtException', (err) => {
  console.error('\n[FATAL SERVER EXCEPTION]:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const errName = (reason as { name?: string })?.name;
  const errCode = (reason as { code?: string })?.code;
  // Cancelled fetches, voice barge-in aborts, or client disconnects should not kill the entire API server
  if (errName === 'AbortError' || errName === 'TimeoutError' || errCode === 'ABORT_ERR') {
    console.warn('[Server] Ignored unhandled abort/timeout rejection:', (reason as Error)?.message ?? reason);
    return;
  }
  console.error('\n[FATAL UNHANDLED REJECTION]:', reason);
  process.exit(1);
});

runAsEntry(import.meta.url, main);
