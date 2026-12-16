/**
 * The speech engines behind the voice channel: something that turns audio into text (STT) and something that turns text into audio
 * (TTS). Each is an interface with more than one implementation, so a better engine can be dropped in without touching the session:
 *
 *   STT  `sapi`          the recognizer that comes with Windows, offline, ~0.3 s per utterance, modest accuracy
 *        `http`          any server with the OpenAI transcription API (whisper.cpp's server, faster-whisper-server, LM Studio...)
 *        `ws`            `local_stt_ws.ts`'s endpoint on this same server (or anything else speaking its small WebSocket protocol) - a
 *                         `PIPELINE_VOICE_STT_URL` starting `ws://`/`wss://` instead of `http://` picks this one; everything else is as `http`
 *        `sherpa-nemo`   NeMo Parakeet TDT (`sherpa.ts`) loaded straight into this process, no server to run
 *   TTS  `sapi`          the voices that come with Windows, offline, ~50-200 ms per sentence
 *        `http`          any server with the OpenAI speech API (Kokoro-FastAPI, Piper behind an adapter...), raw PCM back
 *        `sherpa-piper`  Piper VITS (`sherpa.ts`) loaded straight into this process, no server to run
 *
 * Audio is private. It is only ever sent to a server on this machine; an address anywhere else is refused unless
 * `PIPELINE_VOICE_ALLOW_REMOTE=1` says that is wanted (and then it is the operator's decision, never a default).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { MIC_SAMPLE_RATE, wavFromPcm } from './audio.js';
import { DEFAULT_LOCAL_STT_URL } from './local_stt_ws.js';
import { sherpaNemoStt, sherpaPiperTts } from './sherpa.js';

export interface SttResult {
  text: string;
  /** 0..1 when the engine says (the Windows recognizer does). */
  confidence?: number;
}

export interface SttEngine {
  readonly name: string;
  /** Starts the engine ahead of the first utterance (the Windows recognizer takes a few seconds to load). */
  warm(): Promise<void>;
  /** Whether the engine can be used right now (a server may not be running). Absent: always. */
  available?(): Promise<boolean>;
  /** Text of 16 kHz mono PCM16 speech. */
  transcribe(pcm: Buffer, signal?: AbortSignal, onPartial?: (partial: SttResult) => void): Promise<SttResult>;
  close(): Promise<void>;
}

export interface TtsEngine {
  readonly name: string;
  /** The sample rate of the audio `synthesize` returns, known once it is warm. */
  readonly sampleRate: number;
  warm(): Promise<void>;
  /** PCM16 mono speech for `text`. */
  synthesize(text: string, signal?: AbortSignal): Promise<Buffer>;
  /** Halts ongoing synthesis and discards pending generation. */
  stop?(): Promise<void> | void;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// A long-lived PowerShell process that speaks JSON lines
// ---------------------------------------------------------------------------------------------------------------------------------

const SCRIPTS = fileURLToPath(new URL('../../../scripts/voice/', import.meta.url));

/** JSON that survives a console code page: everything outside ASCII is written as an escape. */
const asciiJson = (value: unknown): string => JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

interface HostMessage {
  ready?: boolean;
  id?: number;
  partial?: boolean;
  error?: string;
  [key: string]: unknown;
}

/**
 * Runs `script` once and talks to it for as long as the server runs: a request is a line of JSON with an `id`, the answer is a line of
 * JSON with the same one. Requests are answered one at a time (the speech engines are not re-entrant). A process that dies is started
 * again by the next request. It is shut down after `idleMs` without one, so a voice channel nobody uses holds no memory.
 */
export class PowerShellHost {
  private child?: ChildProcessWithoutNullStreams;
  private starting?: Promise<HostMessage>;
  private info: HostMessage = {};
  private readonly waiting = new Map<number, { resolve: (m: HostMessage) => void; reject: (e: Error) => void; onPartial?: (m: HostMessage) => void }>();
  private chain: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private idle?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly script: string,
    private readonly args: string[] = [],
    private readonly options: { startTimeoutMs?: number; requestTimeoutMs?: number; idleMs?: number } = {}
  ) {}

  /** What the script said when it was ready. */
  get ready(): HostMessage {
    return this.info;
  }

