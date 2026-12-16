/**
 * Raw audio helpers. Everything on the voice channel is 16-bit signed little-endian mono PCM: 16 kHz from the microphone, and the speech
 * engine's own rate (announced to the page) coming back.
 */

export const MIC_SAMPLE_RATE = 16_000;
const BYTES_PER_SAMPLE = 2;

/** The length of PCM16 audio in milliseconds. */
export const pcmMs = (pcm: Buffer | number, rate = MIC_SAMPLE_RATE): number => ((typeof pcm === 'number' ? pcm : pcm.length) / BYTES_PER_SAMPLE / rate) * 1000;

/** The number of bytes of PCM16 audio lasting `ms`. */
export const bytesFor = (ms: number, rate = MIC_SAMPLE_RATE): number => Math.round((ms / 1000) * rate) * BYTES_PER_SAMPLE;

/** Root-mean-square level of PCM16 audio, 0 (silence) to 1 (full scale). */
export function pcmRms(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = pcm.readInt16LE(i * BYTES_PER_SAMPLE) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

/** PCM16 audio as a WAV file, which is what the speech recognizer reads. */
export function wavFromPcm(pcm: Buffer, rate = MIC_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * A sample at byte `offset` of `data`, as a number on the int16 scale - whatever `format`/`bits` turn out to be. `undefined`
 * when that combination is not one we read. Format 3 is IEEE float (what `kokoro-js`'s `toWav()` writes, among others),
 * sample values nominally -1..1; a few can run slightly past that from processing, so they are clamped before scaling.
 */
function wavSampleReader(format: number, bits: number): ((data: Buffer, offset: number) => number) | undefined {
  if (format === 1 && bits === 16) return (data, offset) => data.readInt16LE(offset);
  if (format === 3 && bits === 32) return (data, offset) => Math.max(-1, Math.min(1, data.readFloatLE(offset))) * 32768;
  if (format === 3 && bits === 64) return (data, offset) => Math.max(-1, Math.min(1, data.readDoubleLE(offset))) * 32768;
  return undefined;
}

/** The PCM16 mono samples and rate of a WAV file (stereo is mixed down, float samples are scaled). Throws on anything else. */
export function pcmFromWav(wav: Buffer): { pcm: Buffer; rate: number } {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Not a WAV file');
  let offset = 12;
  let rate = 0;
  let channels = 1;
  let bits = 16;
  let format = 1;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      format = wav.readUInt16LE(body);
      channels = wav.readUInt16LE(body + 2);
      rate = wav.readUInt32LE(body + 4);
      bits = wav.readUInt16LE(body + 14);
      // WAVE_FORMAT_EXTENSIBLE (0xFFFE): the real format is in the sub-format GUID that follows the usual fields.
      if (format === 0xfffe && size >= 24) format = wav.readUInt16LE(body + 24);
    } else if (id === 'data') {
      const end = Math.min(wav.length, body + size);
      const data = wav.subarray(body, end);
      // PCM16 mono is already exactly the shape wanted: no conversion, no copy.
      if (format === 1 && bits === 16 && channels === 1) return { pcm: Buffer.from(data), rate };
      const readSample = wavSampleReader(format, bits);
      if (!readSample) throw new Error(`Only 16-bit integer or 32/64-bit float WAV is supported (format ${format}, ${bits} bits)`);
      const bytesPerSample = bits / 8;
      const frames = Math.floor(data.length / (bytesPerSample * channels));
      const mono = Buffer.alloc(frames * BYTES_PER_SAMPLE);
      for (let f = 0; f < frames; f++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) sum += readSample(data, (f * channels + c) * bytesPerSample);
        mono.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / channels))), f * BYTES_PER_SAMPLE);
      }
      return { pcm: mono, rate };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('No audio data in the WAV file');
}

/** Linear-interpolation resampling of PCM16 mono audio. Good enough for speech going to a recognizer. */
export function resamplePcm(pcm: Buffer, from: number, to: number): Buffer {
  if (from === to || pcm.length < BYTES_PER_SAMPLE) return pcm;
  const inSamples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
  const outSamples = Math.max(1, Math.round((inSamples * to) / from));
  const out = Buffer.alloc(outSamples * BYTES_PER_SAMPLE);
  const ratio = from / to;
  for (let i = 0; i < outSamples; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const fraction = position - index;
    const a = pcm.readInt16LE(Math.min(index, inSamples - 1) * BYTES_PER_SAMPLE);
    const b = pcm.readInt16LE(Math.min(index + 1, inSamples - 1) * BYTES_PER_SAMPLE);
    out.writeInt16LE(Math.round(a + (b - a) * fraction), i * BYTES_PER_SAMPLE);
  }
  return out;
}

export const PIPER_SAMPLE_RATE_24K = 24_000;
export const PIPER_SAMPLE_RATE_22K = 22_050;

/**
 * Iteratively yields fixed-size chunks of PCM16 mono audio (e.g. 16KB/24KB)
 * for smooth bounded playback streaming.
 */
export function* iteratePcmChunks(
  pcm: Buffer,
  chunkBytes = 16 * 1024
): Generator<Buffer, void, unknown> {
  for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
    yield pcm.subarray(offset, Math.min(offset + chunkBytes, pcm.length));
  }
}

/**
 * Asynchronously consumes an async stream of PCM audio chunks with abort awareness.
 */
export async function consumePcmStream(
  source: AsyncIterable<Buffer>,
  onChunk: (chunk: Buffer) => Promise<void> | void,
  signal?: AbortSignal
): Promise<void> {
  for await (const chunk of source) {
    if (signal?.aborted) break;
    await onChunk(chunk);
  }
}
