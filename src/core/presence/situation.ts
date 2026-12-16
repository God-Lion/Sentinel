/**
 * The situation model: Seraph's running picture of what has happened, kept up to date by the presence bus instead of being worked
 * out again from every store when someone asks.
 *
 * Each event is scored for salience (how much the owner would want to know about it, 0..1) and described in one line. The model
 * also remembers when the owner last spoke, so it can say what is new since then: the chat prompt gets a "Since you last spoke"
 * section, and the notifier decides from the same scores what is worth saying unprompted.
 *
 * Deterministic and cheap: no model call, nothing on disk. A restart forgets the picture; the stores it summarises do not.
 */
import type { ActivitySource } from '../channels/activity.js';
import type { Happening, PresenceBus } from './bus.js';
import { describeEvent, refOf, salienceOf } from './scoring.js';

export { describeEvent, refOf, salienceOf };

/** An event with what Seraph makes of it. */
export interface Scored {
  event: Happening;
  /** 0..1: how much the owner would want to hear about it. */
  salience: number;
  /** One line a person can read. */
  line: string;
  /** What it is about, so the same thing is not announced twice in a row (a task, an alert key, a workspace). */
  ref: string;
}

export interface SituationOptions {
  bus: PresenceBus;
  /** When a person speaks; without it everything counts as unseen since the model started. */
  activity?: ActivitySource;
  /** Whether a run is a board task: then its board event speaks for it and the run's own event is background. */
  isBoardTask?: (initiativeId: string) => boolean;
  now?: () => number;
  /** How many scored events are kept. Default 200. */
  keep?: number;
  /** Salience from which an event counts as worth telling. Default 0.6. */
  notableFrom?: number;
}

const ago = (at: number, now: number): string => {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};

export class SituationModel {
  private readonly bus: PresenceBus;
  private readonly activity?: ActivitySource;
  private readonly isBoardTask: (id: string) => boolean;
  private readonly clock: () => number;
  private readonly keep: number;
  readonly notableFrom: number;
  private readonly startedAt: number;
  private items: Scored[] = [];
  private readonly listeners = new Set<(scored: Scored) => void>();
  private unsubscribers: Array<() => void> = [];
  /** When a person last spoke, and when they spoke before that (what "since you last spoke" is measured from while they speak). */
  private lastSpokeAt: number | null = null;
  private spokeBeforeAt: number | null = null;

  constructor(options: SituationOptions) {
    this.bus = options.bus;
    this.activity = options.activity;
    this.isBoardTask = options.isBoardTask ?? (() => false);
    this.clock = options.now ?? Date.now;
    this.keep = Math.max(10, options.keep ?? 200);
    this.notableFrom = options.notableFrom ?? 0.6;
    this.startedAt = this.clock();
  }

  start(): this {
    if (this.unsubscribers.length) return this;
    this.unsubscribers.push(this.bus.subscribe((event) => this.observe(event)));
    if (this.activity) {
      this.unsubscribers.push(
        this.activity.onActivity((info) => {
          // A click in the UI (`http`) is activity for the idle work, but it is not the owner speaking to Seraph
          if (info.channel === 'http') return;
          this.spokeBeforeAt = this.lastSpokeAt;
          this.lastSpokeAt = info.at;
        })
      );
    }
    return this;
  }

  stop(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers = [];
  }

  /** Scores and keeps one event, and tells whoever listens (the notifier). */
  observe(event: Happening): Scored {
    const scored: Scored = { event, salience: salienceOf(event, this.isBoardTask), line: describeEvent(event), ref: refOf(event) };
    // Chatter (a step of a run, a burst of file changes) is on the bus for those who want it, but is no part of the picture
    if (scored.salience <= 0) return scored;
    this.items.push(scored);
    if (this.items.length > this.keep) this.items.splice(0, this.items.length - this.keep);
    for (const listener of [...this.listeners]) {
      try {
        listener(scored);
      } catch {
        // the picture is kept whatever a listener does with it
      }
    }
    return scored;
  }

  /** Hears every scored event. Returns the function that stops listening. */
  onScored(listener: (scored: Scored) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * The moment "new" is counted from: before the message being answered now. While a person is speaking, their own message has just
   * moved `lastSpokeAt`, so the time they spoke before that is the one that matters; a message that came in seconds ago is still that.
   */
  private seenUpTo(): number {
    const now = this.clock();
    if (this.lastSpokeAt !== null && now - this.lastSpokeAt < 120_000) return this.spokeBeforeAt ?? this.startedAt;
    return this.lastSpokeAt ?? this.startedAt;
  }

  /** The latest event about each thing, newest first. */
  private latest(): Scored[] {
    const seen = new Set<string>();
    const out: Scored[] = [];
    for (let i = this.items.length - 1; i >= 0; i--) {
      const s = this.items[i];
      if (seen.has(s.ref)) continue;
      seen.add(s.ref);
      out.push(s);
    }
    return out;
  }

  /** What happened since the owner last spoke, most notable first (ties: newest first). Background events are left out. */
  unseen(): Scored[] {
    const from = this.seenUpTo();
    return this.latest()
      .filter((s) => s.event.at > from && s.salience >= 0.3)
      .sort((a, b) => b.salience - a.salience || b.event.at - a.event.at);
  }

  /** Whether something worth telling happened since the owner last spoke. */
  hasNotableUnseen(): boolean {
    return this.unseen().some((s) => s.salience >= this.notableFrom);
  }

  /** The newest scored events (background ones included, chatter left out), newest first. */
  recent(limit = 50): Scored[] {
    return this.items.slice(-Math.max(1, limit)).reverse();
  }

  /** The chat prompt's "Since you last spoke" section. `stable`: times as the clock showed them, not how long ago (see `SnapshotOptions.stable`). */
  lines(detail: 'brief' | 'full', stable = false): string[] {
    const now = this.clock();
    const from = this.seenUpTo();
    const when = (at: number) => (stable ? `at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}` : ago(at, now));
    const since = from === this.startedAt && this.lastSpokeAt === null ? 'since I started' : `since you last spoke (${when(from)})`;
    const unseen = this.unseen();
    if (!unseen.length) return [`Nothing new ${since}.`];
    const shown = unseen.slice(0, detail === 'full' ? 12 : 4);
    const lines = [`${unseen.length} thing(s) happened ${since}:`, ...shown.map((s) => `- ${when(s.event.at)}: ${s.line}`)];
    if (unseen.length > shown.length) lines.push(`(${unseen.length - shown.length} more, less important)`);
    return lines;
  }
}
