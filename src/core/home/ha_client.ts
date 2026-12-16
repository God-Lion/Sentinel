/**
 * Home Assistant, as far as Seraph needs it: what every entity is, a service call, and a stream of state changes.
 *
 * REST for reading states and calling services (`GET /api/states`, `POST /api/services/<domain>/<service>`), a WebSocket for the
 * stream (`/api/websocket`, `subscribe_events` for `state_changed`), a long-lived access token for both. The token goes in the
 * `Authorization` header and nowhere else; it is never logged, never put in an error, and never handed to a model.
 *
 * Areas come from one template request, because the REST API does not list them. A failure there only means entities have no area.
 *
 * Settings (all optional; with no URL or token Home Assistant is simply not connected):
 *   PIPELINE_HA_URL=http://homeassistant.local:8123   where Home Assistant is
 *   PIPELINE_HA_TOKEN=...                             a long-lived access token (Profile > Security in Home Assistant)
 */
import { WebSocket } from 'ws';

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
}

export interface HaChange {
  entityId: string;
  from?: string;
  to?: string;
  name: string;
  /** The entity as it is now, so the policy can classify it. */
  state: HaState;
}

export interface HaClient {
  states(): Promise<HaState[]>;
  /** Entity id -> area name, where Home Assistant knows one. */
  areas(): Promise<Record<string, string>>;
  callService(domain: string, service: string, data: Record<string, unknown>): Promise<void>;
  /** Hears every state change until the returned function is called. Reconnects by itself. */
  watch(listener: (change: HaChange) => void): () => void;
  /** Whether the live stream is up right now (absent: the client cannot tell). */
  linked?(): boolean;
  /** Hears the stream go down and come back (`true`: it is up). Nothing is told while nobody watches. */
  onLink?(listener: (up: boolean) => void): () => void;
  close(): void;
}

export interface HomeAssistantOptions {
  url: string;
  token: string;
  fetch?: typeof fetch;
  /** The WebSocket class, so a test can stand in for the network. */
  WebSocketImpl?: typeof WebSocket;
  timeoutMs?: number;
  /** Where the stream's trouble is told. */
  log?: (level: 'info' | 'warn', message: string) => void;
  /**
   * How often the open stream is checked (default 30 s): it is pinged, and one that has said nothing for two and a half checks, or has
   * not signed in after one, is taken for dead and replaced. A router that dies leaves the socket "open" for hours otherwise.
   */
  heartbeatMs?: number;
  /** The first wait before reconnecting (default 1 s); each failure doubles it up to `retryMaxMs` (default 60 s). */
  retryBaseMs?: number;
  retryMaxMs?: number;
}

/** Whether the settings name a Home Assistant to connect to. */
export function haSettings(env: NodeJS.ProcessEnv = process.env): { url: string; token: string } | undefined {
  const url = env.PIPELINE_HA_URL?.trim();
  const token = env.PIPELINE_HA_TOKEN?.trim();
  if (!url || !token) return undefined;
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? { url: parsed.toString().replace(/\/+$/, ''), token } : undefined;
  } catch {
    return undefined;
  }
}

const AREAS_TEMPLATE = '{% for s in states %}{{ s.entity_id }}={{ area_name(s.entity_id) or "" }}\n{% endfor %}';
const MAX_BACKOFF_MS = 60_000;
const HEARTBEAT_MS = 30_000;
const HANDSHAKE_MS = 10_000;

export class HomeAssistant implements HaClient {
  private readonly base: string;
  private readonly http: typeof fetch;
  private readonly Socket: typeof WebSocket;
  private readonly timeoutMs: number;
  private readonly log: NonNullable<HomeAssistantOptions['log']>;
  private readonly listeners = new Set<(change: HaChange) => void>();
  private socket: WebSocket | undefined;
  private reconnect: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private failures = 0;
  private closed = false;
  private up = false;
  private pings = 1;
  private readonly linkListeners = new Set<(up: boolean) => void>();