  start(): Promise<HostMessage> {
    if (this.child && !this.child.killed && this.starting) return this.starting;
    this.starting = new Promise<HostMessage>((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(SCRIPTS, this.script), ...this.args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      const timer = setTimeout(() => {
        reject(new Error(`${this.script} did not start within ${this.options.startTimeoutMs ?? 60_000} ms`));
        child.kill();
      }, this.options.startTimeoutMs ?? 60_000);
      child.stdout.setEncoding('utf8');
      createInterface({ input: child.stdout }).on('line', (line) => {
        let message: HostMessage;
        try {
          message = JSON.parse(line);
        } catch {
          return; // a warning or banner, not an answer
        }
        if (message.ready !== undefined) {
          clearTimeout(timer);
          if (message.ready) {
            this.info = message;
            resolve(message);
          } else {
            reject(new Error(String(message.error ?? `${this.script} could not start`)));
          }
        } else if (typeof message.id === 'number') {
          const pending = this.waiting.get(message.id);
          if (!pending) return;
          if (message.partial) {
            pending.onPartial?.(message);
            return;
          }
          this.waiting.delete(message.id);
          if (message.error) pending.reject(new Error(String(message.error)));
          else pending.resolve(message);
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', () => {
        clearTimeout(timer);
        for (const pending of this.waiting.values()) pending.reject(new Error(`${this.script} stopped`));
        this.waiting.clear();
        if (this.child === child) {
          this.child = undefined;
          this.starting = undefined;
        }
        reject(new Error(`${this.script} stopped before it was ready`));
      });
      child.stdin.on('error', () => undefined);
    });
    // A failed start must not be an unhandled rejection; the caller that awaits it sees the error
    this.starting.catch(() => undefined);
    return this.starting;
  }

  /** Sends one request and waits for its answer. */
  request<T extends HostMessage = HostMessage>(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    onPartial?: (msg: HostMessage) => void
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      await this.start();
      this.touch();
      const id = this.nextId++;
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiting.delete(id);
          reject(new Error(`${this.script} did not answer within ${this.options.requestTimeoutMs ?? 45_000} ms`));
        }, this.options.requestTimeoutMs ?? 45_000);
        const onAbort = () => {
          clearTimeout(timer);
          this.waiting.delete(id);
          reject(signal?.reason ?? new Error('aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiting.set(id, {
          resolve: (m) => (clearTimeout(timer), signal?.removeEventListener('abort', onAbort), resolve(m as T)),
          reject: (e) => (clearTimeout(timer), signal?.removeEventListener('abort', onAbort), reject(e)),
          onPartial,
        });
        this.child?.stdin.write(`${asciiJson({ id, ...body })}\n`);
      });
    };
    // One at a time; a failed request does not stop the ones behind it
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    const idleMs = this.options.idleMs ?? 10 * 60_000;
    if (idleMs <= 0) return;
    this.idle = setTimeout(() => void this.close(), idleMs);
    this.idle.unref?.();
  }

  stop(): void {
    for (const pending of this.waiting.values()) {
      pending.reject(Object.assign(new Error(`${this.script} stopped`), { name: 'AbortError' }));
    }
    this.waiting.clear();
    const child = this.child;
    if (child && !child.killed) {
      try {
        child.stdin.write(`${asciiJson({ action: 'interrupt' })}\n`);
      } catch {
        // stdin may be closed
      }
      try {
        child.kill();
      } catch {
        // already killed
      }
      this.child = undefined;
      this.starting = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.idle) clearTimeout(this.idle);
    this.idle = undefined;
    const child = this.child;
    this.child = undefined;
    this.starting = undefined;
    if (child && !child.killed) {
      child.stdin.end();
      child.kill();
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Windows speech
// ---------------------------------------------------------------------------------------------------------------------------------

export class SapiStt implements SttEngine {
  readonly name = 'windows-speech';
  private readonly host: PowerShellHost;

  constructor(culture = 'en-US') {
    this.host = new PowerShellHost('sapi-stt.ps1', [culture], { startTimeoutMs: 90_000, requestTimeoutMs: 60_000 });
  }

  async warm(): Promise<void> {
    await this.host.start();
  }

  async transcribe(pcm: Buffer, signal?: AbortSignal, onPartial?: (partial: SttResult) => void): Promise<SttResult> {
    // The recognizer reads files: the utterance is written for the moment it takes, in a folder of its own, and deleted
    const dir = join(tmpdir(), 'seraph-voice');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${randomUUID()}.wav`);
    await writeFile(path, wavFromPcm(pcm, MIC_SAMPLE_RATE));
    try {
      const answer = await this.host.request<HostMessage & { text?: string; confidence?: number }>(
        { path },
        signal,
        onPartial
          ? (msg) => {
              const text = String(msg.text ?? '').trim();
              if (text) onPartial({ text, ...(typeof msg.confidence === 'number' && { confidence: msg.confidence }) });
            }
          : undefined,
      );
      return { text: String(answer.text ?? '').trim(), ...(typeof answer.confidence === 'number' && { confidence: answer.confidence }) };
    } finally {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  close(): Promise<void> {
    return this.host.close();
  }
}

export class SapiTts implements TtsEngine {
  readonly name = 'windows-speech';
  sampleRate: number;
  private readonly host: PowerShellHost;

  constructor(private readonly options: { voice?: string; speed?: number; sampleRate?: number } = {}) {
    this.sampleRate = options.sampleRate ?? 22_050;
    this.host = new PowerShellHost('sapi-tts.ps1', [options.voice ?? '', String(this.sampleRate)], { startTimeoutMs: 60_000, requestTimeoutMs: 30_000 });
  }

  async warm(): Promise<void> {
    await this.host.start();
  }

  stop(): void {
    this.host.stop();
  }

  async synthesize(text: string, signal?: AbortSignal): Promise<Buffer> {
    const answer = await this.host.request<HostMessage & { pcm?: string; rate?: number }>({ text, speed: this.options.speed ?? 0 }, signal);
    if (typeof answer.rate === 'number') this.sampleRate = answer.rate;
    return Buffer.from(String(answer.pcm ?? ''), 'base64');
  }

  close(): Promise<void> {
    return this.host.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Servers with the OpenAI audio API
// ---------------------------------------------------------------------------------------------------------------------------------

const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;

/** Throws unless audio may be sent to `url`: this machine only, unless `PIPELINE_VOICE_ALLOW_REMOTE=1`. */
export function assertAudioStaysHome(url: string, env: NodeJS.ProcessEnv = process.env): URL {
  const parsed = new URL(url);
  if (!/^(https?|wss?):$/.test(parsed.protocol)) throw new Error(`${url}: only http(s) or ws(s) addresses are supported`);
  if (!LOCAL_HOST.test(parsed.hostname) && !/^(1|on|true|yes)$/i.test(env.PIPELINE_VOICE_ALLOW_REMOTE?.trim() ?? '')) {
    throw new Error(`Refusing to send your voice to ${parsed.hostname}: audio stays on this machine unless PIPELINE_VOICE_ALLOW_REMOTE=1 says otherwise`);
  }
  return parsed;
}

export interface HttpSttOptions {
  baseUrl: string;
  model?: string;
  apiKey?: string;
  language?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

/** `POST {baseUrl}/audio/transcriptions` with the utterance as a WAV file, as the OpenAI API (and the local servers that copy it) does. */
export class HttpStt implements SttEngine {
  readonly name: string;
  private readonly endpoint: string;
  private readonly send: typeof fetch;

  constructor(private readonly options: HttpSttOptions) {
    const url = assertAudioStaysHome(options.baseUrl, options.env);
    this.endpoint = `${url.toString().replace(/\/+$/, '')}/audio/transcriptions`;
    this.name = `http:${url.host}`;
    this.send = options.fetch ?? fetch;
  }

  async warm(): Promise<void> {}

  /** Whether the server answers (its model list is the health check). Quick: a server on this machine answers at once or not at all. */
  async available(): Promise<boolean> {
    try {
      const res = await this.send(this.endpoint.replace(/\/audio\/transcriptions$/, '/models'), { signal: AbortSignal.timeout(500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async transcribe(pcm: Buffer, signal?: AbortSignal): Promise<SttResult> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wavFromPcm(pcm, MIC_SAMPLE_RATE))], { type: 'audio/wav' }), 'utterance.wav');
    form.append('model', this.options.model ?? 'whisper-1');
    form.append('response_format', 'json');
    if (this.options.language) form.append('language', this.options.language);
    const res = await this.send(this.endpoint, {
      method: 'POST',
      headers: this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {},
      body: form,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`The transcription server answered HTTP ${res.status}`);
    const body = (await res.json()) as { text?: string };
    return { text: String(body.text ?? '').trim() };
  }

  async close(): Promise<void> {}
}

export interface WsSttOptions {
  /** `ws://host:port/path` (or `wss://`) of `local_stt_ws.ts`'s endpoint, or anything else speaking its protocol. */
  baseUrl: string;
  language?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Talks to `local_stt_ws.ts`'s endpoint (or a compatible server): a long-lived WebSocket in place of a per-utterance HTTP request,
 * reconnected on demand when it drops. One request is on the wire at a time per connection; a second call while one is outstanding
 * waits for it, the same way `PowerShellHost.request` serializes against a single child process. By default this is the main API
 * server itself (`DEFAULT_LOCAL_STT_URL`, same host and port as everything else) - there is no second process or port to run.
 */
export class WsStt implements SttEngine {
  readonly name: string;
  private readonly url: string;
  private socket?: WebSocket;
  private connecting?: Promise<WebSocket>;
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: WsSttOptions) {
    const url = assertAudioStaysHome(options.baseUrl, options.env);
    this.url = url.toString();
    this.name = `ws:${url.host}`;
  }

  async warm(): Promise<void> {
    await this.connect();
  }

  /** Whether the server is reachable at all: opening (and dropping) a connection is itself the check. */
  async available(): Promise<boolean> {
    try {
      await Promise.race([this.connect(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 500))]);
      return true;
    } catch {
      return false;
    }
  }

  private connect(): Promise<WebSocket> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(this.url);
      const onOpen = () => {
        socket.off('error', onError);
        this.socket = socket;
        resolve(socket);
      };
      const onError = (err: Error) => {
        socket.off('open', onOpen);
        reject(err);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.on('close', () => {
        if (this.socket === socket) this.socket = undefined;
      });
    });
    this.connecting.catch(() => undefined).finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  async transcribe(pcm: Buffer, signal?: AbortSignal): Promise<SttResult> {
    const run = async (): Promise<SttResult> => {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      const socket = await this.connect();
      const id = this.nextId++;
      return await new Promise<SttResult>((resolve, reject) => {
        const timeoutMs = 60_000;
        const timer = setTimeout(() => {
          socket.off('message', onMessage);
          reject(new Error(`${this.url} did not answer within ${timeoutMs} ms`));
        }, timeoutMs);
        const onAbort = () => {
          clearTimeout(timer);
          socket.off('message', onMessage);
          reject(signal?.reason ?? new Error('aborted'));
        };
        const onMessage = (data: Buffer, isBinary: boolean) => {
          if (isBinary) return;
          let message: { id?: number; text?: string; error?: string };
          try {
            message = JSON.parse(data.toString('utf8'));
          } catch {
            return;
          }
          if (message.id !== id) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          socket.off('message', onMessage);
          if (message.error) reject(new Error(message.error));
          else resolve({ text: String(message.text ?? '').trim() });
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        socket.on('message', onMessage);
        socket.send(JSON.stringify({ id, language: this.options.language }));
        socket.send(pcm);
      });
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }

  async close(): Promise<void> {
    this.socket?.close();
    this.socket = undefined;
  }
}

export interface HttpTtsOptions {
  baseUrl: string;
  model?: string;
  voice?: string;
  apiKey?: string;
  /** The sample rate of the raw PCM the server returns (OpenAI's is 24000). */
  sampleRate?: number;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

/** `POST {baseUrl}/audio/speech` asking for raw PCM16, as the OpenAI API does. */
export class HttpTts implements TtsEngine {
  readonly name: string;
  readonly sampleRate: number;
  private readonly endpoint: string;
  private readonly send: typeof fetch;
  private readonly activeControllers = new Set<AbortController>();

  constructor(private readonly options: HttpTtsOptions) {
    const url = assertAudioStaysHome(options.baseUrl, options.env);
    this.endpoint = `${url.toString().replace(/\/+$/, '')}/audio/speech`;
    this.name = `http:${url.host}`;
    this.sampleRate = options.sampleRate ?? 24_000;
    this.send = options.fetch ?? fetch;
  }

  async warm(): Promise<void> {}

  /** Aborts any ongoing fetch request immediately. */
  stop(): void {
    for (const controller of this.activeControllers) {
      try {
        controller.abort();
      } catch {
        // already aborted
      }
    }
    this.activeControllers.clear();
  }

  async synthesize(text: string, signal?: AbortSignal): Promise<Buffer> {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const combinedSignal = signal
      ? AbortSignal.any([signal, controller.signal, AbortSignal.timeout(30_000)])
      : AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    try {
      const res = await this.send(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.options.apiKey && { authorization: `Bearer ${this.options.apiKey}` }) },
        body: JSON.stringify({ model: this.options.model ?? 'tts-1', input: text, voice: this.options.voice ?? 'alloy', response_format: 'pcm' }),
        signal: combinedSignal,
      });
      if (!res.ok) throw new Error(`The speech server answered HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } finally {
      this.activeControllers.delete(controller);
    }
  }

  async close(): Promise<void> {
    this.stop();
  }
}

/** `HttpStt` for an `http(s)://` server, `WsStt` for a `ws(s)://` one - both read the same env settings. */
function networkStt(url: string, model: string | undefined, env: NodeJS.ProcessEnv): SttEngine {
  // PIPELINE_VOICE_LANGUAGE is a locale tag for the Windows recognizer ("en-US"); whisper.cpp wants the bare ISO 639-1 code ("en").
  const whisperLanguage = env.PIPELINE_VOICE_LANGUAGE?.trim().split('-')[0].toLowerCase() || undefined;
  return /^wss?:/i.test(url)
    ? new WsStt({ baseUrl: url, language: whisperLanguage, env })
    : new HttpStt({ baseUrl: url, model, apiKey: env.WHISPER_API_KEY?.trim() || undefined, env });
}

/**
 * The first of several recognizers that can be used, looked at again every `recheckMs`: a better one (a Whisper server) is used while
 * it is running, and the one that is always there (the Windows recognizer) when it is not or when it fails on an utterance.
 */
export class FallbackStt implements SttEngine {
  private active: SttEngine;
  private checkedAt = 0;

  constructor(
    private readonly engines: SttEngine[],
    private readonly recheckMs = 30_000
  ) {
    this.active = engines[engines.length - 1];
  }

  get name(): string {
    return this.active.name;
  }

  private async pick(): Promise<SttEngine> {
    if (Date.now() - this.checkedAt < this.recheckMs) return this.active;
    this.checkedAt = Date.now();
    for (const engine of this.engines) {
      if (!engine.available || (await engine.available())) return (this.active = engine);
    }
    return this.active;
  }

  async warm(): Promise<void> {
    await (await this.pick()).warm();
  }

  async transcribe(pcm: Buffer, signal?: AbortSignal, onPartial?: (partial: SttResult) => void): Promise<SttResult> {
    const engine = await this.pick();
    try {
      return await engine.transcribe(pcm, signal, onPartial);
    } catch (err) {
      const rest = this.engines.slice(this.engines.indexOf(engine) + 1);
      if (signal?.aborted || rest.length === 0) throw err;
      // The better one failed on this utterance: the next serves it, and the better one is looked at again soon
      this.checkedAt = 0;
      this.active = rest[0];
      await this.active.warm();
      return await this.active.transcribe(pcm, signal, onPartial);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.engines.map((engine) => engine.close()));
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Choosing
// ---------------------------------------------------------------------------------------------------------------------------------

export interface VoiceEngines {
  stt?: SttEngine;
  tts?: TtsEngine;
  /** Why an engine is missing, in words an operator can act on. */
  problems: string[];
  close(): Promise<void>;
}

const off = (v: string | undefined) => /^(0|off|false|no|none|disabled?)$/i.test(v?.trim() ?? '');

/** The recognizer the environment asks for, or why there is none. */
function chooseStt(env: NodeJS.ProcessEnv, windows: boolean): { stt?: SttEngine; problem?: string } {
  const mode = (env.PIPELINE_VOICE_STT || 'auto').trim().toLowerCase();
  if (off(mode)) return {};
  const url = env.PIPELINE_VOICE_STT_URL?.trim() || env.WHISPER_BASE_URL?.trim();
  const model = env.PIPELINE_VOICE_STT_MODEL?.trim() || env.WHISPER_MODEL?.trim();
  const language = env.PIPELINE_VOICE_LANGUAGE?.trim() || 'en-US';
  try {
    if ((mode === 'http' || mode === 'auto') && url) return { stt: networkStt(url, model, env) };
    // A local STT server on this machine if one is running, else the recognizer that comes with Windows
    if (mode === 'auto' && windows) return { stt: new FallbackStt([networkStt(DEFAULT_LOCAL_STT_URL(env), model, env), new SapiStt(language)]) };
    if (mode === 'sapi' && windows) return { stt: new SapiStt(language) };
    // Opt-in only: a model folder to point at the first time, not something `auto` should start on its own
    if (mode === 'sherpa-nemo') return sherpaNemoStt(env);
    return { problem: 'No speech recognizer: set PIPELINE_VOICE_STT_URL to a Whisper-compatible server (or use Windows, which has one built in)' };
  } catch (err) {
    return { problem: (err as Error).message };
  }
}

/** The voice the environment asks for, or why there is none. */
function chooseTts(env: NodeJS.ProcessEnv, windows: boolean): { tts?: TtsEngine; problem?: string } {
  const mode = (env.PIPELINE_VOICE_TTS || 'auto').trim().toLowerCase();
  if (off(mode)) return {};
  const url = env.PIPELINE_VOICE_TTS_URL?.trim();
  const voice = env.PIPELINE_VOICE_VOICE?.trim() || undefined;
  try {
    if ((mode === 'http' || mode === 'auto') && url) {
      const rate = Number(env.PIPELINE_VOICE_TTS_RATE);
      return { tts: new HttpTts({ baseUrl: url, model: env.PIPELINE_VOICE_TTS_MODEL?.trim(), voice, sampleRate: Number.isFinite(rate) && rate >= 8000 ? rate : undefined, env }) };
    }
    if ((mode === 'sapi' || mode === 'auto') && windows) {
      const speed = Number(env.PIPELINE_VOICE_SPEED);
      return { tts: new SapiTts({ voice, speed: Number.isFinite(speed) ? Math.max(-10, Math.min(10, Math.round(speed))) : 0 }) };
    }
    // Opt-in only: a model folder to point at the first time, not something `auto` should start on its own
    if (mode === 'sherpa-piper') return sherpaPiperTts(env);
    return { problem: 'No voice: set PIPELINE_VOICE_TTS_URL to a speech server (or use Windows, which has voices built in)' };
  } catch (err) {
    return { problem: (err as Error).message };
  }
}

/**
 * The engines the environment asks for: PIPELINE_VOICE_STT = auto | sapi | http | sherpa-nemo | off, PIPELINE_VOICE_TTS = auto | sapi
 * | http | sherpa-piper | off, plus PIPELINE_VOICE_{STT,TTS}_URL/_MODEL/_MODEL_DIR, PIPELINE_VOICE_VOICE/_TTS_RATE.
 * `auto`: a server if one is given (a Whisper address only counts when set on purpose - generic OPENAI_* settings do not), a local
 * STT server on its default port if one is running, else Windows speech, else none. `sherpa-nemo`/`sherpa-piper` load a package into
 * this process instead and are never picked by `auto` on their own (both need `PIPELINE_VOICE_{STT,TTS}_MODEL_DIR` set by hand too).
 */
export function createVoiceEngines(env: NodeJS.ProcessEnv = process.env): VoiceEngines {
  const windows = process.platform === 'win32';
  const { stt, problem: sttProblem } = chooseStt(env, windows);
  const { tts, problem: ttsProblem } = chooseTts(env, windows);
  return {
    stt,
    tts,
    problems: [sttProblem, ttsProblem].filter((p): p is string => Boolean(p)),
    async close() {
      await Promise.allSettled([stt?.close(), tts?.close()]);
    },
  };
}
