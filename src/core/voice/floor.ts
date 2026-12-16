/**
 * Who has the floor in a voice conversation, in two small parts that `VoiceSession` uses to avoid talking over a person.
 *
 *   Floor  Seraph's answer is ready while the person is (still) talking, being understood, or about to finish a sentence: it waits.
 *   Duck   The person started speaking over the answer: the voice is turned down at once, and stopped for good only when they keep
 *          going or what they said turns out to be words. A cough or a "yeah" turns it back up and it carries on.
 */

/** The longest an answer is held back for a person to finish: after this it is said regardless. */
const FLOOR_WAIT_MS = 10_000;
/** A turned-down voice is turned back up after this, whatever happened to the recognizer. */
const DUCK_SAFETY_MS = 10_000;

export class Floor {
  private waiters: Array<() => void> = [];

  constructor(
    private readonly busy: () => boolean,
    private readonly now: () => number
  ) {}

  /** Whoever is waiting for the person to finish may look again. */
  release(): void {
    if (this.waiters.length === 0) return;
    const waiting = this.waiters;
    this.waiters = [];
    for (const wake of waiting) wake();
  }

  /** Resolves when the person is done, `gone()` (the answer was dropped), or too long has passed. Looks again on every release, so an early one is harmless. */
  async wait(gone: () => boolean): Promise<void> {
    const deadline = this.now() + FLOOR_WAIT_MS;
    while (!gone() && this.busy()) {
      const left = deadline - this.now();
      if (left <= 0) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, left);
        timer.unref?.();
        function done() {
          clearTimeout(timer);
          resolve();
        }
        this.waiters.push(done);
      });
    }
  }
}

export interface DuckHooks {
  /** How long they must keep talking before it is more than a cough; 0 stops the answer the moment they start. */
  confirmMs: number;
  /** A person is speaking right now. */
  talking(): boolean;
  /** Their speech is being understood right now. */
  recognizing(): boolean;
  /** Tell the page to turn the voice down or back up. */
  show(ducked: boolean): void;
  /** They went on long enough: stop the answer for good. */
  confirm(): void;
  /** The state changed (a wait may be over). */
  changed(): void;
}

export class Duck {
  active = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly hooks: DuckHooks) {}

  /** A person started speaking over the answer. */
  start(): void {
    if (this.hooks.confirmMs <= 0) return this.hooks.confirm();
    if (this.active) return;
    this.active = true;
    this.hooks.show(true);
    this.arm(this.hooks.confirmMs);
  }

  /** The voice goes back up: whoever spoke over it said nothing that matters. */
  end(): void {
    if (!this.active) return;
    this.clear();
    this.hooks.show(false);
    this.hooks.changed();
  }

  /** Forgets it without telling the page (an interruption tells it, and turns the voice up as part of that). */
  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.active = false;
  }

  private arm(ms: number, final = false): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.active) return;
      // Still talking after all this time: not a cough
      if (!final && this.hooks.talking()) return this.hooks.confirm();
      // They stopped: what they said decides, unless it never reports back
      if (final || !this.hooks.recognizing()) return this.end();
      this.arm(DUCK_SAFETY_MS, true);
    }, ms);
    this.timer.unref?.();
  }
}
