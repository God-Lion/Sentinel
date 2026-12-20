import { describe, it, expect } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import {
  attachServerDrainController,
  createDrainController,
  createHttpRequestHandler,
} from '../src/core/server/http_dispatch.js';
import { markServerDraining, routeUpgrade } from '../src/core/server/upgrade.js';
import { ensureServerSubsystemRegistry } from '../src/core/subsystems/registry.js';

function startTestServer() {
  let drainReadyResolve!: () => void;
  const drainReady = new Promise<void>((r) => {
    drainReadyResolve = r;
  });

  let server!: http.Server;
  const drain = createDrainController(
    () => {
      drainReadyResolve();
      server.close();
    },
    () => markServerDraining(server)
  );

  // Minimal HTTP handler that exercises createHttpRequestHandler's drain tracking + SSE promotion
  const baseHandler = createHttpRequestHandler({
    services: {},
    directory: {} as any,
    deps: {} as any,
    drainController: drain,
    clientHeader: 'x-pipeline-client',
    sendJson: (res, status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    },
    sendJsonUnredacted: (res, status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    },
    readJson: async () => ({}),
    readJsonWithRaw: async () => ({ body: {}, raw: Buffer.alloc(0) }),
  });

  server = http.createServer((req, res) => {
    if (req.url === '/sse' && !drain.draining) {
      // Simulate SSE route running inside the wrapped handler's drain tracking
      drain.trackRequestStart();
      let ended = false;
      const done = () => {
        if (!ended) {
          ended = true;
          drain.trackRequestEnd();
        }
      };
      const unregister = drain.registerStream(() => {
        if (!res.writableEnded) res.end();
      });
      res.once('close', () => {
        done();
        unregister();
      });
      // Immediately release activeRequests slot as SSE stream
      done();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('data: connected\n\n');
      return;
    }
    if (req.url === '/slow' && !drain.draining) {
      drain.trackRequestStart();
      let ended = false;
      const done = () => {
        if (!ended) {
          ended = true;
          drain.trackRequestEnd();
        }
      };
      res.once('finish', done);
      res.once('close', done);
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 60);
      return;
    }
    void baseHandler(req, res);
  });

  attachServerDrainController(server, drain);
  const registry = ensureServerSubsystemRegistry(server);
  // Register 15 disposers to prove centralized registry never triggers MaxListenersExceededWarning
  for (let i = 0; i < 15; i++) {
    registry.registerDisposer(`sub-${i}`, () => {}, 'server');
  }
  routeUpgrade(server, '/api/presence/ws', (_req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });

  return { server, drain, drainReady };
}

describe('Live HTTP/SSE/WS Drain Soak (Gap 4 adversarial)', () => {
  it('drains cleanly across active SSE + WS + slow HTTP clients with zero MaxListenersExceededWarning and bounded 503 Retry-After', async () => {
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on('warning', onWarning);

    try {
      const { server, drain, drainReady } = startTestServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      // 1. Open 2 live SSE clients
      const openSse = () =>
        new Promise<{ closed: Promise<void> }>((resolve, reject) => {
          const req = http.get({ host: '127.0.0.1', port, path: '/sse' }, (res) => {
            expect(res.statusCode).toBe(200);
            const closed = new Promise<void>((r) => {
              res.once('end', r);
              res.once('close', r);
            });
            res.resume();
            resolve({ closed });
          });
          req.on('error', reject);
        });

      const sse1 = await openSse();
      const sse2 = await openSse();
      expect(drain.activeStreams).toBe(2);
      expect(drain.activeRequests).toBe(0);

      // 2. Open 1 live upgraded WS socket
      const wsSocket = net.connect(port, '127.0.0.1');
      const wsUpgraded = new Promise<void>((resolve) => {
        wsSocket.once('data', (chunk) => {
          if (chunk.toString().includes('101 Switching Protocols')) resolve();
        });
      });
      const wsClosed = new Promise<void>((resolve) => {
        wsSocket.once('end', resolve);
        wsSocket.once('close', resolve);
      });
      wsSocket.write(
        `GET /api/presence/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`
      );
      await wsUpgraded;

      // 3. Start 1 slow regular HTTP request (60ms)
      const slowDone = new Promise<number>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/slow' }, (res) => {
          res.resume();
          res.once('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(drain.activeRequests).toBe(1);

      // 4. Trigger drain (2000ms grace — should finish in ~60ms, NOT wait 2000ms!)
      const t0 = Date.now();
      drain.beginDrain(2_000);

      // 5. Request arriving during drain gets 503 + Retry-After: 2
      const duringDrain = await new Promise<{ status: number; retryAfter: string | undefined }>((resolve, reject) => {
        const req = http.get(
          {
            host: '127.0.0.1',
            port,
            path: '/api/health',
            headers: { 'x-pipeline-client': 'ui' },
          },
          (res) => {
            res.resume();
            resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] });
          }
        );
        req.on('error', reject);
      });
      expect(duringDrain.status).toBe(503);
      expect(duringDrain.retryAfter).toBe('2');

      // 6. Wait for SSE, WS, slow HTTP, and drainReady
      const [slowStatus] = await Promise.all([slowDone, sse1.closed, sse2.closed, wsClosed, drainReady]);
      const elapsedMs = Date.now() - t0;

      expect(slowStatus).toBe(200);
      expect(elapsedMs).toBeLessThan(1_200); // Finished well before the 2000ms grace timeout!
      wsSocket.destroy();

      // 7. Assert zero MaxListenersExceededWarning
      const maxListenerWarnings = warnings.filter((w) => w.name === 'MaxListenersExceededWarning');
      expect(maxListenerWarnings).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });
});
