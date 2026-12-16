import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { HomeAssistant, type HaChange } from '../src/core/home/ha_client.js';

/**
 * Home Assistant going away and coming back, with the network and the clock replaced: what the client does while the house is
 * unreachable, how long it waits, when it gives up on a connection that only looks open, and what it tells the rest of the system.
 */
const TOKEN = 'long-lived-secret-token';

class FakeSocket extends EventEmitter {
  static all: FakeSocket[] = [];
  static failToOpen = false;
  sent: Array<Record<string, unknown>> = [];
  terminated = false;
  closed = false;
  constructor(readonly url: string, readonly options?: unknown) {
    super();
    if (FakeSocket.failToOpen) throw new Error('Invalid URL');
    FakeSocket.all.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    this.emit('close');
  }
  terminate(): void {
    this.terminated = true;
    this.emit('close');
  }
  /** Home Assistant says something. */
  say(message: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(message));
  }
  /** The connection could not be made, or fell over: ws reports an error and then the close. */
  fail(): void {
    this.emit('error', new Error('connect ECONNREFUSED'));
    this.emit('close');
  }
  /** The whole sign-in. */
  signIn(): void {
    this.say({ type: 'auth_required' });
    this.say({ type: 'auth_ok' });
  }
}

const last = () => FakeSocket.all[FakeSocket.all.length - 1];

