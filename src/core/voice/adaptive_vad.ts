/**
 * Adaptive full-duplex Voice Activity Detection with real-time SNR windowing,
 * acoustic echo cancellation (AEC) reference attenuation, atomic buffer purge,
 * and automatic static fallback to EnergyVad.
 *
 * Strictly zero-audio telemetry (CWE-532): never records raw PCM buffers.
 */
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import { MIC_SAMPLE_RATE, bytesFor, pcmMs, pcmRms } from './audio.js';
import { EnergyVad, type VadEvent, type VadOptions } from './vad.js';

const FRAME_MS = 20;
const MIN_NOISE_FLOOR = 0.0005;
const MAX_NOISE_FLOOR = 0.25;
const MAX_TELEMETRY_EVENTS = 200;

export type FullDuplexVadState = 'IDLE' | 'USER_SPEAKING' | 'BARGE_IN_CANDIDATE' | 'TURN_ENDING';

export interface VadWindowConfig {
  minSilenceMs: number;
  maxSilenceMs: number;
  baseHangoverMs: number;
  bargeInConfirmMs: number;
  speechThreshold: number;
  bargeInThreshold: number;
  noiseFloorAlpha: number;
  aecEnabled: boolean;
  aecAttenuation: number;
}

export const DEFAULT_VAD_WINDOW_CONFIG: Readonly<VadWindowConfig> = {
  minSilenceMs: 250,
  maxSilenceMs: 900,
  baseHangoverMs: 400,
  bargeInConfirmMs: 120,
  speechThreshold: 0.55,
  bargeInThreshold: 0.72,
  noiseFloorAlpha: 0.08,
  aecEnabled: true,
  aecAttenuation: 0.85,
};

export interface VadTelemetryEvent {
  type: 'vad.window_adjusted' | 'vad.barge_in_confirmed' | 'vad.fallback_static' | 'vad.buffer_purged';
  timestampMs: number;
  state: FullDuplexVadState;
  snrDb: number;
  noiseFloor: number;
  hangoverMs: number;
  detail?: string;
}

export interface AdaptiveVadMetrics {
  state: FullDuplexVadState;
  noiseFloor: number;
  snrDb: number;
  currentHangoverMs: number;
  ttsRefLevel: number;
  echoSuppressedFrames: number;
  bargeInConfirmCount: number;
  bufferPurgeCount: number;
  purgedBytesTotal: number;
  fallbackActive: boolean;
  fallbackReason?: string;
  telemetryCount: number;
}

export interface VoiceVadEngine {
  minSpeechMs: number;
  readonly speaking: boolean;
  readonly level: number;
  readonly agentSpeaking: boolean;
  setAgentSpeaking(speaking: boolean): void;
  setEndpointMs(ms: number): void;
  reset(): void;
  push(chunk: Buffer): VadEvent[];
  feedTtsReference?(pcm: Buffer): void;
  setTtsReferenceLevel?(rms: number): void;
  purgeBuffers?(): number;
  getMetrics?(): AdaptiveVadMetrics;
}

export interface AdaptiveVadFactoryOptions extends VadOptions {
  adaptive?: boolean;
  adaptiveConfig?: Partial<VadWindowConfig>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  onTelemetry?: (event: VadTelemetryEvent) => void;
}

export function adaptiveVadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PIPELINE_VOICE_ADAPTIVE_VAD?.trim();
  return Boolean(raw && /^(1|true|yes|on)$/i.test(raw));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function computeSnrDb(signalLevel: number, noiseFloor: number): number {
  const safeNoise = Math.max(MIN_NOISE_FLOOR, noiseFloor);
  const safeSignal = Math.max(safeNoise * 0.1, signalLevel);
  return Number((20 * Math.log10(safeSignal / safeNoise)).toFixed(2));
}

