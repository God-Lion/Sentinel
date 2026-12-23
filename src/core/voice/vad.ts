/**
 * Voice activity detection: where a person's speech starts and ends in a stream of microphone audio.
 *
 * An energy detector with an adaptive noise floor and hysteresis. It is not as clever as a neural detector, but it costs nothing, has
 * no model to download and answers in 20 ms; the interface (`push` audio, get events) is what a neural one would also have, so one can
 * replace it. The browser does the heavy lifting beforehand (echo cancellation, noise suppression, gain control).
 *
 *   - Frames are 20 ms. A frame is speech when its level is above the noise floor by a margin (and above an absolute minimum).
 *   - Speech starts after `minSpeechMs` of speech frames in a row, so a click or a cough is not an utterance. The `preRollMs` before
 *     it is kept, since people begin a word below the threshold.
 *   - It ends after `endpointMs` of quiet (700 ms by default: long enough for a breath between two sentences, short enough to feel
 *     prompt), or at `maxUtteranceMs`.
 *   - An utterance with less than `minUtteranceMs` of actual speech is thrown away.
 */
import { MIC_SAMPLE_RATE, bytesFor, pcmMs, pcmRms } from './audio.js';

export type VadEvent =
  | { type: 'speech_start' }
  | { type: 'speech_end'; audio: Buffer; speechMs: number }
  | { type: 'discard'; reason: 'too_short' };

export interface VadOptions {
  sampleRate?: number;
  /** Quiet after speech that ends an utterance. Default 700 ms. */
  endpointMs?: number;
  /** Speech in a row that starts one. Default 160 ms. */
  minSpeechMs?: number;
  /** Less speech than this in an utterance and it is dropped. Default 280 ms. */
  minUtteranceMs?: number;
  preRollMs?: number;
  maxUtteranceMs?: number;
  /** The quietest level (0..1 RMS) that can be speech, whatever the noise floor. Default 0.012 (about -38 dBFS). */
  minLevel?: number;
  /** How far above the noise floor speech is. Default 3.2 times. */
  margin?: number;
  /** Strict probability or energy threshold during barge-in. Default 0.6. */
  bargeInThreshold?: number;
  /** Minimum duration in ms of continuous speech required for barge-in. Default 300 ms. */
  bargeInMinSpeechMs?: number;
  /** Minimum RMS level required to qualify for barge-in over agent speech. Default 0.04. */
  bargeInMinLevel?: number;
  /** Opt-in adaptive SNR/AEC full-duplex VAD windowing. Defaults to PIPELINE_VOICE_ADAPTIVE_VAD env flag. */
  adaptive?: boolean;
  /** Optional overrides for adaptive VAD windowing and AEC parameters. */
  adaptiveConfig?: Partial<Record<string, number | boolean>>;
}

const FRAME_MS = 20;

export class EnergyVad {
  private readonly rate: number;
  private readonly frameBytes: number;
  private endpointFrames: number;
  private readonly preRollFrames: number;
  private readonly maxFrames: number;
  private readonly minLevel: number;
  private readonly margin: number;
  private readonly minUtteranceMs: number;
  readonly bargeInThreshold: number;
  readonly bargeInMinSpeechMs: number;
  readonly bargeInMinLevel: number;
  private readonly defaultMinSpeechMs: number;
  private isAgentSpeaking = false;
  /** Mutable: the session raises it while the assistant is talking, so an echo or a cough does not interrupt it. */
  minSpeechMs: number;

  private pending: Buffer = Buffer.alloc(0);
  private noise = 0.004;
  private inSpeech = false;
  private runOfSpeech = 0;
  private runOfQuiet = 0;
  private speechFrames = 0;
  private frames: Buffer[] = [];
  private preRoll: Buffer[] = [];
  private lastLevel = 0;

  constructor(options: VadOptions = {}) {
    this.rate = options.sampleRate ?? MIC_SAMPLE_RATE;
    this.frameBytes = bytesFor(FRAME_MS, this.rate);
    this.endpointFrames = Math.max(1, Math.round((options.endpointMs ?? 700) / FRAME_MS));
    this.minSpeechMs = options.minSpeechMs ?? 160;
    this.defaultMinSpeechMs = this.minSpeechMs;
    this.minUtteranceMs = options.minUtteranceMs ?? 280;
    this.preRollFrames = Math.round((options.preRollMs ?? 300) / FRAME_MS);
    this.maxFrames = Math.round((options.maxUtteranceMs ?? 30_000) / FRAME_MS);
    this.minLevel = options.minLevel ?? 0.012;
    this.margin = options.margin ?? 3.2;
    this.bargeInThreshold = options.bargeInThreshold ?? 0.6;
    this.bargeInMinSpeechMs = options.bargeInMinSpeechMs ?? 300;
    this.bargeInMinLevel = options.bargeInMinLevel ?? 0.04;
  }

