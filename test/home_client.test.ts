import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { HomeAssistant, haSettings, type HaChange } from '../src/core/home/ha_client.js';

const TOKEN = 'long-lived-secret-token';
const sleep = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
};

describe('settings', () => {
  it('need both a URL and a token, and an http(s) address', () => {
    expect(haSettings({})).toBeUndefined();
    expect(haSettings({ PIPELINE_HA_URL: 'http://ha.local:8123' })).toBeUndefined();
    expect(haSettings({ PIPELINE_HA_TOKEN: 'x' })).toBeUndefined();
    expect(haSettings({ PIPELINE_HA_URL: 'ftp://ha', PIPELINE_HA_TOKEN: 'x' })).toBeUndefined();
    expect(haSettings({ PIPELINE_HA_URL: 'not a url', PIPELINE_HA_TOKEN: 'x' })).toBeUndefined();
    expect(haSettings({ PIPELINE_HA_URL: ' http://ha.local:8123/ ', PIPELINE_HA_TOKEN: ' tok ' })).toEqual({ url: 'http://ha.local:8123', token: 'tok' });
  });
});

describe('Home Assistant over the wire', () => {
  let server: http.Server;
  let wss: WebSocketServer;
  let base: string;
  let requests: Array<{ method: string; url: string; auth?: string; body: string }>;
  let sockets: WebSocket[];
  let socketMessages: Array<Record<string, unknown>>;
  let accept: boolean;
  let mute: boolean;
  let ha: HomeAssistant;

  beforeEach(async () => {
    requests = [];
    sockets = [];
    socketMessages = [];
    accept = true;
    mute = false;
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
        if (req.headers.authorization !== `Bearer ${TOKEN}`) {
          res.writeHead(401).end('{"message":"nope"}');
        } else if (req.url === '/api/states') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen' } }, { nonsense: true }]));
        } else if (req.url === '/api/template') {
          res.writeHead(200).end('light.kitchen=Kitchen\nlock.front_door=Hall\nsensor.x=\nswitch.y=Back Room\n');
        } else if (req.url?.startsWith('/api/services/light/turn_off')) {
          res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
        } else if (req.url?.startsWith('/api/services/light/boom')) {
          res.writeHead(500).end(`Traceback quoting ${JSON.parse(body).secret ?? 'nothing'}`);
        } else res.writeHead(404).end();
      });
    });
    wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/api/websocket') return socket.destroy();
      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.push(ws);
        if (!mute) ws.send(JSON.stringify({ type: 'auth_required' }));
        ws.on('message', (raw) => {
          const message = JSON.parse(String(raw));
          socketMessages.push(message);
          if (message.type === 'auth') ws.send(JSON.stringify({ type: accept && message.access_token === TOKEN ? 'auth_ok' : 'auth_invalid' }));
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ha = new HomeAssistant({ url: base, token: TOKEN, log: () => undefined });
  });
  afterEach(async () => {
    ha.close();
    for (const s of sockets) s.terminate();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('reads every entity, with the token in the header and nothing else about it', async () => {
    const states = await ha.states();
    expect(states).toEqual([expect.objectContaining({ entity_id: 'light.kitchen', state: 'on' })]);
    expect(requests[0]).toMatchObject({ method: 'GET', url: '/api/states', auth: `Bearer ${TOKEN}` });
    expect(requests[0].url).not.toContain(TOKEN);
  });

  it('reads the areas from one template request, leaving out the entities that have none', async () => {
    expect(await ha.areas()).toEqual({ 'light.kitchen': 'Kitchen', 'lock.front_door': 'Hall', 'switch.y': 'Back Room' });
    expect(requests.filter((r) => r.url === '/api/template')).toHaveLength(1);
  });

  it('has no areas, rather than an error, when the template cannot be rendered', async () => {
    const down = new HomeAssistant({ url: base, token: 'wrong', log: () => undefined });
    expect(await down.areas()).toEqual({});
  });

  it('calls a service with the data as the body', async () => {
    await ha.callService('light', 'turn_off', { entity_id: 'light.kitchen', transition: 2 });
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/api/services/light/turn_off', auth: `Bearer ${TOKEN}` });
    expect(JSON.parse(requests[0].body)).toEqual({ entity_id: 'light.kitchen', transition: 2 });
  });

  it('says what failed without quoting the server, the body or the token', async () => {
    const error = await ha.callService('light', 'boom', { secret: 'hunter2' }).then(() => undefined, (err: Error) => err);
    expect(error?.message).toBe('Home Assistant answered 500 to POST /api/services/light/boom');
    expect(error?.message).not.toContain('hunter2');
    const wrong = new HomeAssistant({ url: base, token: 'not-the-token', log: () => undefined });
    const refused = await wrong.states().then(() => undefined, (err: Error) => err);
    expect(refused?.message).toBe('Home Assistant answered 401 to GET /api/states');
    expect(refused?.message).not.toContain('not-the-token');
  });

  it('escapes what it puts in a path', async () => {
    const error = await ha.callService('light/../x', 'a b', {}).then(() => undefined, (err: Error) => err);
    expect(error?.message).toMatch(/404 to POST \/api\/services\/light%2F\.\.%2Fx\/a%20b/);
  });

  describe('the stream', () => {
    const event = (entityId: string, from: string | null, to: string, attributes: Record<string, unknown> = {}) =>
      JSON.stringify({ id: 1, type: 'event', event: { event_type: 'state_changed', data: { entity_id: entityId, old_state: from === null ? null : { entity_id: entityId, state: from, attributes }, new_state: { entity_id: entityId, state: to, attributes } } } });

    it('signs in with the token, subscribes to state changes, and hands on each change', async () => {
      const heard: HaChange[] = [];
      ha.watch((c) => heard.push(c));
      await until(() => socketMessages.some((m) => m.type === 'subscribe_events'));
      expect(socketMessages[0]).toEqual({ type: 'auth', access_token: TOKEN });
      expect(socketMessages[1]).toMatchObject({ type: 'subscribe_events', event_type: 'state_changed' });

      sockets[0].send(event('lock.front_door', 'locked', 'unlocked', { friendly_name: 'Front Door' }));
      await until(() => heard.length === 1);
      expect(heard[0]).toMatchObject({ entityId: 'lock.front_door', from: 'locked', to: 'unlocked', name: 'Front Door' });
      expect(heard[0].state.attributes.friendly_name).toBe('Front Door');
    });

    it('ignores an update that only changed attributes, a device with no new state, and noise', async () => {
      const heard: HaChange[] = [];
      ha.watch((c) => heard.push(c));
      await until(() => socketMessages.some((m) => m.type === 'subscribe_events'));
      sockets[0].send(event('sensor.temp', '21', '21', { unit: 'C' }));
      sockets[0].send(JSON.stringify({ type: 'event', event: { data: { entity_id: 'light.gone', old_state: { state: 'on' }, new_state: null } } }));
      sockets[0].send('not json');
      sockets[0].send(event('light.kitchen', null, 'on'));
      await until(() => heard.length === 1);
      await sleep();
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatchObject({ entityId: 'light.kitchen', to: 'on' });
      expect(heard[0].from).toBeUndefined();
    });

    it('survives a listener that throws, and the others still hear', async () => {
      const heard: string[] = [];
      ha.watch(() => {
        throw new Error('boom');
      });
      ha.watch((c) => heard.push(c.entityId));
      await until(() => socketMessages.some((m) => m.type === 'subscribe_events'));
      sockets[0].send(event('light.kitchen', 'off', 'on'));
      await until(() => heard.length === 1);
    });

    it('stops for good when Home Assistant refuses the token: a wrong one will not become right', async () => {
      accept = false;
      const logs: string[] = [];
      const wrong = new HomeAssistant({ url: base, token: TOKEN, log: (_l, m) => logs.push(m) });
      wrong.watch(() => undefined);
      await until(() => logs.some((m) => /refused the access token/.test(m)));
      const before = sockets.length;
      await sleep(150);
      expect(sockets.length).toBe(before);
      expect(logs.join(' ')).not.toContain(TOKEN);
      wrong.close();
    });

    it('goes on after Home Assistant is switched off and on again: nothing answers for a while, then the same address does', async () => {
      const heard: HaChange[] = [];
      const told: boolean[] = [];
      const quick = new HomeAssistant({ url: base, token: TOKEN, retryBaseMs: 20, retryMaxMs: 80, heartbeatMs: 5000, log: () => undefined });
      quick.onLink((up) => told.push(up));
      quick.watch((c) => heard.push(c));
      await until(() => quick.linked());
      const port = (server.address() as AddressInfo).port;

      for (const s of sockets) s.terminate();
      await new Promise((resolve) => server.close(resolve));
      await until(() => !quick.linked());
      await sleep(300); // several tries, all refused
      expect(quick.linked()).toBe(false);

      await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
      await until(() => quick.linked(), 5000);
      expect(told).toEqual([true, false, true]);
      sockets[sockets.length - 1].send(event('lock.front_door', 'locked', 'unlocked', { friendly_name: 'Front Door' }));
      await until(() => heard.length === 1);
      expect(heard[0]).toMatchObject({ entityId: 'lock.front_door', to: 'unlocked' });
      quick.close();
    });

    it('replaces a connection that is accepted and then never spoken on, and signs in once Home Assistant speaks', async () => {
      mute = true;
      const quick = new HomeAssistant({ url: base, token: TOKEN, retryBaseMs: 20, retryMaxMs: 80, heartbeatMs: 40, log: () => undefined });
      quick.watch(() => undefined);
      await until(() => sockets.length >= 2);
      expect(quick.linked()).toBe(false);
      mute = false;
      await until(() => quick.linked(), 5000);
      quick.close();
    });

    it('is pinged by the client while the connection is quiet, and Home Assistant answers', async () => {
      const quick = new HomeAssistant({ url: base, token: TOKEN, heartbeatMs: 40, log: () => undefined });
      const pings: number[] = [];
      quick.watch(() => undefined);
      await until(() => sockets.length === 1 && quick.linked());
      sockets[0].on('message', (raw) => {
        const m = JSON.parse(String(raw));
        if (m.type === 'ping') {
          pings.push(m.id);
          sockets[0].send(JSON.stringify({ id: m.id, type: 'pong' }));
        }
      });
      await until(() => pings.length >= 3);
      expect(new Set(pings).size).toBe(pings.length);
      expect(sockets).toHaveLength(1); // answered pings: it was never replaced
      quick.close();
    });

    it('closes its connection when nobody is listening any more', async () => {
      const stop = ha.watch(() => undefined);
      await until(() => sockets.length === 1);
      const socket = sockets[0];
      stop();
      await until(() => socket.readyState === socket.CLOSED || socket.readyState === socket.CLOSING);
    });
  });
});
