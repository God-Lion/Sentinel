import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { createDrainController, createHttpRequestHandler } from '../src/core/server/http_dispatch.js';
import { markServerDraining, routeUpgrade } from '../src/core/server/upgrade.js';

describe('WS & SSE Drain Edges (Gap 4)', () => {
  it('excludes long-lived SSE streams from activeRequests and closes them immediately on beginDrain', async () => {
    let drainReady = false;
    const drain = createDrainController(() => {
      drainReady = true;
    });

    // Simulate an SSE response handled via createHttpRequestHandler
    const handler = createHttpRequestHandler({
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

    // Mock an SSE connection that calls writeHead(200, { 'content-type': 'text/event-stream' })
    const res = new EventEmitter() as any;
    const headers = new Map<string, string>();
    res.headersSent = false;
    res.writableEnded = false;
    res.setHeader = (k: string, v: string) => {
      headers.set(k.toLowerCase(), String(v));
    };
    res.getHeader = (k: string) => headers.get(k.toLowerCase());
    res.writeHead = (_code: number, hdrs?: Record<string, string>) => {
      res.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), String(v));
      }
      return res;
    };
    res.end = () => {
      res.writableEnded = true;
      res.emit('finish');
      res.emit('close');
    };

    // Directly test DrainController stream lifecycle + SSE promotion
    let sseEnded = false;
    const unregister = drain.registerStream(() => {
      sseEnded = true;
    });
    expect(drain.activeRequests).toBe(0);
    expect(drain.activeStreams).toBe(1);

    const state = drain.beginDrain(5_000);
    expect(state.draining).toBe(true);
    expect(state.activeRequests).toBe(0);
    expect(state.activeStreams).toBe(1);
    expect(sseEnded).toBe(true);

    // Because activeRequests === 0, drainReady fires via setImmediate without waiting 5s!
    await new Promise((r) => setImmediate(r));
    expect(drainReady).toBe(true);
    unregister();

    // New request during drain receives 503 + Retry-After: 2
    const req2 = {
      method: 'GET',
      url: '/api/health',
      headers: { host: '127.0.0.1:8787', 'x-pipeline-client': 'ui' },
      socket: { remoteAddress: '127.0.0.1' },
    } as any;
    let status2 = 0;
    const res2 = new EventEmitter() as any;
    const hdrs2 = new Map<string, string>();
    res2.headersSent = false;
    res2.setHeader = (k: string, v: string) => hdrs2.set(k.toLowerCase(), String(v));
    res2.getHeader = (k: string) => hdrs2.get(k.toLowerCase());
    res2.writeHead = (code: number) => {
      status2 = code;
      res2.headersSent = true;
      return res2;
    };
    res2.end = () => {};

    await handler(req2, res2);
    expect(status2).toBe(503);
    expect(hdrs2.get('retry-after')).toBe('2');
    expect(hdrs2.get('x-server-draining')).toBe('1');
  });

  it('closes active upgraded WS sockets and refuses new upgrades with 503 Retry-After on drain', async () => {
    const server = new EventEmitter() as unknown as http.Server;
    let activeEnded = false;
    const activeSocket = Object.assign(new EventEmitter(), {
      end() {
        activeEnded = true;
        this.emit('close');
      },
      destroy() {},
      write() {},
    }) as unknown as Duplex;

    routeUpgrade(server, '/api/presence/ws', () => {
      // keep open
    });

    server.emit('upgrade', { url: '/api/presence/ws' }, activeSocket, Buffer.alloc(0));
    markServerDraining(server);
    expect(activeEnded).toBe(true);

    // Subsequent upgrade during drain gets 503 + Retry-After: 2
    let written = '';
    let destroyed = false;
    const newSocket = Object.assign(new EventEmitter(), {
      write(chunk: string) {
        written += chunk;
      },
      destroy() {
        destroyed = true;
      },
    }) as unknown as Duplex;

    server.emit('upgrade', { url: '/api/presence/ws' }, newSocket, Buffer.alloc(0));
    expect(written).toContain('HTTP/1.1 503 Service Unavailable');
    expect(written).toContain('Retry-After: 2');
    expect(destroyed).toBe(true);
  });
});