  constructor(private readonly options: HomeAssistantOptions) {
    this.base = options.url.replace(/\/+$/, '');
    this.http = options.fetch ?? fetch;
    this.Socket = options.WebSocketImpl ?? WebSocket;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[HomeAssistant] ${message}`));
  }

  private async request(path: string, init: { method?: string; body?: unknown; text?: boolean } = {}): Promise<unknown> {
    const res = await this.http(`${this.base}${path}`, {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${this.options.token}`, 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      // The body is the server's words, never ours to echo: it can quote what was sent
      throw new Error(`Home Assistant answered ${res.status} to ${init.method ?? 'GET'} ${path.replace(/\?.*/, '')}`);
    }
    return init.text ? res.text() : res.json().catch(() => ({}));
  }

  async states(): Promise<HaState[]> {
    const body = await this.request('/api/states');
    return Array.isArray(body) ? (body as HaState[]).filter((s) => typeof s?.entity_id === 'string') : [];
  }

  async areas(): Promise<Record<string, string>> {
    try {
      const text = (await this.request('/api/template', { method: 'POST', body: { template: AREAS_TEMPLATE }, text: true })) as string;
      const out: Record<string, string> = {};
      for (const line of text.split('\n')) {
        const at = line.indexOf('=');
        if (at > 0 && line.slice(at + 1).trim()) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
      return out;
    } catch {
      return {};
    }
  }

  async callService(domain: string, service: string, data: Record<string, unknown>): Promise<void> {
    await this.request(`/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, { method: 'POST', body: data });
  }

  watch(listener: (change: HaChange) => void): () => void {
    this.listeners.add(listener);
    if (!this.socket && !this.reconnect && !this.closed) this.connect();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.hangUp();
    };
  }

  linked(): boolean {
    return this.up;
  }

  onLink(listener: (up: boolean) => void): () => void {
    this.linkListeners.add(listener);
    return () => void this.linkListeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.hangUp();
    this.linkListeners.clear();
  }

  private setUp(up: boolean): void {
    if (this.up === up) return;
    this.up = up;
    for (const listener of [...this.linkListeners]) {
      try {
        listener(up);
      } catch (err) {
        this.log('warn', `a link listener failed: ${(err as Error).message}`);
      }
    }
  }

  private hangUp(): void {
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.stopWatchdog();
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close();
    } catch {
      // already closed
    }
    this.setUp(false);
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
  }

  /** Pings the open stream, and replaces one that has gone quiet: only the traffic proves a socket is alive. */
  private guard(socket: WebSocket, heardAt: () => number, authed: () => boolean, drop: () => void): void {
    const every = this.options.heartbeatMs ?? HEARTBEAT_MS;
    this.stopWatchdog();
    this.watchdog = setInterval(() => {
      const quiet = Date.now() - heardAt();
      if (quiet > every * 2.5 || (!authed() && quiet > every)) {
        this.log('warn', `the stream has been silent for ${Math.round(quiet / 1000)} s; replacing it`);
        try {
          (socket as { terminate?: () => void }).terminate ? socket.terminate() : socket.close();
        } catch {
          // already gone
        }
        drop();
        return;
      }
      if (authed()) {
        try {
          socket.send(JSON.stringify({ id: ++this.pings, type: 'ping' }));
        } catch {
          // the next check sees it quiet
        }
      }
    }, every);
    this.watchdog.unref?.();
  }

  private connect(): void {
    const url = `${this.base.replace(/^http/, 'ws')}/api/websocket`;
    let socket: WebSocket;
    try {
      socket = new this.Socket(url, { handshakeTimeout: HANDSHAKE_MS });
    } catch (err) {
      this.retry(`could not open the stream: ${(err as Error).message}`);
      return;
    }
    this.socket = socket;
    let heard = Date.now();
    let authed = false;
    const send = (message: Record<string, unknown>) => socket.send(JSON.stringify(message));
    const dropped = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.stopWatchdog();
      this.setUp(false);
      if (!this.closed && this.listeners.size > 0) this.retry('the stream dropped');
    };
    this.guard(socket, () => heard, () => authed, dropped);
    socket.on('message', (raw) => {
      heard = Date.now();
      let message: any;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.type === 'auth_required') send({ type: 'auth', access_token: this.options.token });
      else if (message.type === 'auth_ok') {
        this.failures = 0;
        authed = true;
        send({ id: 1, type: 'subscribe_events', event_type: 'state_changed' });
        this.setUp(true);
      } else if (message.type === 'auth_invalid') {
        // A wrong token will not become right by trying again
        this.log('warn', 'Home Assistant refused the access token; the stream is off until it is corrected and the server restarted');
        this.closed = true;
        this.hangUp();
      } else if (message.type === 'event') this.changed(message.event?.data);
    });
    socket.on('close', dropped);
    socket.on('error', () => dropped());
  }

  private retry(why: string): void {
    this.failures++;
    const delay = Math.min(this.options.retryMaxMs ?? MAX_BACKOFF_MS, (this.options.retryBaseMs ?? 1000) * 2 ** Math.min(this.failures - 1, 6));
    if (this.failures <= 3 || this.failures % 10 === 0) this.log('warn', `${why}; trying again in ${Math.round(delay / 1000)} s`);
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      if (!this.closed && this.listeners.size > 0) this.connect();
    }, delay);
    this.reconnect.unref?.();
  }

  private changed(data: { entity_id?: string; old_state?: HaState | null; new_state?: HaState | null } | undefined): void {
    const now = data?.new_state;
    if (!data?.entity_id || !now) return;
    const change: HaChange = {
      entityId: data.entity_id,
      from: data.old_state?.state,
      to: now.state,
      name: typeof now.attributes?.friendly_name === 'string' ? (now.attributes.friendly_name as string) : data.entity_id,
      state: now,
    };
    // Attribute-only updates (a sensor's last reading) are not a change of state
    if (change.from === change.to) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (err) {
        this.log('warn', `a listener failed on ${change.entityId}: ${(err as Error).message}`);
      }
    }
  }
}
