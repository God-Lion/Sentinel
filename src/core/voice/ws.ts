/**
 * The voice channel: `/api/voice/ws`. One WebSocket carries the microphone up and Seraph's voice down.
 *
 * From the page
 *   binary                                  microphone audio: 16 kHz mono PCM16 little-endian, any chunk size (20-100 ms is usual)
 *   { type: 'start', mode?, bargeIn?, endpointMs?, conversationId?, announce?, greet? }
 *       mode: 'vad' (default: the server hears where you start and stop) or 'ptt' (push-to-talk: you say where)
 *       bargeIn: true only if the page cancels the echo of its own speakers; then speaking over Seraph interrupts it
 *       conversationId: the chat this belongs to; without one a new chat is started by the first thing said
 *       announce: false to not have notices spoken to you (default true)
 *       greet: true to have Seraph speak first, once it is ready (a greeting and what is new; PIPELINE_VOICE_GREET=0 keeps it quiet)
 *   { type: 'ptt', down: boolean }   { type: 'interrupt' }   { type: 'say', text }   { type: 'ping' }   { type: 'stop' }
 *
 * To the page
 *   binary                                  Seraph's voice: PCM16 mono at `speechRate` (from `ready`), in order
 *   JSON messages of the `ServerMessage` kinds (session.ts): ready, state, vad, announce, transcript, status, reply, reply_done, turn,
 *   audio_end, interrupted, duck (turn the voice down/up while someone may be speaking over it), no_speech, error, pong
 *
 * The same checks as the HTTP API and the presence socket (`admitUpgrade`). The recognizer and the voice are shared by every
 * connection and started on the first one; the last one out does not stop them (they stop after ten idle minutes, or with the server).
 */
import EventEmitter from 'node:events';
import type http from 'node:http';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { ActivityWatcher } from '../channels/activity.js';
import type { ChannelGateway } from '../channels/gateway.js';
import type { PresenceRuntime } from '../presence/runtime.js';
import type { ApiAuthenticator } from '../server/api_auth.js';
import { admitUpgrade, refuseUpgrade, routeUpgrade } from '../server/upgrade.js';
import { registerServerDisposer } from '../subsystems/registry.js';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import { primeVoiceModel } from '../channels/voice_primer.js';
import { voiceUsesPrimary } from '../channels/slm_dispatcher.js';
import { getSlmScheduler } from '../models/slm_lanes.js';
import { pinVoiceSession, refreshVramSample, unpinVoiceSession } from '../models/vram_policy.js';
import { ChatTurnRunner } from './bridge.js';
import { createVoiceEngines, type VoiceEngines } from './engines.js';
import { greetingEnabled } from './greeting.js';
import { VoiceSession, type ServerMessage } from './session.js';

export const VOICE_WS_PATH = '/api/voice/ws';

const MAX_SESSIONS = 2;
const MAX_MESSAGE_BYTES = 256 * 1024;
const HEARTBEAT_MS = 30_000;
/** The page is not reading its audio: past this many unsent bytes it is let go. */
const MAX_BACKLOG = 8 * 1024 * 1024;

/**
 * `[Voice]` is a stable component: the daily log file (`console_tee.ts`) groups and dedupes lines by their leading
 * `[Tag]`, so a per-connection tag here would mint a new, never-reused component on every call.
 *
 * Connection lifecycle, state transitions and VAD events are logged unconditionally and without message content
 * (they say *what happened*, not what was said) — this is the trail that answers "did it ever hear me?" without
 * digging through a browser console. `PIPELINE_VOICE_DEBUG=1` additionally traces every control message and
 * server message in full, including transcripts and replies, for when that is not enough.
 */
const VOICE_TAG = '[Voice]';
const voiceDebugEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test(env.PIPELINE_VOICE_DEBUG?.trim() ?? '');
const VOICE_DEBUG = voiceDebugEnabled();
let nextConnectionId = 0;

export interface VoiceSocketOptions {
  gateway?: Pick<ChannelGateway, 'webAdapter' | 'getAdapter' | 'clearSessionHistory'> & {
    activity?: Pick<ActivityWatcher, 'touch'>;
  };
  authenticate?: Pick<ApiAuthenticator, 'authenticate'>;
  /** The engines (default: from the environment, created on the first connection). */
  engines?: () => VoiceEngines;
  /** Notices are spoken while a session is idle. */
  presence?: () => PresenceRuntime | undefined;
  /** What Seraph says first when the page asks for it (`greet`): the words, read when the session is ready. */
  greeting?: () => string | undefined;
  maxSessions?: number;
  heartbeatMs?: number;
}

export interface VoiceSocket extends NodeJS.EventEmitter {
  readonly sessions: number;
  close(): Promise<void>;
}

