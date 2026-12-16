/**
 * NVIDIA NeMo Parakeet (STT) and Piper VITS (TTS) running in this process via `sherpa-onnx-node`, split out of `engines.ts` (which
 * chooses between this pair and every other engine) purely to keep that file under the repository's line budget - see it for the
 * `SttEngine`/`TtsEngine` contract these two implement and `PIPELINE_VOICE_STT=sherpa-nemo`/`PIPELINE_VOICE_TTS=sherpa-piper`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getHardwareProfile } from '../config/hardware.js';
import { MIC_SAMPLE_RATE } from './audio.js';
import type { SttEngine, SttResult, TtsEngine } from './engines.js';

export type SherpaOnnxProvider = 'cpu' | 'directml' | 'openvino';

const SUPPORTED_ONNX_PROVIDERS = new Set<SherpaOnnxProvider>(['cpu', 'directml', 'openvino']);

/**
 * Selects the ONNX Runtime execution provider for non-CUDA Intel/Windows hardware.
 * Defaults to `'cpu'` (fastest for int8 speech models without integrated-GPU shared-VRAM copies),
 * allows `'directml'` (DirectX 12) or `'openvino'` when configured, and coerces `'cuda'`/`'tensorrt'` back to `'cpu'`.
 */
export function resolveSherpaProvider(explicit?: string, env: NodeJS.ProcessEnv = process.env): SherpaOnnxProvider {
  const raw = (explicit ?? env.PIPELINE_VOICE_ONNX_PROVIDER ?? 'cpu').trim().toLowerCase();
  if (SUPPORTED_ONNX_PROVIDERS.has(raw as SherpaOnnxProvider)) return raw as SherpaOnnxProvider;
  return 'cpu';
}

/** Sizes ONNX speech worker threads to physical cores (4 on i7-1185G7) so hyperthreads do not contend for AVX2/VNNI units. */
export function resolveSherpaThreads(explicit?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (typeof explicit === 'number' && explicit >= 1) return Math.floor(explicit);
  const fromEnv = Number(env.PIPELINE_VOICE_ONNX_THREADS);
  if (Number.isInteger(fromEnv) && fromEnv >= 1) return Math.min(16, fromEnv);
  return getHardwareProfile().onnxThreads;
}

/** The slice of `sherpa-onnx-node` these two engines call (its own `.d.ts` types everything as `any`). */
export interface SherpaOnnxModule {
  OfflineRecognizer: new (config: unknown) => SherpaOfflineRecognizer;
  OfflineTts: new (config: unknown) => SherpaOfflineTts;
}
interface SherpaOfflineRecognizer {
  createStream(): { acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void };
  decode(stream: unknown): void;
  /** Runs on a native worker thread. `decode` does not: it holds the whole process, the microphone included, until it is done. */
  decodeAsync?(stream: unknown): Promise<unknown>;
  getResult(stream: unknown): { text?: string };
}
interface SherpaOfflineTts {
  generate(options: { text: string; sid?: number; speed?: number }): { samples: Float32Array; sampleRate: number } | undefined;
  /** Runs on a native worker thread (see `decodeAsync`). */
  generateAsync?(options: { text: string; sid?: number; speed?: number }): Promise<{ samples: Float32Array; sampleRate: number } | undefined>;
}

/** Not a dependency of this package in practice: installed (with its prebuilt native binary) by whoever asks for `sherpa-nemo`/`sherpa-piper`. */
const SHERPA_ONNX_MODULE = 'sherpa-onnx-node';
let loadSherpaOnnx: Promise<SherpaOnnxModule> | undefined;
const importSherpaOnnx = (): Promise<SherpaOnnxModule> => (loadSherpaOnnx ??= import(SHERPA_ONNX_MODULE).then((m: any) => m.default ?? m));

const int16ToFloat32 = (pcm: Buffer): Float32Array => {
  const samples = new Float32Array(Math.floor(pcm.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return samples;
};

/** The same symmetric scale `pcmFromWav`'s float reader uses (`audio.ts`), so a model's raw samples round-trip exactly. */
const float32ToInt16 = (samples: Float32Array): Buffer => {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32768))), i * 2);
  }
  return pcm;
};

export interface SherpaNemoSttOptions {
  /** Folder with `encoder(.int8).onnx`, `decoder(.int8).onnx`, `joiner(.int8).onnx` and `tokens.txt` - a sherpa-onnx NeMo Parakeet
   *  export (e.g. `sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8` from huggingface.co/csukuangfj). Default `PIPELINE_VOICE_STT_MODEL_DIR`. */
  modelDir: string;
  numThreads?: number;
  provider?: SherpaOnnxProvider | string;
  /** In place of the real package, for tests. */
  module?: SherpaOnnxModule;
}

