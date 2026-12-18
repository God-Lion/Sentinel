/**
 * The presence layer as `createServer` starts it: on the server's board, alerts and chat gateway, with the chat snapshot reading the
 * situation model. Undefined when PIPELINE_PRESENCE=0.
 */
import type http from 'node:http';
import type { Alerts } from '../board/alerts.js';
import type { BoardService } from '../board/service.js';
import type { ChannelGateway } from '../channels/gateway.js';
import { useSnapshotSources } from '../channels/system_snapshot.js';
import { getBoardService } from '../board/service.js';
import { greetingFor } from '../voice/greeting.js';
import { getWorkspaceRoot } from '../runtime/index.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import type { ApiAuthenticator } from '../server/api_auth.js';
import type { IdleStateStore } from '../runtime/idle_store.js';
import type { DailyLogWriter } from '../server/log_writer.js';
import { presenceSettings, startPresence, type PresenceRuntime } from './runtime.js';
import { attachVoiceSocket } from '../voice/ws.js';
import { attachLocalSttSocket } from '../voice/local_stt_ws.js';
import { attachChatSocket } from '../chat/ws.js';
import { attachPresenceSocket } from './ws.js';

export function startServerPresence(options: {
  board?: BoardService;
  alerts?: Alerts;
  scheduler?: Scheduler;
  gateway?: ChannelGateway;
  graphStore?: IdleStateStore;
  logWriter?: DailyLogWriter;
}): PresenceRuntime | undefined {
  const settings = presenceSettings();
  if (!settings.enabled) return undefined;
  const { gateway, logWriter } = options;
  const presence = startPresence({
    board: options.board,
    alerts: options.alerts,
    scheduler: options.scheduler,
    watchRoots: () => [getWorkspaceRoot()],
    activity: gateway?.activity,
    adapterFor: gateway ? (id) => gateway.getAdapter(id) : undefined,
    graphStore: options.graphStore,
    settings,
    log: (level, message) => logWriter?.write({ level, component: 'Presence', message }),
  });
  useSnapshotSources({ situation: presence.situation });
  return presence;
}

/**
 * Serves the WebSocket endpoints on the HTTP server, under the API's own authentication: the presence feed (`/api/presence/ws`, when
 * presence is on), the voice channel (`/api/voice/ws`, unless `PIPELINE_VOICE=0`; it needs the chat gateway), and the local STT
 * endpoint (`local_stt_ws.ts`) that channel's `ws`-mode recognizer talks to - the same server and port, not a process of its own.
 */
export function serveSockets(
  server: http.Server,
  options: { presence?: PresenceRuntime; gateway?: ChannelGateway; authenticate?: Pick<ApiAuthenticator, 'authenticate'> }
): void {
  const { presence, gateway, authenticate } = options;
  if (presence) attachPresenceSocket(server, { authenticate, runtime: () => presence });
  attachChatSocket(server, { gateway, authenticate });
  if (gateway && !/^(0|off|false|no|disabled?)$/i.test(process.env.PIPELINE_VOICE?.trim() ?? '')) {
    attachVoiceSocket(server, {
      gateway,
      authenticate,
      presence: () => presence,
      greeting: () => greetingFor({ situation: presence?.situation, notableFrom: presence?.settings.threshold, board: getBoardService() }),
    });
    attachLocalSttSocket(server, { modelDir: process.env.PIPELINE_VOICE_STT_MODEL_DIR?.trim() });
  }
}