export function attachVoiceSocket(server: http.Server, options: VoiceSocketOptions = {}): VoiceSocket {
  const emitter = new EventEmitter();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const live = new Set<{ socket: WebSocket; alive: boolean; isAgentSpeaking: boolean; session?: VoiceSession; stopNotices?: () => void }>();
  const maxSessions = options.maxSessions ?? MAX_SESSIONS;
  let engines: VoiceEngines | undefined;
  const enginesOf = () => (engines ??= options.engines ? options.engines() : createVoiceEngines());

  // Brought up now, in the background, not on the first person to connect: whoever opens the page first must not pay for
  // loading a model (or discover a misconfigured engine) while they wait on their own 'ready'. warm() is cheap to call again
  // (every engine caches its own loading promise), so a session's own warm-up below just reuses whatever this finished first.
  void (async () => {
    const voices = enginesOf();
    const [sttResult, ttsResult] = await Promise.allSettled([voices.stt?.warm(), voices.tts?.warm()]);
    const problems = [
      ...voices.problems,
      ...(sttResult.status === 'rejected' ? [`speech recognizer: ${(sttResult.reason as Error)?.message ?? sttResult.reason}`] : []),
      ...(ttsResult.status === 'rejected' ? [`voice: ${(ttsResult.reason as Error)?.message ?? ttsResult.reason}`] : []),
    ];
    console.log(`${VOICE_TAG} engines ready in the background: stt=${voices.stt?.name ?? 'none'} tts=${voices.tts?.name ?? 'none'}${problems.length ? ` problems=[${problems.join('; ')}]` : ''}`);
  })();

  const unroute = routeUpgrade(server, VOICE_WS_PATH, async (req, socket, head) => {
    if (!(await admitUpgrade(req, socket, options.authenticate))) return;
    if (!options.gateway) return refuseUpgrade(socket, 503, 'Service Unavailable');
    if (live.size >= maxSessions) return refuseUpgrade(socket, 503, 'Too Many Voice Sessions');
    wss.handleUpgrade(req, socket, head, (ws) => connect(ws));
  });

  function connect(ws: WebSocket): void {
    const id = ++nextConnectionId;
    const client: { socket: WebSocket; alive: boolean; isAgentSpeaking: boolean; session?: VoiceSession; stopNotices?: () => void } = {
      socket: ws,
      alive: true,
      isAgentSpeaking: false,
    };
    live.add(client);
    const touchVoiceActivity = () => {
      options.gateway?.activity?.touch('voice');
    };
    const pinnedEngine = voiceUsesPrimary() ? 'primary' : 'secondary';
    pinVoiceSession(id, pinnedEngine);
    touchVoiceActivity();
    getSlmScheduler().preemptBackgroundOn(pinnedEngine);
    void refreshVramSample();
    console.log(`${VOICE_TAG} #${id} connected (${live.size} session(s) live)`);

    const sendJson = (message: ServerMessage) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > MAX_BACKLOG) return void ws.terminate();
      if (message.type === 'state') client.isAgentSpeaking = message.state === 'speaking';
      if (message.type === 'audio_end' || message.type === 'interrupted') client.isAgentSpeaking = false;
      if (
        message.type === 'transcript' ||
        message.type === 'turn' ||
        message.type === 'reply_done' ||
        message.type === 'audio_end' ||
        message.type === 'interrupted' ||
        (message.type === 'vad' && message.speaking)
      ) {
        touchVoiceActivity();
      }
      // What happened (state, vad, a failure) is always worth keeping; the content of a message only with PIPELINE_VOICE_DEBUG=1.
      if (message.type === 'error') console.error(`${VOICE_TAG} #${id} error: ${message.message}${message.recoverable ? '' : ' (fatal)'}`);
      else if (message.type === 'ready')
        console.log(`${VOICE_TAG} #${id} ready stt=${message.engines.stt ?? 'none'} tts=${message.engines.tts ?? 'none'}${message.problems.length ? ` problems=[${message.problems.join('; ')}]` : ''}`);
      else if (message.type === 'state') console.log(`${VOICE_TAG} #${id} state -> ${message.state}`);
      else if (message.type === 'vad') console.log(`${VOICE_TAG} #${id} vad ${message.speaking ? 'speech_start' : 'speech_end'} (level ${message.level.toFixed(3)})`);
      else if (message.type === 'no_speech') console.log(`${VOICE_TAG} #${id} no_speech${message.heard ? ` (heard but not understood: "${message.heard}")` : ' (too quiet or too short)'}`);
      if (VOICE_DEBUG && message.type !== 'error') console.log(`${VOICE_TAG} #${id} -> ${message.type}`, redactCwe532Secrets(message));
      ws.send(JSON.stringify(message));
    };
    const sendAudio = (pcm: Buffer) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > MAX_BACKLOG) return void ws.terminate();
      ws.send(pcm, { binary: true });
    };

    ws.on('pong', () => (client.alive = true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      try {
        if (isBinary) return client.session?.pushAudio(Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data as ArrayBuffer)]));
        const message = JSON.parse(String(data)) as Record<string, unknown>;
        if (!message || typeof message.type !== 'string') throw new Error('Messages are JSON objects with a "type".');
        control(message);
      } catch (err) {
        console.error(`${VOICE_TAG} #${id} malformed message: ${(err as Error).message}`);
        sendJson({ type: 'error', message: (err as Error).message, recoverable: true });
      }
    });
    const end = () => {
      console.log(`${VOICE_TAG} #${id} disconnected`);
      client.stopNotices?.();
      client.session?.close();
      live.delete(client);
      unpinVoiceSession(id);
      touchVoiceActivity();
    };
    ws.on('close', end);
    ws.on('error', (err) => {
      console.error(`${VOICE_TAG} #${id} socket error: ${(err as Error).message}`);
      end();
    });

    function control(message: Record<string, unknown>): void {
      if (VOICE_DEBUG) console.log(`${VOICE_TAG} #${id} <- ${message.type}`, redactCwe532Secrets(message));
      switch (message.type) {
        case 'start': {
          if (client.session) return sendJson({ type: 'error', message: 'Already started.', recoverable: true });
          touchVoiceActivity();
          const gateway = options.gateway!;
          const voices = enginesOf();
          const conversationId = typeof message.conversationId === 'string' ? message.conversationId : undefined;
          console.log(`${VOICE_TAG} #${id} start mode=${message.mode === 'ptt' ? 'ptt' : 'vad'} bargeIn=${message.bargeIn === true}`);
          const session = new VoiceSession({
            stt: voices.stt,
            tts: voices.tts,
            problems: voices.problems,
            runner: new ChatTurnRunner({ gateway, conversationId }),
            // The model reads the start of its prompt now, while the person is still getting ready to speak
            prime: () => primeVoiceModel(),
            reprime: () => primeVoiceModel(undefined, { ifChanged: true }),
            cacheFillers: true,
            send: sendJson,
            sendAudio,
            onBargeIn: () => {
              client.isAgentSpeaking = false;
              emitter.emit('barge_in', { id, conversationId });
              ws.emit('barge_in');
            },
          });
          client.session = session;
          const started = session.start({
            mode: message.mode === 'ptt' ? 'ptt' : 'vad',
            bargeIn: message.bargeIn === true,
            endpointMs: typeof message.endpointMs === 'number' ? message.endpointMs : undefined,
          });
          // Hands-free: Seraph speaks first, so the person is not left wondering whether it is listening
          if (message.greet === true && greetingEnabled()) {
            void started.then(() => {
              const words = options.greeting?.();
              if (words) return session.announce(words);
            });
          }
          // Seraph speaks first: a notice is said when the line is quiet
          const notices = message.announce === false ? undefined : options.presence?.()?.notifier;
          if (notices) client.stopNotices = notices.onNotice((notice) => void session.announce(notice.text));
          return;
        }
        case 'ptt':
          touchVoiceActivity();
          return message.down === true ? client.session?.pushToTalkDown() : client.session?.pushToTalkUp();
        case 'interrupt':
          touchVoiceActivity();
          return void client.session?.interrupt('requested');
        case 'say':
          touchVoiceActivity();
          return void (typeof message.text === 'string' && client.session?.announce(message.text.slice(0, 1000)));
        case 'ping':
          return sendJson({ type: 'pong' });
        case 'stop':
          client.session?.close();
          return ws.close(1000, 'stopped');
        default:
          return sendJson({ type: 'error', message: `Unknown message type "${message.type}".`, recoverable: true });
      }
    }
  }

  const heartbeat = setInterval(() => {
    for (const client of live) {
      if (!client.alive) {
        client.socket.terminate();
        continue;
      }
      client.alive = false;
      try {
        client.socket.ping();
      } catch {
        client.socket.terminate();
      }
    }
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref?.();

  const close = async (): Promise<void> => {
    clearInterval(heartbeat);
    unroute();
    for (const client of [...live]) client.socket.close(1001, 'server stopping');
    wss.close();
    await engines?.close();
  };
  registerServerDisposer(server, 'voice-ws', close, 'feature');

  Object.defineProperty(emitter, 'sessions', {
    get() {
      return live.size;
    },
    enumerable: true,
  });
  return Object.assign(emitter, { close }) as VoiceSocket;
}
