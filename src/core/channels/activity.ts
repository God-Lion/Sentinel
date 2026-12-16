/**
 * When a person last spoke to the system, on any channel (Web, Telegram, Slack, a webhook).
 *
 * Background work that uses the local models asks this how long it has been quiet, and is told the moment someone speaks so it
 * can step aside. Nothing here knows what the work is. A system nobody has spoken to since it started counts as quiet since
 * it started, so a freshly booted server does not wait for a first message before it may do maintenance.
 */
export interface ActivityInfo {
  channel: string;
  at: number;
}

/** What background work needs of the watcher: how long it has been quiet, and word when that ends. */
export interface ActivitySource {
  idleForMs(): number;
  onActivity(listener: (info: ActivityInfo) => void): () => void;
}

export class ActivityWatcher implements ActivitySource {
  private readonly clock: () => number;
  private readonly since: number;
  private last: ActivityInfo | null = null;
  private readonly listeners = new Set<(info: ActivityInfo) => void>();

  constructor(now: () => number = Date.now) {
    this.clock = now;
    this.since = now();
  }

  /** A person sent something. Listeners are told synchronously, so a preemption does not wait for the message to be routed. */
  touch(channel: string): void {
    const info = { channel, at: this.clock() };
    this.last = info;
    for (const listener of [...this.listeners]) {
      try {
        listener(info);
      } catch {
        // one listener's failure must not keep the others from stepping aside
      }
    }
  }

  /** When the last message arrived, or null when none has. */
  get lastInteractionAt(): number | null {
    return this.last?.at ?? null;
  }

  get lastChannel(): string | null {
    return this.last?.channel ?? null;
  }

  /** How long it has been quiet: since the last message, or since the watcher started when there has been none. */
  idleForMs(): number {
    return Math.max(0, this.clock() - (this.last?.at ?? this.since));
  }

  /** Registers a listener for every message. Returns the function that removes it. */
  onActivity(listener: (info: ActivityInfo) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