function mergeConfig(overrides?: Partial<Record<string, number | boolean>>): VadWindowConfig {
  const base = { ...DEFAULT_VAD_WINDOW_CONFIG };
  if (!overrides) return base;
  const num = (key: keyof VadWindowConfig, min: number, max: number) => {
    const val = overrides[key];
    if (typeof val === 'number' && Number.isFinite(val)) (base as Record<string, number | boolean>)[key] = clamp(val, min, max);
  };
  num('minSilenceMs', 60, 2000);
  num('maxSilenceMs', base.minSilenceMs, 4000);
  num('baseHangoverMs', base.minSilenceMs, base.maxSilenceMs);
  num('bargeInConfirmMs', 40, 2000);
  num('speechThreshold', 0.1, 0.99);
  num('bargeInThreshold', 0.2, 0.99);
  num('noiseFloorAlpha', 0.005, 0.5);
  num('aecAttenuation', 0, 1.5);
  if (typeof overrides.aecEnabled === 'boolean') base.aecEnabled = overrides.aecEnabled;
  return base;
}

export class AdaptiveFullDuplexVad implements VoiceVadEngine {
  private readonly rate: number;
  private readonly frameBytes: number;
  private readonly preRollFrames: number;
  private readonly maxFrames: number;
  private readonly minLevel: number;
  private readonly margin: number;
  private readonly minUtteranceMs: number;
  private readonly bargeInMinLevel: number;
  private readonly defaultMinSpeechMs: number;
  private readonly config: VadWindowConfig;
  private readonly clock: () => number;
  private readonly onTelemetry?: (event: VadTelemetryEvent) => void;
  private readonly staticFallback: EnergyVad;

  minSpeechMs: number;
  private isAgentSpeaking = false;
  private fallbackActive = false;
  private fallbackReason?: string;
  private state: FullDuplexVadState = 'IDLE';

  private pending: Buffer = Buffer.alloc(0);
  private noiseFloor = 0.004;
  private speechRmsEma = 0;
  private lastLevel = 0;
  private lastSnrDb = 0;
  private ttsRefLevel = 0;
  private currentHangoverMs: number;
  private endpointFrames: number;
  private endpointOverrideMs?: number;

  private inSpeech = false;
  private runOfSpeech = 0;
  private runOfQuiet = 0;
  private speechFrames = 0;
  private frames: Buffer[] = [];
  private preRoll: Buffer[] = [];

  private echoSuppressedFrames = 0;
  private bargeInConfirmCount = 0;
  private bufferPurgeCount = 0;
  private purgedBytesTotal = 0;
  private readonly telemetry: VadTelemetryEvent[] = [];

  constructor(options: AdaptiveVadFactoryOptions = {}) {
    this.rate = options.sampleRate ?? MIC_SAMPLE_RATE;
    this.frameBytes = bytesFor(FRAME_MS, this.rate);
    this.config = mergeConfig(options.adaptiveConfig);
    this.clock = options.now ?? Date.now;
    this.onTelemetry = options.onTelemetry;
    this.staticFallback = new EnergyVad(options);

    this.minSpeechMs = options.minSpeechMs ?? 160;
    this.defaultMinSpeechMs = this.minSpeechMs;
    this.minUtteranceMs = options.minUtteranceMs ?? 280;
    this.preRollFrames = Math.round((options.preRollMs ?? 300) / FRAME_MS);
    this.maxFrames = Math.round((options.maxUtteranceMs ?? 30_000) / FRAME_MS);
    this.minLevel = options.minLevel ?? 0.012;
    this.margin = options.margin ?? 3.2;
    this.bargeInMinLevel = options.bargeInMinLevel ?? 0.04;

    this.currentHangoverMs = clamp(options.endpointMs ?? this.config.baseHangoverMs, this.config.minSilenceMs, this.config.maxSilenceMs);
    this.endpointFrames = Math.max(1, Math.round(this.currentHangoverMs / FRAME_MS));
  }

  get speaking(): boolean {
    return this.fallbackActive ? this.staticFallback.speaking : this.inSpeech;
  }

  get level(): number {
    return this.fallbackActive ? this.staticFallback.level : this.lastLevel;
  }

  get agentSpeaking(): boolean {
    return this.fallbackActive ? this.staticFallback.agentSpeaking : this.isAgentSpeaking;
  }

