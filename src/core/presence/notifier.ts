/**
 * Seraph speaks first: what the situation model judges worth telling becomes a notice, without anyone asking.
 *
 * Telling too much is worse than telling nothing, so a notice is held back by four rules:
 *   - only events at or above the salience threshold (`PIPELINE_PRESENCE_NOTIFY_MIN`, default 0.6);
 *   - events that arrive close together are told together (`PIPELINE_PRESENCE_COALESCE_MS`, default 15 s), so five tasks
 *     finishing in a row are one notice, not five;
 *   - the same thing (a task, an alert key) is not told again within ten minutes unless its outcome changed;
 *   - at most `PIPELINE_PRESENCE_MAX_PER_HOUR` notices an hour (default 12), and none in the quiet hours
 *     (`PIPELINE_PRESENCE_QUIET=22:00-07:00`). What is held back is told together once it may be. A critical alert is the
 *     exception to both: it goes out at once.
 *
 * The text is put together from the event lines, never by a model: it is instant, private, and says only what happened.
 */
import type { Scored, SituationModel } from './situation.js';

export type NoticeSeverity = 'info' | 'warning' | 'critical';

export interface NoticeItem {
  seq: number;
  kind: Scored['event']['kind'];
  ref: string;
  line: string;
  salience: number;
}

export interface Notice {
  id: number;
  at: number;
  severity: NoticeSeverity;
  text: string;
  items: NoticeItem[];
  read: boolean;
}

/** Minutes after midnight, start and end; a span that wraps midnight (22:00-07:00) has start > end. */
export interface QuietHours {
  start: number;
  end: number;
}

export interface NotifierOptions {
  situation: SituationModel;
  threshold?: number;
  coalesceMs?: number;
  maxPerHour?: number;
  quiet?: QuietHours;
  /** Where a notice goes besides the list (the chat channels). Errors are the sink's own. */
  deliver?: (notice: Notice) => void | Promise<void>;
  now?: () => number;
  /** Local time of day in minutes, for the quiet hours. Default: the server's clock. */
  minuteOfDay?: (at: number) => number;
  keep?: number;
}

const HOUR = 3_600_000;
const REPEAT_MS = 10 * 60_000;
const CRITICAL = 0.95;

/** `HH:MM-HH:MM` to minutes; undefined when unset or malformed. */
export function parseQuietHours(raw: string | undefined): QuietHours | undefined {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(raw ?? '');
  if (!m) return undefined;
  const [h1, m1, h2, m2] = m.slice(1).map(Number);
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return undefined;
  const start = h1 * 60 + m1;
  const end = h2 * 60 + m2;
  return start === end ? undefined : { start, end };
}

export function inQuietHours(minute: number, quiet: QuietHours | undefined): boolean {
  if (!quiet) return false;
  return quiet.start < quiet.end ? minute >= quiet.start && minute < quiet.end : minute >= quiet.start || minute < quiet.end;
}

/** Minutes until the quiet hours end, from `minute`. */
const minutesUntilEnd = (minute: number, quiet: QuietHours): number => (quiet.end - minute + 1440) % 1440 || 1440;

const severityOf = (items: NoticeItem[]): NoticeSeverity =>
  items.some((i) => i.salience >= CRITICAL) ? 'critical' : items.some((i) => i.salience >= 0.75) ? 'warning' : 'info';

/** The words of a notice: the one thing, or a count and a line each (most notable first). */
export function renderNotice(items: NoticeItem[]): string {
  const sorted = [...items].sort((a, b) => b.salience - a.salience || a.seq - b.seq);
  if (sorted.length === 1) return sorted[0].line;
  return [`${sorted.length} things you should know:`, ...sorted.map((i) => `- ${i.line}`)].join('\n');
}

export class PresenceNotifier {
  private readonly situation: SituationModel;
  private readonly threshold: number;
  private readonly coalesceMs: number;
  private readonly maxPerHour: number;
  private readonly quiet?: QuietHours;
  private readonly deliver?: NotifierOptions['deliver'];
  private readonly clock: () => number;
  private readonly minuteOfDay: (at: number) => number;
  private readonly keep: number;
  private readonly notices: Notice[] = [];
  private readonly listeners = new Set<(notice: Notice) => void>();
  /** Events waiting to be told, by what they are about (a newer one about the same thing replaces the older). */
  private readonly pending = new Map<string, NoticeItem>();
  /** When each thing was last told, and what was said, so it is not repeated. */
  private readonly told = new Map<string, { at: number; line: string }>();
  private timer?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;
  private nextId = 1;