  /** Controls whether strict barge-in thresholds (probability > 0.6 and min 300ms continuous speech) apply. */
  setAgentSpeaking(speaking: boolean): void {
    this.isAgentSpeaking = speaking;
    this.minSpeechMs = speaking ? this.bargeInMinSpeechMs : this.defaultMinSpeechMs;
    this.runOfSpeech = 0;
  }

  get agentSpeaking(): boolean {
    return this.isAgentSpeaking;
  }

  computeProbability(level: number): number {
    if (level <= this.noise) return 0;
    const threshold = Math.max(this.minLevel, this.noise * this.margin);
    const span = Math.max(0.005, threshold * 1.5 - this.noise);
    return Math.max(0, Math.min(1, (level - this.noise) / span));
  }

  get probability(): number {
    return this.computeProbability(this.lastLevel);
  }

  /** How much quiet ends an utterance, changed while running (the page can ask for a snappier or a more patient one). */
  setEndpointMs(ms: number): void {
    this.endpointFrames = Math.max(1, Math.round(ms / FRAME_MS));
  }

  /** Whether a person is speaking right now (an utterance has started and not yet ended). */
  get speaking(): boolean {
    return this.inSpeech;
  }

  /** The level of the latest frame, 0..1, for a meter. */
  get level(): number {
    return this.lastLevel;
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
    this.inSpeech = false;
    this.runOfSpeech = this.runOfQuiet = this.speechFrames = 0;
    this.frames = [];
    this.preRoll = [];
  }

  /** Takes any amount of audio and returns what happened in it. */
  push(chunk: Buffer): VadEvent[] {
    const events: VadEvent[] = [];
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= this.frameBytes) {
      const frame = this.pending.subarray(0, this.frameBytes);
      this.pending = this.pending.subarray(this.frameBytes);
      this.frame(Buffer.from(frame), events);
    }
    return events;
  }

  private frame(frame: Buffer, events: VadEvent[]): void {
    const level = pcmRms(frame);
    this.lastLevel = level;
    const threshold = Math.max(this.minLevel, this.noise * this.margin);
    const prob = this.computeProbability(level);
    // Once speaking, the bar for staying in speech is lower: the tail of a word is quieter than its start.
    // When agent is speaking, enforce strict energy/probability threshold (> 0.6) and minimum level (bargeInMinLevel).
    const loud = this.isAgentSpeaking
      ? (this.inSpeech ? prob >= this.bargeInThreshold * 0.6 : prob >= this.bargeInThreshold) && level >= this.bargeInMinLevel
      : level > (this.inSpeech ? threshold * 0.6 : threshold);

    // The noise floor follows the quiet: slowly up (so speech is not learned as noise), quickly down
    if (!loud) this.noise = level > this.noise ? this.noise * 0.95 + level * 0.05 : this.noise * 0.7 + level * 0.3;

    if (!this.inSpeech) {
      this.preRoll.push(frame);
      if (this.preRoll.length > this.preRollFrames + Math.ceil(this.minSpeechMs / FRAME_MS)) this.preRoll.shift();
      this.runOfSpeech = loud ? this.runOfSpeech + 1 : 0;
      if (this.runOfSpeech * FRAME_MS >= this.minSpeechMs) {
        this.inSpeech = true;
        this.frames = [...this.preRoll];
        this.preRoll = [];
        this.speechFrames = this.runOfSpeech;
        this.runOfQuiet = 0;
        events.push({ type: 'speech_start' });
      }
      return;
    }

    this.frames.push(frame);
    if (loud) {
      this.speechFrames++;
      this.runOfQuiet = 0;
    } else {
      this.runOfQuiet++;
    }
    if (this.runOfQuiet >= this.endpointFrames || this.frames.length >= this.maxFrames) this.finish(events);
  }

  private finish(events: VadEvent[]): void {
    // The quiet that ended it is not part of what was said, but a little is kept so the last word is not clipped
    const keepQuiet = Math.min(this.runOfQuiet, Math.round(150 / FRAME_MS));
    const audio = Buffer.concat(this.frames.slice(0, this.frames.length - this.runOfQuiet + keepQuiet));
    const speechMs = this.speechFrames * FRAME_MS;
    this.inSpeech = false;
    this.runOfSpeech = this.runOfQuiet = this.speechFrames = 0;
    this.frames = [];
    events.push(speechMs >= this.minUtteranceMs && pcmMs(audio, this.rate) > 0 ? { type: 'speech_end', audio, speechMs } : { type: 'discard', reason: 'too_short' });
  }
}