  get fullDuplexState(): FullDuplexVadState {
    return this.state;
  }

  getTelemetry(): readonly VadTelemetryEvent[] {
    return this.telemetry;
  }

  setAgentSpeaking(speaking: boolean): void {
    this.isAgentSpeaking = speaking;
    this.minSpeechMs = speaking ? this.config.bargeInConfirmMs : this.defaultMinSpeechMs;
    this.runOfSpeech = 0;
    if (!speaking) {
      this.ttsRefLevel = 0;
      if (this.state === 'BARGE_IN_CANDIDATE') this.state = 'IDLE';
    }
    this.staticFallback.setAgentSpeaking(speaking);
  }

  setEndpointMs(ms: number): void {
    this.endpointOverrideMs = ms;
    this.currentHangoverMs = clamp(ms, this.config.minSilenceMs, this.config.maxSilenceMs);
    this.endpointFrames = Math.max(1, Math.round(this.currentHangoverMs / FRAME_MS));
    this.staticFallback.setEndpointMs(ms);
  }

  feedTtsReference(pcm: Buffer): void {
    if (!pcm || pcm.length < 2) return;
    const rms = pcmRms(pcm);
    if (!Number.isFinite(rms) || rms < 0) return;
    this.setTtsReferenceLevel(rms);
  }

  setTtsReferenceLevel(rms: number): void {
    if (!Number.isFinite(rms) || rms < 0) return;
    this.ttsRefLevel = Math.max(clamp(rms, 0, 1), this.ttsRefLevel * 0.5);
  }

  reset(): void {
    this.clearBufferState();
    this.ttsRefLevel = 0;
    this.state = 'IDLE';
    this.staticFallback.reset();
  }

  purgeBuffers(): number {
    const purgedBytes = this.clearBufferState();
    this.ttsRefLevel = 0;
    this.speechRmsEma = 0;
    this.state = 'IDLE';
    this.staticFallback.reset();
    this.bufferPurgeCount += 1;
    this.purgedBytesTotal += purgedBytes;
    this.emitTelemetry('vad.buffer_purged', `purged_bytes=${purgedBytes}`);
    return purgedBytes;
  }

  fallbackToStatic(reason: string): void {
    if (this.fallbackActive) return;
    this.fallbackActive = true;
    const safeReason = String(redactCwe532Secrets(reason)).slice(0, 160);
    this.fallbackReason = safeReason;
    this.clearBufferState();
    this.state = 'IDLE';
    this.staticFallback.reset();
    this.staticFallback.setAgentSpeaking(this.isAgentSpeaking);
    this.emitTelemetry('vad.fallback_static', safeReason);
  }

  getMetrics(): AdaptiveVadMetrics {
    return {
      state: this.state,
      noiseFloor: Number(this.noiseFloor.toFixed(6)),
      snrDb: this.lastSnrDb,
      currentHangoverMs: this.currentHangoverMs,
      ttsRefLevel: Number(this.ttsRefLevel.toFixed(6)),
      echoSuppressedFrames: this.echoSuppressedFrames,
      bargeInConfirmCount: this.bargeInConfirmCount,
      bufferPurgeCount: this.bufferPurgeCount,
      purgedBytesTotal: this.purgedBytesTotal,
      fallbackActive: this.fallbackActive,
      ...(this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
      telemetryCount: this.telemetry.length,
    };
  }

  push(chunk: Buffer): VadEvent[] {
    if (this.fallbackActive) return this.staticFallback.push(chunk);
    const events: VadEvent[] = [];
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= this.frameBytes) {
      const frame = this.pending.subarray(0, this.frameBytes);
      this.pending = this.pending.subarray(this.frameBytes);
      const anomaly = this.processFrame(Buffer.from(frame), events);
      if (anomaly) return [...events, ...this.staticFallback.push(this.pending)];
    }
    return events;
  }