/**
 * NVIDIA NeMo Parakeet TDT, an ONNX transducer, running in this process via `sherpa-onnx-node`: no server and no API key, a
 * folder of model files read once and kept warm in memory - int8-quantized and roughly Whisper-level accuracy at about 600ms
 * for a 7s utterance on a laptop CPU. There is no auto-download: point `modelDir` (or
 * `PIPELINE_VOICE_STT_MODEL_DIR`) at a folder fetched from huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8
 * (or any other sherpa-onnx NeMo transducer export).
 */
export class SherpaNemoStt implements SttEngine {
  readonly name: string;
  private recognizer?: SherpaOfflineRecognizer;
  private loading?: Promise<SherpaOfflineRecognizer>;
  private warmed = false;

  constructor(private readonly options: SherpaNemoSttOptions) {
    this.name = `sherpa-nemo:${basename(options.modelDir)}`;
  }

  private load(): Promise<SherpaOfflineRecognizer> {
    if (this.recognizer) return Promise.resolve(this.recognizer);
    return (this.loading ??= (async () => {
      const dir = this.options.modelDir;
      const named = (...names: string[]): string | undefined => names.map((n) => join(dir, n)).find((p) => existsSync(p));
      const encoder = named('encoder.int8.onnx', 'encoder.onnx');
      const decoder = named('decoder.int8.onnx', 'decoder.onnx');
      const joiner = named('joiner.int8.onnx', 'joiner.onnx');
      const tokens = join(dir, 'tokens.txt');
      if (!encoder || !decoder || !joiner || !existsSync(tokens)) throw new Error(`No NeMo Parakeet model found in ${dir} (expected encoder/decoder/joiner .onnx files and tokens.txt)`);
      const sherpa = this.options.module ?? (await importSherpaOnnx());
      const recognizer = new sherpa.OfflineRecognizer({
        modelConfig: {
          transducer: { encoder, decoder, joiner },
          tokens,
          modelType: 'nemo_transducer',
          numThreads: resolveSherpaThreads(this.options.numThreads),
          provider: resolveSherpaProvider(this.options.provider),
        },
      });
      this.recognizer = recognizer;
      return recognizer;
    })());
  }

  /** Loads the model and runs it once on half a second of silence: the first real decode otherwise pays for the allocations (seconds, on a laptop). */
  async warm(): Promise<void> {
    const recognizer = await this.load();
    if (this.warmed) return;
    this.warmed = true;
    try {
      await this.decode(recognizer, new Float32Array(MIC_SAMPLE_RATE / 2));
    } catch {
      // The first real utterance will say what is wrong
    }
  }

  private async decode(recognizer: SherpaOfflineRecognizer, samples: Float32Array): Promise<string> {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples, sampleRate: MIC_SAMPLE_RATE });
    // Off the main thread when the addon can: the microphone, the socket and the voice all share it
    if (recognizer.decodeAsync) await recognizer.decodeAsync(stream);
    else recognizer.decode(stream);
    return String(recognizer.getResult(stream).text ?? '').trim();
  }

  async transcribe(pcm: Buffer, signal?: AbortSignal): Promise<SttResult> {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const recognizer = await this.load();
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const samples = int16ToFloat32(pcm);
    if (samples.length === 0) return { text: '' };
    const text = await this.decode(recognizer, samples);
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    return { text };
  }

  async close(): Promise<void> {
    this.recognizer = undefined;
    this.loading = undefined;
  }
}

export interface SherpaPiperTtsOptions {
  /** Folder with a Piper VITS `.onnx` model (plus its `.onnx.json` config, `tokens.txt` and usually `espeak-ng-data/`) - a
   *  sherpa-onnx Piper export (e.g. `vits-piper-en_US-amy-medium` from huggingface.co/csukuangfj). Default `PIPELINE_VOICE_TTS_MODEL_DIR`. */
  modelDir: string;
  speed?: number;
  numThreads?: number;
  provider?: SherpaOnnxProvider | string;
  /** In place of the real package, for tests. */
  module?: SherpaOnnxModule;
}

/**
 * Piper VITS running in this process via `sherpa-onnx-node`: no server, a model read once and kept warm in memory - fast to
 * first audio (roughly 140-280ms) at a small model size, Piper's usual trade for a less expressive voice. There is no
 * auto-download: point `modelDir` (or `PIPELINE_VOICE_TTS_MODEL_DIR`) at a Piper voice folder fetched from
 * huggingface.co/csukuangfj or rhasspy/piper-voices (e.g. `vits-piper-en_US-amy-medium`).
 */
