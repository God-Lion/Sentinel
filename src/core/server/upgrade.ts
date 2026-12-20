/**
 * WebSocket upgrades by path. Node hands every upgrade request to every listener, so two endpoints that each looked at the path and
 * refused what was not theirs would refuse each other's connections. One listener per server looks the path up here instead.
 */
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { API_TOKEN_HEADER } from './api_auth.js';
import { isLocalRequest } from './local_origin.js';

export type UpgradeHandler = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>;

const routes = new WeakMap<http.Server, Map<string, UpgradeHandler>>();
const drainingServers = new WeakSet<http.Server>();
const activeUpgradeSockets = new WeakMap<http.Server, Set<Duplex>>();

/** Marks `server` as draining so new WebSocket upgrades are refused with HTTP 503 and open upgraded sockets are closed. */
export function markServerDraining(server: http.Server): void {
  drainingServers.add(server);
  const sockets = activeUpgradeSockets.get(server);
  if (sockets) {
    for (const sock of [...sockets]) {
      sockets.delete(sock);
      try {
        sock.end();
      } catch {}
    }
  }
}

/** Whether `server` is currently draining for shutdown/restart. */
export function isServerDraining(server: http.Server): boolean {
  return drainingServers.has(server);
}

/** Ends an upgrade request with an HTTP error. */
export function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  const retryHeader = status === 503 ? 'Retry-After: 2\r\nX-Server-Draining: 1\r\n' : '';
  socket.write(`HTTP/1.1 ${status} ${reason}\r\n${retryHeader}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** Serves upgrade requests for `path` with `handler`. Returns the function that stops. A path nobody serves is answered 404. */
export function routeUpgrade(server: http.Server, path: string, handler: UpgradeHandler): () => void {
  let paths = routes.get(server);
  if (!paths) {
    const table = (paths = new Map<string, UpgradeHandler>());
    routes.set(server, table);
    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      if (isServerDraining(server)) {
        return refuseUpgrade(socket, 503, 'Service Unavailable');
      }
      let pathname: string;
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        return refuseUpgrade(socket, 400, 'Bad Request');
      }
      const serve = table.get(pathname);
      if (!serve) return refuseUpgrade(socket, 404, 'Not Found');
      let sockets = activeUpgradeSockets.get(server);
      if (!sockets) {
        sockets = new Set();
        activeUpgradeSockets.set(server, sockets);
      }
      sockets.add(socket);
      socket.once('close', () => sockets!.delete(socket));
      Promise.resolve()
        .then(() => serve(req, socket, head))
        .catch(() => socket.destroy());
    });
  }
  paths.set(path, handler);
  return () => void (paths!.get(path) === handler && paths!.delete(path));
}

/**
 * The rules every WebSocket endpoint of the API follows, the same as an HTTP request: addressed to this machine, from a page on this
 * machine (an `Origin`) or from something that says it is the UI, and carrying the API token when one is required. A browser cannot set
 * headers on a WebSocket, so the token may also be given as `?token=` (the dev proxy adds the header itself).
 * Refuses the upgrade and returns false when a rule is broken.
 */
export async function admitUpgrade(req: http.IncomingMessage, socket: Duplex, authenticate?: { authenticate(headers: http.IncomingHttpHeaders): Promise<unknown> }): Promise<boolean> {
  if (!isLocalRequest({ host: req.headers.host, origin: req.headers.origin, 'x-forwarded-for': req.headers['x-forwarded-for'] }, (socket as any).remoteAddress)) return refuseUpgrade(socket, 403, 'Forbidden'), false;
  if (!req.headers.origin && req.headers['x-pipeline-client'] !== 'ui') return refuseUpgrade(socket, 403, 'Forbidden'), false;
  if (authenticate) {
    const queryToken = new URL(req.url ?? '/', 'http://localhost').searchParams.get('token');
    const headers = queryToken && !req.headers[API_TOKEN_HEADER] ? { ...req.headers, [API_TOKEN_HEADER]: queryToken } : req.headers;
    if (!(await authenticate.authenticate(headers))) return refuseUpgrade(socket, 401, 'Unauthorized'), false;
  }
  return true;
}