  constructor(options: NotifierOptions) {
    this.situation = options.situation;
    this.threshold = options.threshold ?? 0.6;
    this.coalesceMs = Math.max(0, options.coalesceMs ?? 15_000);
    this.maxPerHour = Math.max(1, options.maxPerHour ?? 12);
    this.quiet = options.quiet;
    this.deliver = options.deliver;
    this.clock = options.now ?? Date.now;
    this.minuteOfDay = options.minuteOfDay ?? ((at) => {
      const d = new Date(at);
      return d.getHours() * 60 + d.getMinutes();
    });
    this.keep = Math.max(10, options.keep ?? 100);
  }

  start(): this {
    this.unsubscribe ??= this.situation.onScored((scored) => this.consider(scored));
    return this;
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Takes one scored event: held for the next notice if it is worth telling. */
  consider(scored: Scored): void {
    if (scored.salience < this.threshold) return;
    const now = this.clock();
    const last = this.told.get(scored.ref);
    if (last && last.line === scored.line && now - last.at < REPEAT_MS) return;
    this.pending.set(scored.ref, { seq: scored.event.seq, kind: scored.event.kind, ref: scored.ref, line: scored.line, salience: scored.salience });
    this.schedule(scored.salience >= CRITICAL ? 0 : this.coalesceMs);
  }

  /** Tells what is pending now, if the rules allow; otherwise waits until they do. Returns the notice, if one went out. */
  flush(): Notice | undefined {
    this.timer = undefined;
    if (this.pending.size === 0) return undefined;
    const now = this.clock();
    const items = [...this.pending.values()];
    const urgent = items.some((i) => i.salience >= CRITICAL);
    if (!urgent) {
      const minute = this.minuteOfDay(now);
      if (this.quiet && inQuietHours(minute, this.quiet)) {
        this.schedule(minutesUntilEnd(minute, this.quiet) * 60_000);
        return undefined;
      }
      const lastHour = this.notices.filter((n) => now - n.at < HOUR);
      if (lastHour.length >= this.maxPerHour) {
        // The oldest notice of the hour leaves the window first
        this.schedule(Math.max(1000, lastHour[0].at + HOUR - now));
        return undefined;
      }
    }
    this.pending.clear();
    const notice: Notice = { id: this.nextId++, at: now, severity: severityOf(items), text: renderNotice(items), items, read: false };
    this.notices.push(notice);
    if (this.notices.length > this.keep) this.notices.splice(0, this.notices.length - this.keep);
    for (const item of items) this.told.set(item.ref, { at: now, line: item.line });
    for (const [ref, t] of this.told) if (now - t.at > REPEAT_MS) this.told.delete(ref);
    for (const listener of [...this.listeners]) {
      try {
        listener(notice);
      } catch {
        // one reader's failure does not keep the notice from the others
      }
    }
    if (this.deliver) void Promise.resolve().then(() => this.deliver!(notice)).catch(() => undefined);
    return notice;
  }

  /** Notices newest last, after `afterId` when given. */
  list(options: { afterId?: number; unreadOnly?: boolean; limit?: number } = {}): Notice[] {
    const out = this.notices.filter((n) => (options.afterId === undefined || n.id > options.afterId) && (!options.unreadOnly || !n.read));
    return out.slice(-Math.max(1, options.limit ?? 50)).map((n) => ({ ...n, items: [...n.items] }));
  }

  get unread(): number {
    return this.notices.filter((n) => !n.read).length;
  }

  /** Marks the given notices (all of them without ids) read. Returns how many changed. */
  markRead(ids?: number[]): number {
    const wanted = ids ? new Set(ids) : undefined;
    let changed = 0;
    for (const n of this.notices) {
      if (n.read || (wanted && !wanted.has(n.id))) continue;
      n.read = true;
      changed++;
    }
    return changed;
  }

  /** Hears every notice as it goes out. Returns the function that stops listening. */
  onNotice(listener: (notice: Notice) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Whether events are waiting to be told. */
  get holding(): number {
    return this.pending.size;
  }

  private schedule(delayMs: number): void {
    // An earlier flush already planned stands, unless this one must go sooner
    if (this.timer && delayMs > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), delayMs);
    this.timer.unref?.();
  }
}
