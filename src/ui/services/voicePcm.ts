/**
 * Audio conversion for the voice channel, in the page. A microphone delivers 32-bit floats at the sound card's rate (44.1 or 48 kHz); the
 * server wants 16-bit integers at 16 kHz, and sends back 16-bit integers at the voice's rate. Plain functions, so they can be tested
 * without a browser.
 */

export const MIC_RATE = 16_000;

/** Float samples (-1..1) to 16-bit little-endian integers. */
export function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

/** 16-bit little-endian PCM bytes to float samples (-1..1). */
export function pcm16ToFloat(bytes: ArrayBuffer): Float32Array {
  const view = new DataView(bytes);
  const out = new Float32Array(Math.floor(bytes.byteLength / 2));
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/**
 * Brings a stream of audio at `fromRate` down to 16 kHz by averaging the input samples that fall in each output sample (which also
 * filters what a plain pick-every-nth would fold back into the voice). Blocks of any size go in; the samples that are ready come out,
 * and the remainder waits for the next block.
 */
export class Downsampler {
  private readonly ratio: number;
  private carry: number[] = [];
  /** How far into the input, in samples, the next output sample starts (fractional, kept between blocks). */
  private position = 0;

  constructor(
    fromRate: number,
    private readonly toRate = MIC_RATE
  ) {
    this.ratio = fromRate / toRate;
  }

  push(block: Float32Array): Int16Array {
    for (let i = 0; i < block.length; i++) this.carry.push(block[i]);
    const out: number[] = [];
    // An output sample needs all the input up to the end of its span
    while (this.position + this.ratio <= this.carry.length) {
      const start = this.position;
      const end = start + this.ratio;
      let sum = 0;
      let weight = 0;
      for (let i = Math.floor(start); i < Math.ceil(end); i++) {
        const w = Math.min(i + 1, end) - Math.max(i, start);
        sum += this.carry[i] * w;
        weight += w;
      }
      out.push(weight > 0 ? sum / weight : 0);
      this.position = end;
    }
    const used = Math.floor(this.position);
    if (used > 0) {
      this.carry = this.carry.slice(used);
      this.position -= used;
    }
    return floatToPcm16(Float32Array.from(out));
  }

  reset(): void {
    this.carry = [];
    this.position = 0;
  }
}

/** Microphone level, 0..1, of a block of float samples. */
export function level(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/** How loud the voice stays while a person may be speaking over it: audible enough to carry on from, quiet enough to talk across. */
const DUCKED_GAIN = 0.12;

/**
 * PCM audio player that schedules raw PCM chunks in Web Audio and supports instant playback flush.
 */
export class PcmPlayer {
  private context?: AudioContext;
  private queuedSources: AudioBufferSourceNode[] = [];
  private queuedChunks: ArrayBuffer[] = [];
  private playAt = 0;
  private speechRate: number;
  /** Everything played goes through this, so the whole voice can be turned down at once while a person speaks over it. */
  private gain?: GainNode;

  constructor(context?: AudioContext, speechRate = 22_050) {
    this.context = context;
    this.speechRate = speechRate;
  }

  setContext(context: AudioContext): void {
    this.context = context;
  }

  setSpeechRate(rate: number): void {
    this.speechRate = rate;
  }

  get queuedCount(): number {
    return this.queuedChunks.length;
  }

  get activeCount(): number {
    return this.queuedSources.length;
  }

  play(bytes: ArrayBuffer): void {
    const context = this.context;
    if (!context || bytes.byteLength < 2) return;
    if (context.state === 'suspended') {
      void context.resume();
    }
    this.queuedChunks.push(bytes);
    const samples = pcm16ToFloat(bytes);
    const buffer = context.createBuffer(1, samples.length, this.speechRate);
    buffer.copyToChannel(Float32Array.from(samples), 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output(context));
    // Back to back, with a little lead on the first so the start is not clipped
    this.playAt = Math.max(this.playAt, context.currentTime + 0.04);
    source.start(this.playAt);
    this.playAt += buffer.duration;
    this.queuedSources.push(source);
    source.onended = () => {
      this.queuedSources = this.queuedSources.filter((s) => s !== source);
      const idx = this.queuedChunks.indexOf(bytes);
      if (idx !== -1) this.queuedChunks.splice(idx, 1);
    };
  }

  private output(context: AudioContext): AudioNode {
    if (!this.gain && typeof context.createGain === 'function') {
      this.gain = context.createGain();
      this.gain.connect(context.destination);
    }
    return this.gain ?? context.destination;
  }

  /**
   * A person started speaking over the voice: it goes quiet within a few milliseconds but keeps its place, so if it was only a cough it
   * carries on from where it is (and is not heard to start again). `false` brings it back.
   */
  duck(on: boolean): void {
    const context = this.context;
    if (!context || !this.gain) return;
    try {
      this.gain.gain.cancelScheduledValues(context.currentTime);
      this.gain.gain.setTargetAtTime(on ? DUCKED_GAIN : 1, context.currentTime, on ? 0.02 : 0.08);
    } catch {
      // A context that is closing has nothing left to turn down
    }
  }

  /**
   * When an interruption occurs, immediately suspends the AudioContext,
   * clears the internal array of queued PCM chunks and active sources, and resumes
   * the context with a clean slate.
   */
  async abortPlayback(): Promise<void> {
    const context = this.context;
    // Whatever is said next is not said quietly because the last thing was cut off while turned down
    try {
      this.gain?.gain.cancelScheduledValues(0);
      if (this.gain) this.gain.gain.value = 1;
    } catch {
      // Closing
    }
    if (context && context.state !== 'closed') {
      try {
        await context.suspend();
      } catch {
        // AudioContext might already be suspended or closed
      }
    }
    for (const source of this.queuedSources) {
      try {
        source.stop();
        source.disconnect();
      } catch {
        // Source already ended or stopped
      }
    }
    this.queuedSources = [];
    this.queuedChunks = [];
    this.playAt = 0;
    if (context && context.state !== 'closed') {
      try {
        await context.resume();
      } catch {
        // Ignore resume error
      }
    }
  }

  silence(): void {
    void this.abortPlayback();
  }

  close(): void {
    void this.abortPlayback();
    try {
      void this.context?.close();
    } catch {
      // Ignore close error
    }
    this.context = undefined;
  }
}

