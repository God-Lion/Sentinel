/**
 * The local speech-to-text endpoint: NeMo Parakeet TDT (sherpa-onnx, in-process) behind a WebSocket on `LOCAL_STT_WS_PATH`,
 * attached to the same `http.Server` and port as everything else (the API, `/api/voice/ws`, ...). There is no second process
 * or port to run and keep alive next to the main server: `serveSockets` attaches this alongside the voice channel, and
 * `WsStt` (engines.ts) is the client that talks to it, by default at `DEFAULT_LOCAL_STT_URL`.
 *
 * Protocol, one utterance per request, any number of requests per connection (one at a time):
 *   -> text    {"id": <n>}                     a `language` field is accepted for protocol compatibility but ignored - the model is fixed
 *   -> binary  16-bit PCM16 mono audio at 16 kHz (no WAV wrapper - this is a private, same-process channel, not the public API)
 *   <- text    {"id": <n>, "text": "..."}   or   {"id": <n>, "error": "..."}
 *
 * This is not a page-facing endpoint: it carries no session and skips the Origin/token checks `admitUpgrade` applies to
 * `/api/voice/ws`, keeping instead to `isLocalRequest` (loopback only, like every other internal socket this server keeps).
 * Unlike whisper-node (which this replaced), the NeMo model is loaded once and kept warm in memory for the life of this
 * endpoint - one `SherpaNemoStt` shared by every connection and request, not a fresh engine per utterance. It is also lazy:
 * attaching this endpoint does not load the ~600 MB model - only the first request that actually arrives does, so a server
 * whose voice channel is set to a different STT mode never pays for it.
 */
import type http from 'node:http';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { isLocalRequest } from '../server/local_origin.js';
import { refuseUpgrade, routeUpgrade } from '../server/upgrade.js';
import type { SttEngine } from './engines.js';
import { SherpaNemoStt } from './sherpa.js';

/** Path of this endpoint, on the same HTTP server and port as everything else. */
export const LOCAL_STT_WS_PATH = '/api/voice/local-stt-ws';

/** Where this endpoint listens unless told otherwise: the main API server itself (`SERVER_PORT`, default 8787) - no second port to run. */
export const DEFAULT_LOCAL_STT_URL = (env: NodeJS.ProcessEnv = process.env): string => `ws://127.0.0.1:${Number(env.SERVER_PORT) || 8787}${LOCAL_STT_WS_PATH}`;

export interface LocalSttSocket {
  close(): Promise<void>;
}

interface Request {
  id: number;
}

export function attachLocalSttSocket(
  server: http.Server,
  options: { modelDir?: string; /** In place of the real sherpa-onnx engine, for tests. */ engine?: SttEngine } = {}
): LocalSttSocket {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const engine = options.engine ?? new SherpaNemoStt({ modelDir: options.modelDir ?? '' });

  const unroute = routeUpgrade(server, LOCAL_STT_WS_PATH, (req, socket, head) => {
    if (!isLocalRequest({ host: req.headers.host })) return refuseUpgrade(socket, 403, 'Forbidden');
    wss.handleUpgrade(req, socket, head, (ws) => connect(ws));
  });

  function connect(ws: WebSocket): void {
    let pending: Request | undefined;
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        try {
          pending = JSON.parse(data.toString('utf8')) as Request;
        } catch (err) {
          ws.send(JSON.stringify({ error: `bad request: ${(err as Error).message}` }));
        }
        return;
      }
      const request = pending;
      pending = undefined;
      if (!request || typeof request.id !== 'number') {
        ws.send(JSON.stringify({ error: 'a binary utterance must follow a {"id": ...} request' }));
        return;
      }
      const pcm = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      engine
        .transcribe(pcm)
        .then((result) => ws.send(JSON.stringify({ id: request.id, text: result.text })))
        .catch((err) => ws.send(JSON.stringify({ id: request.id, error: (err as Error).message })));
    });
  }

  return {
    async close() {
      unroute();
      wss.close();
      await engine.close();
    },
  };
}