  private clearBufferState(): number {
    const purgedBytes =
      this.pending.length +
      this.preRoll.reduce((sum, buf) => sum + buf.length, 0) +
      this.frames.reduce((sum, buf) => sum + buf.length, 0);
    this.pending = Buffer.alloc(0);
    this.preRoll = [];
    this.frames = [];
    this.inSpeech = false;
    this.runOfSpeech = 0;
    this.runOfQuiet = 0;
    this.speechFrames = 0;
    return purgedBytes;
  }

  private computeProbability(level: number): number {
    if (level <= this.noiseFloor) return 0;
    const threshold = Math.max(this.minLevel, this.noiseFloor * this.margin);
    const span = Math.max(0.005, threshold * 1.5 - this.noiseFloor);
    return clamp((level - this.noiseFloor) / span, 0, 1);
  }

  private updateNoiseAndHangover(level: number, loud: boolean): void {
    if (loud) {
      this.speechRmsEma = this.speechRmsEma > 0 ? this.speechRmsEma * 0.8 + level * 0.2 : level;
    } else {
      const alpha = this.config.noiseFloorAlpha;
      const nextNoise = level > this.noiseFloor
        ? this.noiseFloor * (1 - alpha) + level * alpha
        : this.noiseFloor * 0.7 + level * 0.3;
      this.noiseFloor = clamp(nextNoise, MIN_NOISE_FLOOR, MAX_NOISE_FLOOR);
    }
    const snrSignal = this.speechRmsEma > 0 ? this.speechRmsEma : level;
    this.lastSnrDb = computeSnrDb(snrSignal, this.noiseFloor);
    if (this.endpointOverrideMs !== undefined) return;

    // Clean high-SNR speech ends snappier (still above natural intra-phrase pause); noisy audio gets more hangover.
    const ratio = clamp((this.lastSnrDb - 6) / 24, 0, 1);
    const targetHangover = Math.round(
      this.config.maxSilenceMs - ratio * (this.config.maxSilenceMs - Math.max(this.config.minSilenceMs, 260))
    );
    const clamped = clamp(targetHangover, this.config.minSilenceMs, this.config.maxSilenceMs);
    if (Math.abs(clamped - this.currentHangoverMs) >= 40) {
      const prev = this.currentHangoverMs;
      this.currentHangoverMs = clamped;
      this.endpointFrames = Math.max(1, Math.round(clamped / FRAME_MS));
      this.emitTelemetry('vad.window_adjusted', `hangover_ms=${prev}->${clamped},snr_db=${this.lastSnrDb}`);
    }
  }

  private evaluateFrameLoudness(rawLevel: number): { effectiveLevel: number; loud: boolean; echoSuppressed: boolean } {
    const aecActive = this.config.aecEnabled && this.isAgentSpeaking && this.ttsRefLevel > 0;
    const effectiveLevel = aecActive ? Math.max(0, rawLevel - this.ttsRefLevel * this.config.aecAttenuation) : rawLevel;
    const prob = this.computeProbability(effectiveLevel);
    const threshold = Math.max(this.minLevel, this.noiseFloor * this.margin);

    if (this.isAgentSpeaking) {
      const stayFactor = this.inSpeech ? 0.6 : 1;
      const loud = prob >= this.config.bargeInThreshold * stayFactor && effectiveLevel >= this.bargeInMinLevel;
      const echoSuppressed = aecActive && !loud && rawLevel >= this.bargeInMinLevel;
      return { effectiveLevel, loud, echoSuppressed };
    }

    const loud = effectiveLevel > (this.inSpeech ? threshold * 0.6 : threshold) && (this.inSpeech || prob >= this.config.speechThreshold);
    return { effectiveLevel, loud, echoSuppressed: false };
  }

