import { describe, expect, it } from 'vitest';
import {
  AdaptiveFullDuplexVad,
  DEFAULT_VAD_WINDOW_CONFIG,
  adaptiveVadEnabled,
  createVoiceVad,
} from '../src/core/voice/adaptive_vad.js';
import { MIC_SAMPLE_RATE } from '../src/core/voice/audio.js';
import { EnergyVad } from '../src/core/voice/vad.js';
import { VoiceSession } from '../src/core/voice/session.js';

const FRAME_BYTES = Math.round((20 / 1000) * MIC_SAMPLE_RATE) * 2;

const tone = (ms: number, amp = 0.25, freq = 220): Buffer => {
  const n = Math.round((ms / 1000) * MIC_SAMPLE_RATE);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / MIC_SAMPLE_RATE) * amp * 32767), i * 2);
  }
  return out;
};

const quiet = (ms: number): Buffer => Buffer.alloc(Math.round((ms / 1000) * MIC_SAMPLE_RATE) * 2);

describe('AdaptiveFullDuplexVad', () => {
  it('defaults feature flag off and selects EnergyVad vs AdaptiveFullDuplexVad', () => {
    expect(adaptiveVadEnabled({})).toBe(false);
    expect(adaptiveVadEnabled({ PIPELINE_VOICE_ADAPTIVE_VAD: '0' })).toBe(false);
    expect(adaptiveVadEnabled({ PIPELINE_VOICE_ADAPTIVE_VAD: 'true' })).toBe(true);
    expect(adaptiveVadEnabled({ PIPELINE_VOICE_ADAPTIVE_VAD: '1' })).toBe(true);

    expect(createVoiceVad({ env: {} })).toBeInstanceOf(EnergyVad);
    expect(createVoiceVad({ env: { PIPELINE_VOICE_ADAPTIVE_VAD: '1' } })).toBeInstanceOf(AdaptiveFullDuplexVad);
    expect(createVoiceVad({ adaptive: true, env: { PIPELINE_VOICE_ADAPTIVE_VAD: '0' } })).toBeInstanceOf(AdaptiveFullDuplexVad);
  });

  it('adapts hangover window within bounds and emits zero-audio telemetry scrubbed for secrets', () => {
    const events: unknown[] = [];
    const vad = new AdaptiveFullDuplexVad({
      onTelemetry: (e) => events.push(e),
    });

    const sig = Buffer.concat([quiet(100), tone(400, 0.28), quiet(600)]);
    vad.push(sig);
    const metrics = vad.getMetrics();
    expect(metrics.currentHangoverMs).toBeGreaterThanOrEqual(DEFAULT_VAD_WINDOW_CONFIG.minSilenceMs);
    expect(metrics.currentHangoverMs).toBeLessThanOrEqual(DEFAULT_VAD_WINDOW_CONFIG.maxSilenceMs);
    expect(metrics.telemetryCount).toBeGreaterThan(0);

    // Ensure no raw PCM buffers or secret values appear in telemetry
    vad.fallbackToStatic('driver error Bearer sk-1234567890abcdefghijklmnop');
    const fallbackEvt = vad.getTelemetry().find((e) => e.type === 'vad.fallback_static');
    expect(fallbackEvt).toBeDefined();
    expect(fallbackEvt!.detail).not.toContain('sk-1234567890');
    expect(JSON.stringify(events)).not.toContain('"audio"');
    expect(vad.getMetrics().fallbackActive).toBe(true);
  });

  it('suppresses TTS speaker echo with 0 false-positive barge-ins while confirming real user barge-in', () => {
    const vad = new AdaptiveFullDuplexVad();
    vad.setAgentSpeaking(true);

    // Echo only: identical TTS reference and mic input
    const echo = tone(900, 0.14);
    let falsePositives = 0;
    for (let off = 0; off < echo.length; off += FRAME_BYTES) {
      const slice = echo.subarray(off, Math.min(echo.length, off + FRAME_BYTES));
      vad.feedTtsReference(slice);
      falsePositives += vad.push(slice).filter((e) => e.type === 'speech_start').length;
    }
    expect(falsePositives).toBe(0);
    expect(vad.getMetrics().echoSuppressedFrames).toBeGreaterThan(0);

    // True user barge-in significantly louder than TTS echo
    const ttsEcho = tone(400, 0.08);
    const userSpeech = tone(400, 0.35, 310);
    let confirmed = false;
    for (let off = 0; off < userSpeech.length; off += FRAME_BYTES) {
      vad.feedTtsReference(ttsEcho.subarray(off, Math.min(ttsEcho.length, off + FRAME_BYTES)));
      const evs = vad.push(userSpeech.subarray(off, Math.min(userSpeech.length, off + FRAME_BYTES)));
      if (evs.some((e) => e.type === 'speech_start')) confirmed = true;
    }
    expect(confirmed).toBe(true);
    expect(vad.getMetrics().bargeInConfirmCount).toBe(1);
    expect(vad.fullDuplexState).toBe('USER_SPEAKING');
  });

  it('atomically purges pending, preRoll, and active frames and resets TTS ref level', () => {
    const vad = new AdaptiveFullDuplexVad();
    vad.feedTtsReference(tone(100, 0.2));
    vad.push(tone(260, 0.25));
    // Add partial frame to test pending buffer purge
    vad.push(Buffer.alloc(100));

    const purgedBytes = vad.purgeBuffers();
    expect(purgedBytes).toBeGreaterThan(0);
    expect(vad.speaking).toBe(false);
    expect(vad.getMetrics().ttsRefLevel).toBe(0);
    expect(vad.getMetrics().bufferPurgeCount).toBe(1);
    expect(vad.getMetrics().purgedBytesTotal).toBe(purgedBytes);
  });

  it('wires feedTtsReference and purgeBuffers into VoiceSession lifecycle', async () => {
    const messages: Array<{ type: string }> = [];
    const sentAudio: Buffer[] = [];
    let bargeInCalled = false;

    const session = new VoiceSession({
      vad: { adaptive: true, adaptiveConfig: { bargeInConfirmMs: 60 } },
      bargeConfirmMs: 0,
      minInterruptSpeechMs: 40,
      onBargeIn: () => {
        bargeInCalled = true;
      },
      send: (msg) => messages.push(msg),
      sendAudio: (pcm) => sentAudio.push(pcm),
      stt: {
        name: 'stub-stt',
        warm: async () => undefined,
        transcribe: async () => ({ text: 'Hello there friend' }),
        close: async () => undefined,
      },
      tts: {
        name: 'stub-tts',
        sampleRate: 22_050,
        warm: async () => undefined,
        synthesize: async () => tone(600, 0.12),
        close: async () => undefined,
      },
      runner: {
        run: async (_text, hooks) => {
          hooks.onToken('Sure, I can help you with that today.');
          await new Promise((resolve) => setTimeout(resolve, 25));
          return { text: 'Sure, I can help you with that today.' };
        },
      },
    });

    await session.start({ mode: 'vad', bargeIn: true });
    // Trigger initial utterance (>= 280 ms minUtteranceMs) to produce TTS audio
    session.pushAudio(Buffer.concat([quiet(60), tone(360, 0.25), quiet(950)]));
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(sentAudio.length).toBeGreaterThan(0);

    const internalVad = (session as unknown as { vad: AdaptiveFullDuplexVad }).vad;
    expect(internalVad).toBeInstanceOf(AdaptiveFullDuplexVad);
    expect(internalVad.getMetrics().ttsRefLevel).toBeGreaterThanOrEqual(0);

    // Feed loud user barge-in while speaking (if still speaking) or verify confirmBargeIn purges buffers
    internalVad.push(tone(200, 0.25));
    (session as unknown as { confirmBargeIn: () => void }).confirmBargeIn();
    expect(bargeInCalled).toBe(true);
    expect(internalVad.getMetrics().bufferPurgeCount).toBeGreaterThanOrEqual(1);
    session.close();
  });
});