describe('Home Assistant unreachable and back', () => {
  let logs: Array<[string, string]>;
  let ha: HomeAssistant;

  const make = (extra: Partial<ConstructorParameters<typeof HomeAssistant>[0]> = {}) =>
    new HomeAssistant({ url: 'http://ha.local:8123', token: TOKEN, WebSocketImpl: FakeSocket as unknown as typeof WebSocket, log: (l, m) => logs.push([l, m]), ...extra });

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    FakeSocket.failToOpen = false;
    logs = [];
    ha = make();
  });
  afterEach(() => {
    ha.close();
    vi.useRealTimers();
  });

  /** Fails the newest connection and returns how many seconds passed before the next one was tried. */
  const failAndWait = (): number => {
    const before = FakeSocket.all.length;
    last().fail();
    for (let seconds = 0; seconds <= 70; seconds++) {
      if (FakeSocket.all.length > before) return seconds;
      vi.advanceTimersByTime(1000);
    }
    return Infinity;
  };

  it('opens the stream at the address of the house, and tells the connection to give up after ten seconds of silence', () => {
    ha.watch(() => undefined);
    expect(last().url).toBe('ws://ha.local:8123/api/websocket');
    expect(last().options).toMatchObject({ handshakeTimeout: 10_000 });
  });

  it('waits one second, then two, four, eight... never more than a minute, between tries while the house stays down', () => {
    ha.watch(() => undefined);
    const waits = Array.from({ length: 9 }, () => failAndWait());
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
  });

  it('counts one failure for the error and the close that arrive together, not two', () => {
    ha.watch(() => undefined);
    last().fail();
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(2);
    last().fail();
    vi.advanceTimersByTime(1999);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it('starts over at one second once it has signed in again', () => {
    ha.watch(() => undefined);
    expect([failAndWait(), failAndWait(), failAndWait()]).toEqual([1, 2, 4]);
    last().signIn();
    expect(failAndWait()).toBe(1);
    expect(failAndWait()).toBe(2);
  });

  it('keeps the timings given by its settings', () => {
    ha.close();
    ha = make({ retryBaseMs: 10, retryMaxMs: 50 });
    ha.watch(() => undefined);
    const wait = () => {
      const before = FakeSocket.all.length;
      last().fail();
      let ms = 0;
      while (FakeSocket.all.length === before && ms < 1000) {
        vi.advanceTimersByTime(1);
        ms++;
      }
      return ms;
    };
    expect([wait(), wait(), wait(), wait(), wait()]).toEqual([10, 20, 40, 50, 50]);
  });

  it('tells the trouble the first three times and then only now and then, and never with the token in it', () => {
    ha.watch(() => undefined);
    for (let i = 0; i < 25; i++) failAndWait();
    const warnings = logs.filter(([level]) => level === 'warn').map(([, m]) => m);
    expect(warnings).toHaveLength(3 + 2); // failures 1, 2, 3, then 10 and 20
    expect(warnings[0]).toMatch(/the stream dropped; trying again in 1 s/);
    expect(warnings[3]).toMatch(/trying again in 60 s/);
    expect(logs.flat().join(' ')).not.toContain(TOKEN);
  });

  it('keeps trying when the address cannot even be opened', () => {
    FakeSocket.failToOpen = true;
    ha.watch(() => undefined);
    expect(FakeSocket.all).toHaveLength(0);
    expect(logs[0][1]).toMatch(/could not open the stream: Invalid URL; trying again in 1 s/);
    FakeSocket.failToOpen = false;
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('does not try again once closed, even with a try waiting', () => {
    ha.watch(() => undefined);
    last().fail();
    ha.close();
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('does not try again when the last listener left while it waited', () => {
    const stop = ha.watch(() => undefined);
    last().fail();
    stop();
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(1);
    // and a new listener starts it again
    ha.watch(() => undefined);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('hears changes again after the house comes back, from the new connection only', () => {
    const heard: HaChange[] = [];
    ha.watch((c) => heard.push(c));
    const first = last();
    first.signIn();
    failAndWait();
    const second = last();
    expect(second).not.toBe(first);
    second.signIn();
    expect(second.sent.map((m) => m.type)).toEqual(['auth', 'subscribe_events']);
    const event = { type: 'event', event: { data: { entity_id: 'lock.front_door', old_state: { state: 'locked', attributes: {} }, new_state: { entity_id: 'lock.front_door', state: 'unlocked', attributes: {} } } } };
    second.say(event);
    expect(heard.map((c) => c.to)).toEqual(['unlocked']);
  });

  it('reports the stream going down and coming back, once each', () => {
    const told: boolean[] = [];
    ha.onLink((up) => told.push(up));
    expect(ha.linked()).toBe(false);
    ha.watch(() => undefined);
    last().signIn();
    expect(ha.linked()).toBe(true);
    last().fail();
    expect(ha.linked()).toBe(false);
    vi.advanceTimersByTime(1000);
    last().signIn();
    last().say({ type: 'pong', id: 2 });
    expect(told).toEqual([true, false, true]);
    ha.close();
    expect(told).toEqual([true, false, true, false]);
  });

  it('survives a link listener that throws', () => {
    const told: boolean[] = [];
    ha.onLink(() => {
      throw new Error('boom');
    });
    ha.onLink((up) => told.push(up));
    ha.watch(() => undefined);
    last().signIn();
    expect(told).toEqual([true]);
  });

  describe('a connection that only looks open', () => {
    beforeEach(() => {
      ha.close();
      ha = make({ heartbeatMs: 1000 });
    });

    it('is pinged while it is quiet, so a live one is never taken for dead', () => {
      ha.watch(() => undefined);
      const socket = last();
      socket.signIn();
      for (let i = 1; i <= 10; i++) {
        vi.advanceTimersByTime(1000);
        socket.say({ id: i + 1, type: 'pong' });
      }
      expect(socket.terminated).toBe(false);
      expect(socket.sent.filter((m) => m.type === 'ping')).toHaveLength(10);
      const ids = socket.sent.filter((m) => m.type === 'ping').map((m) => m.id as number);
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
      expect(new Set(ids).size).toBe(10);
    });

    it('is replaced when nothing at all has come from it for two and a half beats (the router died, the socket never closed)', () => {
      const told: boolean[] = [];
      ha.onLink((up) => told.push(up));
      ha.watch(() => undefined);
      const dead = last();
      dead.signIn();
      vi.advanceTimersByTime(2000);
      expect(dead.terminated).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(dead.terminated).toBe(true);
      expect(told).toEqual([true, false]);
      expect(logs.some(([, m]) => /silent for \d+ s; replacing it/.test(m))).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(FakeSocket.all).toHaveLength(2);
      expect(FakeSocket.all[1]).not.toBe(dead);
    });

    it('is replaced when it connects but never asks to sign in', () => {
      ha.watch(() => undefined);
      const hung = last();
      vi.advanceTimersByTime(2000);
      expect(hung.terminated).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(FakeSocket.all).toHaveLength(2);
    });

    it('is not pinged before it has signed in, and pings stop with the connection', () => {
      ha.watch(() => undefined);
      const socket = last();
      socket.say({ type: 'auth_required' });
      vi.advanceTimersByTime(1000);
      expect(socket.sent.some((m) => m.type === 'ping')).toBe(false);
      socket.say({ type: 'auth_ok' });
      socket.fail();
      const sent = socket.sent.length;
      vi.advanceTimersByTime(60_000);
      expect(socket.sent).toHaveLength(sent);
    });

    it('leaves no timer behind when closed', () => {
      ha.watch(() => undefined);
      last().signIn();
      ha.close();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