  private processFrame(frame: Buffer, events: VadEvent[]): boolean {
    const rawLevel = pcmRms(frame);
    if (!Number.isFinite(rawLevel) || rawLevel < 0 || rawLevel > 1.5) {
      this.fallbackToStatic('sensor_anomaly_invalid_rms');
      return true;
    }

    const { effectiveLevel, loud, echoSuppressed } = this.evaluateFrameLoudness(rawLevel);
    this.lastLevel = effectiveLevel;
    if (echoSuppressed) this.echoSuppressedFrames += 1;
    this.updateNoiseAndHangover(effectiveLevel, loud);

    if (!this.inSpeech) {
      this.handleIdleFrame(frame, loud, events);
      return false;
    }
    this.handleSpeakingFrame(frame, loud, events);
    return false;
  }

  private handleIdleFrame(frame: Buffer, loud: boolean, events: VadEvent[]): void {
    this.preRoll.push(frame);
    const maxPreRoll = this.preRollFrames + Math.ceil(this.minSpeechMs / FRAME_MS);
    if (this.preRoll.length > maxPreRoll) this.preRoll.shift();

    this.runOfSpeech = loud ? this.runOfSpeech + 1 : 0;
    if (this.isAgentSpeaking) {
      this.state = loud ? 'BARGE_IN_CANDIDATE' : 'IDLE';
    } else if (!loud) {
      this.state = 'IDLE';
    }

    if (this.runOfSpeech * FRAME_MS >= this.minSpeechMs) {
      this.inSpeech = true;
      this.state = 'USER_SPEAKING';
      this.frames = [...this.preRoll];
      this.preRoll = [];
      this.speechFrames = this.runOfSpeech;
      this.runOfQuiet = 0;
      if (this.isAgentSpeaking) {
        this.bargeInConfirmCount += 1;
        this.emitTelemetry('vad.barge_in_confirmed', `confirm_ms=${this.runOfSpeech * FRAME_MS},snr_db=${this.lastSnrDb}`);
      }
      events.push({ type: 'speech_start' });
    }
  }

  private handleSpeakingFrame(frame: Buffer, loud: boolean, events: VadEvent[]): void {
    this.frames.push(frame);
    if (loud) {
      this.speechFrames += 1;
      this.runOfQuiet = 0;
      this.state = 'USER_SPEAKING';
    } else {
      this.runOfQuiet += 1;
      this.state = 'TURN_ENDING';
    }
    if (this.runOfQuiet >= this.endpointFrames || this.frames.length >= this.maxFrames) {
      this.finishUtterance(events);
    }
  }

  private finishUtterance(events: VadEvent[]): void {
    const keepQuiet = Math.min(this.runOfQuiet, Math.round(150 / FRAME_MS));
    const audio = Buffer.concat(this.frames.slice(0, this.frames.length - this.runOfQuiet + keepQuiet));
    const speechMs = this.speechFrames * FRAME_MS;
    this.inSpeech = false;
    this.runOfSpeech = 0;
    this.runOfQuiet = 0;
    this.speechFrames = 0;
    this.frames = [];
    this.state = 'IDLE';
    const valid = speechMs >= this.minUtteranceMs && pcmMs(audio, this.rate) > 0;
    events.push(valid ? { type: 'speech_end', audio, speechMs } : { type: 'discard', reason: 'too_short' });
  }

  private emitTelemetry(type: VadTelemetryEvent['type'], detail?: string): void {
    const cleanDetail = detail ? String(redactCwe532Secrets(detail)).slice(0, 200) : undefined;
    const event: VadTelemetryEvent = {
      type,
      timestampMs: this.clock(),
      state: this.state,
      snrDb: this.lastSnrDb,
      noiseFloor: Number(this.noiseFloor.toFixed(6)),
      hangoverMs: this.currentHangoverMs,
      ...(cleanDetail ? { detail: cleanDetail } : {}),
    };
    this.telemetry.push(event);
    if (this.telemetry.length > MAX_TELEMETRY_EVENTS) this.telemetry.shift();
    this.onTelemetry?.(event);
  }
}

export function createVoiceVad(options: AdaptiveVadFactoryOptions = {}): VoiceVadEngine {
  const useAdaptive = options.adaptive ?? adaptiveVadEnabled(options.env ?? process.env);
  if (useAdaptive) return new AdaptiveFullDuplexVad(options);
  return new EnergyVad(options);
}
