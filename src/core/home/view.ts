/**
 * The house as the chat sees it: a copy of what Home Assistant last said, kept current by the live stream, that the chat snapshot can
 * read without waiting (a snapshot is built synchronously, on every message).
 *
 * The stream tells every change; a full read every minute (`PIPELINE_HOUSE_REFRESH_MS`) catches what a dropped connection missed, and
 * a stream that comes back is followed by an immediate full read. When Home Assistant cannot be reached the snapshot says so, and says
 * how old its picture is, instead of showing a door as locked that nobody has heard about for an hour.
 *
 * An outage that lasts (`PIPELINE_HOME_ALERT_AFTER_MS`, default two minutes) is also told to the owner unprompted, once, and so is the
 * return: while Home Assistant is out nothing in the house is watched, which is exactly when a door could open unheard. A blip is not told.
 *
 * Only the local chat reads this. It is never put in the prompt of a cloud model (see `sensory_responder.ts`).
 */
import type { HomeActuator } from './actuator.js';
import type { HaClient } from './ha_client.js';
import { houseLines, type HouseEntity } from './readings.js';

const DEFAULT_REFRESH_MS = 60_000;
const DROPPED = 'the live connection dropped';

/** What the owner is told about the connection to the house: it went out for good, or it is back. */
export interface Outage {
  up: boolean;
  since: number;
  /** Back again: how long it was out. */
  downMs?: number;
  reason?: string;
}

export interface HouseViewOptions {
  client: HaClient;
  /** How long Home Assistant must stay out before the owner is told (default two minutes; 0 never tells). */
  alertAfterMs?: number;
  /** Told once when an outage has lasted, and once when it ends. */
  onOutage?: (outage: Outage) => void;
  actuator: Pick<HomeActuator, 'snapshot' | 'refresh'>;
  refreshMs?: number;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

export function refreshInterval(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PIPELINE_HOUSE_REFRESH_MS);
  return Number.isFinite(n) && n >= 5_000 ? Math.floor(n) : DEFAULT_REFRESH_MS;
}

/** `PIPELINE_HOME_ALERT_AFTER_MS`: 120000 by default; 0 or `off` never tells. */
export function outageGrace(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PIPELINE_HOME_ALERT_AFTER_MS?.trim();
  if (raw && /^(off|false|no|never)$/i.test(raw)) return 0;
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120_000;
}

/** Why a read failed, in words for the owner: Node's "fetch failed" and "aborted due to timeout" say nothing about a house. */
const reasonOf = (err: unknown): string => {
  const text = String((err as Error)?.message ?? err).replace(/\s+/g, ' ');
  return /^fetch failed$|aborted due to timeout|timed out/i.test(text) ? 'it does not answer' : text.slice(0, 100);
};

export class HouseView {
  private entities = new Map<string, HouseEntity>();
  /** When the picture was last confirmed whole by a full read. */
  private readAt: number | undefined;
  /** Since when Home Assistant has not been reachable (a failed read, or a stream that is down). */
  private downSince: number | undefined;
  private downReason: string | undefined;
  private alertTimer: NodeJS.Timeout | undefined;
  /** Whether the owner has been told about the outage that is going on. */
  private told = false;
  private timer: NodeJS.Timeout | undefined;
  private stops: Array<() => void> = [];
  private reading = false;
  private stopped = false;
  private readonly clockNow: () => number;

  constructor(private readonly options: HouseViewOptions) {
    this.clockNow = options.now ?? Date.now;
  }

  start(): void {
    const { client } = this.options;
    this.stops.push(
      client.watch((change) => {
        const known = this.entities.get(change.entityId);
        const info = {
          entityId: change.entityId,
          domain: change.entityId.split('.')[0],
          name: change.name,
          ...(known?.area && { area: known.area }),
          ...(typeof change.state.attributes?.device_class === 'string' && { deviceClass: change.state.attributes.device_class as string }),
        };
        this.entities.set(change.entityId, { ...info, state: change.state.state, attributes: change.state.attributes ?? {} });
      })
    );
    if (client.onLink) {
      this.stops.push(
        client.onLink((up) => {
          if (up) void this.read();
          else this.goDown(DROPPED);
        })
      );
    }
    this.timer = setInterval(() => void this.read(), this.options.refreshMs ?? refreshInterval());
    this.timer.unref?.();
    void this.read();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.alertTimer) clearTimeout(this.alertTimer);
    this.alertTimer = undefined;
    for (const stop of this.stops.splice(0)) stop();
  }

  /** A full read of the house. Never throws: a failure is the picture going stale, which the snapshot tells. */
  async read(): Promise<void> {
    if (this.reading || this.stopped) return;
    this.reading = true;
    try {
      this.options.actuator.refresh(true);
      const all = await this.options.actuator.snapshot();
      if (this.stopped) return;
      this.entities = new Map(all.map((e) => [e.entityId, e]));
      this.readAt = this.clockNow();
      // The stream being down keeps the picture suspect even when a read worked: changes in the gap were not heard
      if (this.options.client.linked?.() !== false) this.comeUp();
    } catch (err) {
      this.goDown(reasonOf(err));
    } finally {
      this.reading = false;
    }
  }

  private goDown(reason: string): void {
    if (this.downSince !== undefined) {
      // A server's answer says more than "the connection dropped"
      if (!this.downReason || this.downReason === DROPPED) this.downReason = reason;
      return;
    }
    this.downSince = this.clockNow();
    this.downReason = reason;
    const after = this.options.alertAfterMs ?? 0;
    if (this.options.onOutage && after > 0 && !this.stopped) {
      this.alertTimer = setTimeout(() => {
        this.alertTimer = undefined;
        if (this.downSince === undefined || this.told || this.stopped) return;
        this.told = true;
        this.options.onOutage?.({ up: false, since: this.downSince, ...(this.downReason && { reason: this.downReason }) });
      }, after);
      this.alertTimer.unref?.();
    }
  }

  private comeUp(): void {
    if (this.downSince === undefined) return;
    this.options.log?.('info', 'Home Assistant is reachable again');
    if (this.alertTimer) clearTimeout(this.alertTimer);
    this.alertTimer = undefined;
    const since = this.downSince;
    this.downSince = undefined;
    this.downReason = undefined;
    if (this.told) {
      this.told = false;
      this.options.onOutage?.({ up: true, since, downMs: Math.max(0, this.clockNow() - since) });
    }
  }

  /** Every entity as last heard (for the owner's questions, answered without asking Home Assistant again). */
  all(): HouseEntity[] {
    return [...this.entities.values()];
  }

  /** The `house` section of the chat snapshot: undefined when there is nothing to say yet. */
  lines(detail: 'brief' | 'full'): string[] | undefined {
    if (this.readAt === undefined) return this.downSince !== undefined ? ['Home Assistant has not answered yet; I cannot see the house.'] : undefined;
    const lines: string[] = [];
    if (this.downSince !== undefined) {
      lines.push(
        this.readAt >= this.downSince
          ? `Home Assistant's live feed has been down since ${clock(this.downSince)}; this is the house as of ${clock(this.readAt)}, read again every minute, so a change can be missed for a while.`
          : `Home Assistant has been unreachable since ${clock(this.downSince)}. This is the house as of ${clock(this.readAt)} and may be out of date.`
      );
    }
    lines.push(...houseLines(this.all(), detail));
    return lines.length ? lines : undefined;
  }
}
