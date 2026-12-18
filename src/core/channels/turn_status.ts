/**
 * "I'm on it": what the owner sees while an answer is being worked out.
 *
 * A reply that takes a few seconds (or a minute, for a model on a CPU) used to show nothing until its first word. A turn now reports
 * the stage it is in, so the page can say so at once. Nothing is reported for an answer that arrives quickly: the first stage is only
 * announced if the turn is still going after `delayMs`, so a reflex reply is not preceded by a flash of "Reading your message...".
 */

export type ChatStage = 'understanding' | 'checking' | 'thinking' | 'route:chat' | 'route:clarify' | 'route:board' | 'route:command';

export interface ChatStatus {
  stage: ChatStage;
  text: string;
}

export const STAGE_TEXT: Record<ChatStage, string> = {
  understanding: 'Reading your message…',
  checking: 'Checking the system…',
  thinking: 'Thinking it through…',
  'route:chat': 'Replying…',
  'route:clarify': 'Clarifying scope…',
  'route:board': 'Queuing on board…',
  'route:command': 'Running command…',
};

/** The longest a turn keeps announcing stages (the web channel gives up on a turn long before this). */
const GIVE_UP_MS = 5 * 60_000;

export class TurnStatus {
  private timer?: ReturnType<typeof setTimeout>;
  private announced = false;
  private finished = false;
  private current?: ChatStage;
  private readonly startedAt = Date.now();

  constructor(
    private readonly sink: ((status: ChatStatus) => void) | undefined,
    private readonly delayMs = 300
  ) {}

  /** The turn is now in `stage`. Announced after the delay if the turn is still going; immediately once something has been announced. */
  set = (stage: ChatStage): void => {
    if (!this.sink || this.finished || stage === this.current || Date.now() - this.startedAt > GIVE_UP_MS) return;
    this.current = stage;
    if (this.announced) return this.emit();
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.announced = true;
        this.emit();
      }, this.delayMs);
      this.timer.unref?.();
    }
  };

  /** The turn has its answer: nothing more is announced. */
  done = (): void => {
    this.finished = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  };

  private emit(): void {
    if (this.finished || !this.current) return;
    try {
      this.sink?.({ stage: this.current, text: STAGE_TEXT[this.current] });
    } catch {
      // a page that left is not a reason to fail a turn
    }
  }
}
