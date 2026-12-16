/**
 * The shape of a voice, for the wave drawn while a person speaks: the microphone level, kept as the last couple of seconds of
 * short peaks. Plain code with an injectable clock, so it can be tested without a browser or a canvas.
 */

/** Below this the microphone is only hearing the room. */
const NOISE_FLOOR = 0.006;

/** Microphone level (RMS, 0..1) to bar height (0..1): speech sits around 0.02-0.2, which should fill most of the height. */
export const barHeight = (level: number): number => Math.min(1, Math.sqrt(Math.max(0, level - NOISE_FLOOR) * 6));

export class WaveBuffer {
  private readonly values: number[];
  private bucketStart: number;
  private peak = 0;

  /**
   * @param size    how many bars the wave has
   * @param bucketMs how much time each bar covers
   */
  constructor(
    readonly size = 40,
    private readonly bucketMs = 50,
    private readonly now: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  ) {
    this.values = new Array<number>(size).fill(0);
    this.bucketStart = this.now();
  }

  /** A microphone block's level. Blocks arrive hundreds of times a second; only the loudest in each bar's time is kept. */
  push(level: number): void {
    this.advance();
    if (Number.isFinite(level)) this.peak = Math.max(this.peak, level);
  }

  /** The bars, oldest first, newest last, each 0..1. Time that passed with no sound is silence. */
  bars(): number[] {
    this.advance();
    return this.values.slice();
  }

  /** The newest bar's height: how loud it is right now. */
  get current(): number {
    this.advance();
    return Math.max(this.values[this.size - 1], barHeight(this.peak));
  }

  reset(): void {
    this.values.fill(0);
    this.peak = 0;
    this.bucketStart = this.now();
  }

  private advance(): void {
    const now = this.now();
    let behind = Math.floor((now - this.bucketStart) / this.bucketMs);
    if (behind <= 0) return;
    // A long gap (a hidden tab) is silence, not a backlog to replay
    if (behind > this.size) {
      this.values.fill(0);
      this.peak = 0;
      this.bucketStart = now;
      return;
    }
    while (behind-- > 0) {
      this.values.shift();
      this.values.push(barHeight(this.peak));
      this.peak = 0;
      this.bucketStart += this.bucketMs;
    }
  }
}