export class SherpaPiperTts implements TtsEngine {
  readonly name: string;
  readonly sampleRate: number;
  private readonly modelPath: string;
  private readonly tokensPath: string;
  private readonly dataDir: string;
  private tts?: SherpaOfflineTts;
  private loading?: Promise<SherpaOfflineTts>;
  private warmed = false;

  constructor(private readonly options: SherpaPiperTtsOptions) {
    const dir = options.modelDir;
    const onnxFile = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('.onnx')) : undefined;
    if (!onnxFile) throw new Error(`No Piper .onnx model found in ${dir}`);
    this.modelPath = join(dir, onnxFile);
    this.tokensPath = join(dir, 'tokens.txt');
    const espeakDir = join(dir, 'espeak-ng-data');
    this.dataDir = existsSync(espeakDir) ? espeakDir : '';
    this.name = `sherpa-piper:${basename(dir)}`;
    let sampleRate = 22_050;
    try {
      const config = JSON.parse(readFileSync(`${this.modelPath}.json`, 'utf8')) as { audio?: { sample_rate?: number } };
      if (typeof config.audio?.sample_rate === 'number') sampleRate = config.audio.sample_rate;
    } catch {
      // No (or unreadable) config file: Piper's usual rate is close enough until a real voice says otherwise
    }
    this.sampleRate = sampleRate;
  }

  private load(): Promise<SherpaOfflineTts> {
    if (this.tts) return Promise.resolve(this.tts);
    return (this.loading ??= (async () => {
      const sherpa = this.options.module ?? (await importSherpaOnnx());
      const tts = new sherpa.OfflineTts({
        model: {
          vits: { model: this.modelPath, tokens: this.tokensPath, dataDir: this.dataDir, noiseScale: 0.667, noiseScaleW: 0.8, lengthScale: 1.0 },
          numThreads: resolveSherpaThreads(this.options.numThreads),
          provider: resolveSherpaProvider(this.options.provider),
        },
      });
      this.tts = tts;
      return tts;
    })());
  }

  /** Loads the voice and says one word with it, unheard, so the first sentence people hear is not the one that pays for the model's first run. */
  async warm(): Promise<void> {
    await this.load();
    if (this.warmed) return;
    this.warmed = true;
    try {
      await this.synthesize('Ready.');
    } catch {
      // The first real sentence will say what is wrong
    }
  }

  async synthesize(text: string, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const trimmed = text.trim();
    if (!trimmed) return Buffer.alloc(0);
    const tts = await this.load();
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const request = { text: trimmed, sid: 0, speed: this.options.speed ?? 1 };
    // Off the main thread when the addon can: a blocking `generate` stops the microphone being heard for as long as the sentence takes
    const generated = tts.generateAsync ? await tts.generateAsync(request) : tts.generate(request);
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    if (!generated?.samples?.length) return Buffer.alloc(0);
    return float32ToInt16(generated.samples);
  }

  stop(): void {}

  async close(): Promise<void> {
    this.tts = undefined;
    this.loading = undefined;
  }
}

/** `PIPELINE_VOICE_STT=sherpa-nemo`'s engine, or why there is none: there is no auto-download, so `PIPELINE_VOICE_STT_MODEL_DIR` must be set by hand. */
export function sherpaNemoStt(env: NodeJS.ProcessEnv): { stt?: SttEngine; problem?: string } {
  const modelDir = env.PIPELINE_VOICE_STT_MODEL_DIR?.trim();
  if (!modelDir) return { problem: 'PIPELINE_VOICE_STT=sherpa-nemo needs PIPELINE_VOICE_STT_MODEL_DIR pointed at a sherpa-onnx NeMo Parakeet model folder' };
  return { stt: new SherpaNemoStt({ modelDir, numThreads: resolveSherpaThreads(undefined, env), provider: resolveSherpaProvider(undefined, env) }) };
}

/** `PIPELINE_VOICE_TTS=sherpa-piper`'s engine, or why there is none: there is no auto-download, so `PIPELINE_VOICE_TTS_MODEL_DIR` must be set by hand. */
export function sherpaPiperTts(env: NodeJS.ProcessEnv): { tts?: TtsEngine; problem?: string } {
  const modelDir = env.PIPELINE_VOICE_TTS_MODEL_DIR?.trim();
  if (!modelDir) return { problem: 'PIPELINE_VOICE_TTS=sherpa-piper needs PIPELINE_VOICE_TTS_MODEL_DIR pointed at a sherpa-onnx Piper voice folder' };
  return { tts: new SherpaPiperTts({ modelDir, numThreads: resolveSherpaThreads(undefined, env), provider: resolveSherpaProvider(undefined, env) }) };
}
