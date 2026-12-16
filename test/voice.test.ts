import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import WebSocket from 'ws';
import { MIC_SAMPLE_RATE, bytesFor, pcmFromWav, pcmMs, pcmRms, resamplePcm, wavFromPcm } from '../src/core/voice/audio.js';
import { EnergyVad, type VadEvent } from '../src/core/voice/vad.js';
import { SentenceChunker, plainSpeech, punctuateTranscript, spokenVersion } from '../src/core/voice/speech.js';
import { answerFromSnapshot, buildSystemSnapshot, resetSnapshotSources } from '../src/core/channels/system_snapshot.js';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { FallbackStt, HttpStt, HttpTts, WsStt, assertAudioStaysHome, createVoiceEngines, type SttEngine, type TtsEngine, type VoiceEngines } from '../src/core/voice/engines.js';
import { SherpaNemoStt, SherpaPiperTts } from '../src/core/voice/sherpa.js';
import { LOCAL_STT_WS_PATH, attachLocalSttSocket } from '../src/core/voice/local_stt_ws.js';
import { VoiceSession, type ServerMessage, type TurnHooks, type TurnRunner } from '../src/core/voice/session.js';
import { ChatTurnRunner } from '../src/core/voice/bridge.js';
import { VOICE_WS_PATH, attachVoiceSocket, type VoiceSocket } from '../src/core/voice/ws.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import { chatTierSummary, resetChatMetrics } from '../src/core/channels/chat_metrics.js';
import * as slmDispatcher from '../src/core/channels/slm_dispatcher.js';
import { SensoryResponder } from '../src/core/channels/sensory_responder.js';
import { NoteStore, useNoteStore } from '../src/core/assistant/notes.js';

/**
 * Phase 3 of Seraph's presence: voice. Audio in, a chat turn, audio out, with the rules for taking turns and for being interrupted.
 * Everything here runs without a microphone or a speech engine: the engines are given to the session, so these tests give it fakes
 * (the real Windows engines are exercised by test/voice_live.test.ts, which is opt-in).
 */

// ---------------------------------------------------------------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------------------------------------------------------------

/** `ms` of a sine tone (speech stand-in) at `amplitude` of full scale. */
const tone = (ms: number, amplitude = 0.25, hz = 220): Buffer => {
  const n = Math.round((ms / 1000) * MIC_SAMPLE_RATE);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / MIC_SAMPLE_RATE) * amplitude * 32767), i * 2);
  return out;
};
const silence = (ms: number, hiss = 0.0015): Buffer => {
  const n = Math.round((ms / 1000) * MIC_SAMPLE_RATE);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round((Math.random() * 2 - 1) * hiss * 32767), i * 2);
  return out;
};
/** PCM16 as a 32-bit float WAV, the shape some TTS packages (e.g. Transformers.js's `RawAudio.toWav()`) write. */
const floatWavFromPcm = (pcm: Buffer, rate: number): Buffer => {
  const samples = pcm.length / 2;
  const data = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i++) data.writeFloatLE(pcm.readInt16LE(i * 2) / 32768, i * 4);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20); // IEEE float
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};
const feed = (vad: EnergyVad, audio: Buffer, chunkMs = 20): VadEvent[] => {
  const events: VadEvent[] = [];
  const step = bytesFor(chunkMs);
  for (let at = 0; at < audio.length; at += step) events.push(...vad.push(audio.subarray(at, at + step)));
  return events;
};

describe('audio helpers', () => {
  it('measures level and length', () => {
    expect(pcmRms(silence(100, 0))).toBe(0);
    expect(pcmRms(tone(100, 0.5))).toBeCloseTo(0.5 / Math.SQRT2, 2);
    expect(pcmMs(tone(250))).toBeCloseTo(250, 0);
    expect(bytesFor(20)).toBe(640);
  });

  it('writes and reads WAV files, and mixes stereo down', () => {
    const pcm = tone(100);
    const wav = wavFromPcm(pcm, 16000);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(pcmFromWav(wav)).toEqual({ pcm, rate: 16000 });
    // A stereo file whose channels are +x and -x mixes to silence
    const stereo = Buffer.alloc(8);
    stereo.writeInt16LE(1000, 0);
    stereo.writeInt16LE(-1000, 2);
    stereo.writeInt16LE(500, 4);
    stereo.writeInt16LE(-500, 6);
    const header = wavFromPcm(stereo, 8000);
    header.writeUInt16LE(2, 22);
    expect(pcmFromWav(header).pcm.readInt16LE(0)).toBe(0);
    expect(() => pcmFromWav(Buffer.from('not a wav file at all, but long enough to try reading it as one......'))).toThrow(/Not a WAV/);
  });

  it('reads 32-bit float WAV too (what some TTS packages write), scaling and clamping to int16', () => {
    const floats = new Float32Array([0, 0.25, -0.25, 1, -1, 1.5, -1.5]); // the last two exercise clamping past full scale
    const data = Buffer.alloc(floats.length * 4);
    floats.forEach((v, i) => data.writeFloatLE(v, i * 4));
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(3, 20); // IEEE float
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(24000, 24);
    header.writeUInt32LE(24000 * 4, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(32, 34);
    header.write('data', 36);
    header.writeUInt32LE(data.length, 40);
    const { pcm, rate } = pcmFromWav(Buffer.concat([header, data]));
    expect(rate).toBe(24000);
    const samples = Array.from({ length: floats.length }, (_, i) => pcm.readInt16LE(i * 2));
    expect(samples).toEqual([0, 8192, -8192, 32767, -32768, 32767, -32768]);
  });

  it('resamples to the rate asked for, keeping the length in seconds', () => {
    const pcm = tone(500, 0.3, 200);
    const up = resamplePcm(pcm, 16000, 22050);
    expect(pcmMs(up, 22050)).toBeCloseTo(500, -1);
    expect(resamplePcm(pcm, 16000, 16000)).toBe(pcm);
    expect(pcmRms(up)).toBeCloseTo(pcmRms(pcm), 1);
  });
});

describe('voice activity detection', () => {
  it('finds one utterance in silence, speech, silence, and keeps the start of the first word', () => {
    const vad = new EnergyVad();
    const events = feed(vad, Buffer.concat([silence(500), tone(900), silence(1200)]));
    expect(events.map((e) => e.type)).toEqual(['speech_start', 'speech_end']);
    const end = events[1] as Extract<VadEvent, { type: 'speech_end' }>;
    // The speech (900 ms) plus the lead-in before the threshold was crossed and a little of the quiet after it
    expect(pcmMs(end.audio)).toBeGreaterThan(900);
    expect(pcmMs(end.audio)).toBeLessThan(900 + 300 + 200);
    expect(end.speechMs).toBeGreaterThan(800);
    expect(vad.speaking).toBe(false);
  });

  it('waits out a breath between two phrases, and ends after a real pause', () => {
    const vad = new EnergyVad({ endpointMs: 700 });
    const events = feed(vad, Buffer.concat([silence(300), tone(500), silence(400), tone(500), silence(1000)]));
    expect(events.filter((e) => e.type === 'speech_end')).toHaveLength(1);
    const end = events.find((e) => e.type === 'speech_end') as Extract<VadEvent, { type: 'speech_end' }>;
    expect(pcmMs(end.audio)).toBeGreaterThan(1300);
  });

  it('ignores a click, and is not fooled by the room', () => {
    const vad = new EnergyVad();
    const events = feed(vad, Buffer.concat([silence(2000), tone(60, 0.5), silence(1500)]));
    expect(events.some((e) => e.type === 'speech_start')).toBe(false);
    // Speech that is too short to be an utterance is dropped when it ends
    const brief = feed(new EnergyVad({ minSpeechMs: 100, minUtteranceMs: 400 }), Buffer.concat([silence(500), tone(200), silence(1200)]));
    expect(brief.map((e) => e.type)).toEqual(['speech_start', 'discard']);
  });

  it('takes audio in any chunk size', () => {
    const audio = Buffer.concat([silence(400), tone(700), silence(1000)]);
    for (const chunkMs of [7, 20, 33, 100, 250]) {
      const events = feed(new EnergyVad(), audio, chunkMs);
      expect(events.map((e) => e.type), `chunk ${chunkMs} ms`).toEqual(['speech_start', 'speech_end']);
    }
  });

  it('can be made harder to start while Seraph is talking, and cuts a speech that never ends', () => {
    const vad = new EnergyVad();
    vad.minSpeechMs = 400;
    expect(feed(vad, Buffer.concat([silence(300), tone(300), silence(100)])).some((e) => e.type === 'speech_start')).toBe(false);
    const long = new EnergyVad({ maxUtteranceMs: 1000 });
    const events = feed(long, Buffer.concat([silence(200), tone(3000)]));
    expect(events.filter((e) => e.type === 'speech_end').length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Text for the ear
// ---------------------------------------------------------------------------------------------------------------------------------

describe('text for the ear', () => {
  it('makes written text plain speech', () => {
    const written = ['## Recent failures', '- **[TASK-MUYXHHGM531C]** "Deploy canary" failed (see https://example.com/run/1)', '`npm test` exited 1 :warning:', '| a | b |'].join('\n');
    const spoken = plainSpeech(written);
    expect(spoken).not.toMatch(/[#*`|]|TASK-|https?:/);
    expect(spoken).toContain('Deploy canary');
    expect(plainSpeech('See [the report](http://x.y/z) now.')).toBe('See the report now.');
    expect(plainSpeech('```js\nconst a = 1;\n```\nDone.')).toBe('Done.');
  });

  it('cuts a stream into sentences as they complete, and not at abbreviations or decimals', () => {
    const chunker = new SentenceChunker();
    const out: string[] = [];
    for (const piece of ['I found three tasks that failed ', 'today. The first is the deploy, e.g. the canary one', '. It scored 3.5 out of 5 and was slow', '. Want details? ', 'Say so']) out.push(...chunker.push(piece));
    out.push(...chunker.flush());
    expect(out).toEqual(['I found three tasks that failed today.', 'The first is the deploy, e.g. the canary one.', 'It scored 3.5 out of 5 and was slow.', 'Want details?', 'Say so']);
  });

  it('does not speak in fragments, and cuts a sentence with no end', () => {
    const chunker = new SentenceChunker();
    expect(chunker.push('Yes. ')).toEqual([]);
    expect(chunker.push('It is done and verified. ')).toEqual(['Yes. It is done and verified.']);
    const rambling = new SentenceChunker();
    const parts = rambling.push(`${'word '.repeat(80)}`);
    expect(parts.length).toBeGreaterThanOrEqual(1);
    expect(parts[0].length).toBeLessThanOrEqual(225);
  });

  it('writes what was heard the way it would have been typed, so the rules of the chat recognise a question', () => {
    expect(punctuateTranscript('what failed today')).toBe('What failed today?');
    expect(punctuateTranscript('  which   tasks are queued ')).toBe('Which tasks are queued?');
    expect(punctuateTranscript('is there anything waiting')).toBe('Is there anything waiting?');
    expect(punctuateTranscript('do you know the time')).toBe('Do you know the time?');
    expect(punctuateTranscript('thanks')).toBe('Thanks');
    expect(punctuateTranscript('run the tests')).toBe('Run the tests');
    expect(punctuateTranscript('do the dishes')).toBe('Do the dishes');
    expect(punctuateTranscript('Already done.')).toBe('Already done.');
    expect(punctuateTranscript('')).toBe('');
  });

  it('shortens a long answer for the ear and points at the chat', () => {
    const long = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} says something quite ordinary about the board.`).join(' ');
    const spoken = spokenVersion(long, { maxChars: 200 });
    expect(spoken.length).toBeLessThan(260);
    expect(spoken).toMatch(/The details are in the chat\.$/);
    expect(spokenVersion('Everything is quiet.')).toBe('Everything is quiet.');
    // A list says nothing read aloud
    expect(spokenVersion(['Here is what I can see:', ...Array.from({ length: 9 }, (_, i) => `- task ${i}`)].join('\n'))).toMatch(/The details are in the chat\.$/);
    expect(spokenVersion('')).toBe('');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------------------------------------------------------------

const PCM_RATE = 16000;
const sound = (ms: number) => Buffer.alloc(Math.round((ms / 1000) * PCM_RATE) * 2, 1);

interface Rig {
  session: VoiceSession;
  messages: ServerMessage[];
  audio: Buffer[];
  stt: { texts: Array<{ text: string; confidence?: number }>; calls: number };
  runner: { texts: string[]; interrupted: string[]; script: (text: string, hooks: TurnHooks) => Promise<{ text: string }> };
  spoken: string[];
  types: () => string[];
  until: (predicate: (m: ServerMessage) => boolean) => Promise<ServerMessage>;
}

function rig(overrides: { tts?: boolean; stt?: boolean; speechMs?: number; options?: Partial<ConstructorParameters<typeof VoiceSession>[0]> } = {}): Rig {
  const messages: ServerMessage[] = [];
  const audio: Buffer[] = [];
  const spoken: string[] = [];
  const stt = { texts: [{ text: 'what is running' }] as Array<{ text: string; confidence?: number }>, calls: 0 };
  const engine: SttEngine = {
    name: 'fake-stt',
    warm: async () => undefined,
    transcribe: async (_pcm, signal) => {
      stt.calls++;
      if (signal?.aborted) throw new Error('aborted');
      return stt.texts[Math.min(stt.calls - 1, stt.texts.length - 1)];
    },
    close: async () => undefined,
  };
  const voice: TtsEngine = {
    name: 'fake-tts',
    sampleRate: PCM_RATE,
    warm: async () => undefined,
    synthesize: async (text) => {
      spoken.push(text);
      return sound(overrides.speechMs ?? 300);
    },
    close: async () => undefined,
  };
  const runner = {
    texts: [] as string[],
    interrupted: [] as string[],
    script: (async (text: string, hooks: TurnHooks) => {
      hooks.onToken('You have two tasks running. ');
      hooks.onToken('The deploy is one of them.');
      return { text: 'You have two tasks running. The deploy is one of them.' };
    }) as Rig['runner']['script'],
  };
  const turnRunner: TurnRunner = {
    run: async (text, hooks) => {
      runner.texts.push(text);
      const out = await runner.script(text, hooks);
      return { ...out, conversationId: 'conv-1' };
    },
    interrupted: (shown) => void runner.interrupted.push(shown),
  };
  const session = new VoiceSession({
    stt: overrides.stt === false ? undefined : engine,
    tts: overrides.tts === false ? undefined : voice,
    runner: turnRunner,
    send: (m) => void messages.push(m),
    sendAudio: (pcm) => void audio.push(pcm),
    ...overrides.options,
  });
  const until = (predicate: (m: ServerMessage) => boolean) => vi.waitFor(() => messages.find(predicate) ?? Promise.reject(new Error('not yet')), { timeout: 3000, interval: 5 }) as Promise<ServerMessage>;
  return { session, messages, audio, stt, runner, spoken, types: () => messages.map((m) => m.type), until };
}

const sayOverVad = (rg: Rig) => {
  // Silence, a spoken phrase, and the quiet that ends it
  for (const piece of [silence(300), tone(800), silence(1000)]) for (let at = 0; at < piece.length; at += 640) rg.session.pushAudio(piece.subarray(at, at + 640));
};

describe('what is said for a question about the system', () => {
  afterEach(() => {
    useBoardService(undefined);
    resetSnapshotSources();
  });

  it('is the part of the data the question is about, with no preface, overview or clock', () => {
    const board = new BoardService({ store: new BoardStore(':memory:'), launcher: {} as any, artifactsOf: async () => [], log: () => undefined });
    useBoardService(board);
    const task = board.create('serafort', { title: 'Deploy canary', description: 'x', assignee: { kind: 'team' }, status: 'todo' });
    (board as any).store.update(task.id, { status: 'failed', note: 'health check timed out' }, Date.now());
    const snapshot = buildSystemSnapshot({ text: 'which tasks failed today?', budgetChars: 6000 });
    const written = answerFromSnapshot(snapshot)!;
    const spoken = answerFromSnapshot(snapshot, { spoken: true })!;
    expect(written).toMatch(/^Here is what I can see right now/);
    expect(written).toContain('System overview');
    expect(spoken).not.toMatch(/Here is what I can see|System overview|Now:/);
    expect(spoken).toContain('Deploy canary');
    // And for a question about nothing in particular, the written form is all there is
    expect(answerFromSnapshot(buildSystemSnapshot({ text: 'hello there', budgetChars: 6000 }), { spoken: true })).toMatch(/^Here is what I can see/);
  });
});

describe('a voice session', () => {
  beforeEach(() => resetChatMetrics());
  afterEach(() => vi.useRealTimers());

  it('hears an utterance, answers it, and says the answer sentence by sentence', async () => {
    const rg = rig();
    await rg.session.start({ mode: 'vad' });
    expect(rg.messages[0]).toMatchObject({ type: 'ready', engines: { stt: 'fake-stt', tts: 'fake-tts' }, speechRate: PCM_RATE, bargeIn: false });
    sayOverVad(rg);
    await rg.until((m) => m.type === 'reply_done');

    expect(rg.runner.texts).toEqual(['What is running?']);
    expect(rg.spoken).toEqual(['You have two tasks running.', 'The deploy is one of them.']);
    expect(rg.audio.length).toBeGreaterThanOrEqual(2);
    const order = rg.types().filter((t) => ['state', 'transcript', 'reply', 'turn', 'reply_done', 'audio_end'].includes(t));
    expect(order.indexOf('transcript')).toBeLessThan(order.indexOf('reply'));
    expect(order.indexOf('reply_done')).toBeLessThan(order.indexOf('audio_end'));
    expect(rg.messages.filter((m) => m.type === 'state').map((m: any) => m.state)).toEqual(['listening', 'transcribing', 'thinking', 'speaking']);
    expect(rg.messages.find((m) => m.type === 'turn')).toMatchObject({ conversationId: 'conv-1' });
    expect(rg.messages.find((m) => m.type === 'transcript')).toMatchObject({ text: 'What is running?' });
    // And the wait from the last word to the first sound was timed
    expect(chatTierSummary().find((t) => t.tier === 'voice')!.count).toBe(1);
    rg.session.close();
  });

  it('emits continuous partial transcripts and pre-computes speculative routing on incoming stream', async () => {
    const messages: ServerMessage[] = [];
    const engine: SttEngine = {
      name: 'streaming-stt',
      warm: async () => undefined,
      transcribe: async (_pcm, signal, onPartial) => {
        if (signal?.aborted) throw new Error('aborted');
        onPartial?.({ text: 'status' });
        onPartial?.({ text: 'status of tasks' });
        return { text: 'status of tasks', confidence: 0.95 };
      },
      close: async () => undefined,
    };
    const session = new VoiceSession({
      stt: engine,
      runner: { run: async (text) => ({ text }) },
      send: (m) => void messages.push(m),
      sendAudio: () => {},
    });
    await session.start({ mode: 'ptt' });
    session.pushToTalkDown();
    session.pushAudio(tone(500));
    session.pushToTalkUp();

    await vi.waitFor(() => messages.some((m) => m.type === 'transcript' && !(m as any).partial), { timeout: 3000, interval: 5 });
    const partials = messages.filter((m) => m.type === 'transcript' && (m as any).partial);
    expect(partials.length).toBeGreaterThanOrEqual(2);
    // Verify first partial triggered speculative intent pre-computation
    expect(partials[0]).toMatchObject({ text: 'status', partial: true, speculativeIntent: 'command' });
    session.close();
  });

  it('starts speaking the first sentence while the model is still writing the rest', async () => {
    const rg = rig();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    rg.runner.script = async (_text, hooks) => {
      hooks.onToken('Two tasks are running right now. ');
      await gate;
      hooks.onToken('The deploy is one of them.');
      return { text: 'Two tasks are running right now. The deploy is one of them.' };
    };
    await rg.session.start();
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.audio.length).toBeGreaterThan(0), { timeout: 3000 });
    // Audio is already on its way, and the answer is not finished
    expect(rg.types()).not.toContain('reply_done');
    expect(rg.session.currentState).toBe('speaking');
    release();
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.spoken).toHaveLength(2);
    rg.session.close();
  });

  it('keeps every word of a long answer when the voice falls behind the model (the queue merges, it never drops)', async () => {
    // A long answer is only read aloud up to a limit (see the budget test); this one is about the queue, so the limit is out of the way
    const rg = rig({ options: { spokenChars: 2000 } });
    const sentences = Array.from({ length: 8 }, (_, i) => `This is sentence number ${i + 1} of the answer.`);
    // The first synthesis is held, so the following sentences pile up behind it
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const original = (rg.session as any).options.tts.synthesize;
    (rg.session as any).options.tts.synthesize = async (text: string, signal?: AbortSignal) => {
      if (first) {
        first = false;
        await hold;
      }
      return original(text, signal);
    };
    rg.runner.script = async (_text, hooks) => {
      for (const s of sentences) hooks.onToken(`${s} `);
      queueMicrotask(release);
      return { text: sentences.join(' ') };
    };
    await rg.session.start();
    sayOverVad(rg);
    await rg.until((m) => m.type === 'reply_done');
    const said = rg.spoken.join(' ');
    for (const s of sentences) expect(said).toContain(s);
    // Bounded: fewer syntheses than sentences, because the backlog was merged
    expect(rg.spoken.length).toBeLessThan(sentences.length);
    rg.session.close();
  });

  it('does not make the voice far ahead of what has been played', async () => {
    const rg = rig({ speechMs: 600, options: { audioLeadMs: 100, fillerAfterMs: 0 } });
    const madeAt: number[] = [];
    const origSay = rg.spoken.push.bind(rg.spoken);
    rg.spoken.push = (...t: string[]) => (madeAt.push(Date.now()), origSay(...t));
    rg.runner.script = async (_text, hooks) => {
      for (const s of ['The first thing is ready now.', 'The second thing is ready too.']) hooks.onToken(`${s} `);
      return { text: 'The first thing is ready now. The second thing is ready too.' };
    };
    await rg.session.start();
    sayOverVad(rg);
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.spoken).toHaveLength(2);
    // The second sentence waited until about 100 ms of the first (600 ms) was left to play, instead of being made at once
    expect(madeAt[1] - madeAt[0]).toBeGreaterThanOrEqual(400);
    rg.session.close();
  });

  it('stops waiting to make the next sentence when the person speaks over it', async () => {
    const rg = rig({ speechMs: 5000, options: { audioLeadMs: 100, fillerAfterMs: 0 } });
    rg.runner.script = async (_text, hooks) => {
      for (const s of ['The first thing is ready now.', 'The second thing is ready too.']) hooks.onToken(`${s} `);
      return { text: 'The first thing is ready now. The second thing is ready too.' };
    };
    await rg.session.start();
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.audio.length).toBeGreaterThan(0), { timeout: 3000 });
    rg.session.interrupt('test');
    await new Promise((r) => setTimeout(r, 50));
    expect(rg.spoken).toHaveLength(1);
    expect(rg.types()).toContain('interrupted');
    rg.session.close();
  });

  describe('a sentence said in two halves', () => {
    const finals = (rg: Rig) => rg.messages.filter((m) => m.type === 'transcript' && !(m as any).partial) as Array<Extract<ServerMessage, { type: 'transcript' }>>;

    it('is one question: the first half is held, and the second joins it', async () => {
      const rg = rig({ options: { continuationMs: 800 } });
      rg.stt.texts = [{ text: 'so could you move' }, { text: 'a task from backlog to the todo list' }];
      await rg.session.start({ mode: 'vad' });
      sayOverVad(rg);
      await rg.until((m) => m.type === 'transcript' && (m as any).partial === true);
      expect(rg.runner.texts).toEqual([]);
      sayOverVad(rg);
      await rg.until((m) => m.type === 'reply_done');
      expect(rg.runner.texts).toEqual(['So could you move a task from backlog to the todo list']);
      expect(finals(rg)).toHaveLength(1);
      rg.session.close();
    });

    it('is answered as it is when nothing more comes', async () => {
      const rg = rig({ options: { continuationMs: 60 } });
      rg.stt.texts = [{ text: 'No, I mean' }];
      await rg.session.start({ mode: 'vad' });
      sayOverVad(rg);
      await rg.until((m) => m.type === 'reply_done');
      expect(rg.runner.texts).toEqual(['No, I mean']);
      rg.session.close();
    });

    it('is not held when it is a whole sentence, nor when holding is off', async () => {
      const rg = rig({ options: { continuationMs: 5000 } });
      rg.stt.texts = [{ text: 'what is running' }];
      await rg.session.start({ mode: 'vad' });
      sayOverVad(rg);
      await rg.until((m) => m.type === 'reply_done');
      expect(rg.runner.texts).toEqual(['What is running?']);
      rg.session.close();

      const off = rig({ options: { continuationMs: 0 } });
      off.stt.texts = [{ text: 'what are your' }];
      await off.session.start({ mode: 'vad' });
      sayOverVad(off);
      await off.until((m) => m.type === 'reply_done');
      expect(off.runner.texts).toEqual(['What are your?']);
      off.session.close();
    });
  });

  it('writes down what was meant, not the hesitations', async () => {
    const rg = rig();
    rg.stt.texts = [{ text: 'Um, what is, uh, the the thing running now' }];
    await rg.session.start({ mode: 'vad' });
    sayOverVad(rg);
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.runner.texts).toEqual(['What is, the thing running now?']);
    rg.session.close();
  });

  it('does not answer a nod, unless the last answer asked something', async () => {
    const rg = rig();
    rg.stt.texts = [{ text: 'Yeah.' }];
    await rg.session.start({ mode: 'vad' });
    sayOverVad(rg);
    await rg.until((m) => m.type === 'no_speech');
    expect(rg.runner.texts).toEqual([]);
    expect(rg.session.currentState).toBe('listening');
    rg.session.close();

    const asked = rig();
    asked.stt.texts = [{ text: 'what is running' }, { text: 'Yeah.' }];
    asked.runner.script = async (_text, hooks) => {
      hooks.onToken('Two things are running. Shall I list them?');
      return { text: 'Two things are running. Shall I list them?' };
    };
    await asked.session.start({ mode: 'vad' });
    sayOverVad(asked);
    await asked.until((m) => m.type === 'reply_done');
    await vi.waitFor(() => expect(asked.session.currentState).toBe('listening'), { timeout: 3000 });
    sayOverVad(asked);
    await vi.waitFor(() => expect(asked.runner.texts).toEqual(['What is running?', 'Yeah.']), { timeout: 3000 });
    asked.session.close();
  });

  it('says "one moment" when the answer is slow to begin, and does not count it as the answer', async () => {
    const rg = rig({ options: { fillerAfterMs: 60 } });
    rg.runner.script = async (_text, hooks) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      hooks.onToken('Two tasks are running right now.');
      return { text: 'Two tasks are running right now.' };
    };
    await rg.session.start({ mode: 'vad' });
    sayOverVad(rg);
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.spoken).toHaveLength(2);
    expect(rg.spoken[0]).toMatch(/^(One moment|Let me check|Just a second).$/);
    expect(rg.spoken[1]).toBe('Two tasks are running right now.');
    // The wait for the answer was counted to the answer, not to the filler
    expect(rg.messages.filter((m) => m.type === 'state' && (m as any).state === 'speaking')).toHaveLength(1);
    rg.session.close();
  });

  it('says nothing extra when the answer comes quickly', async () => {
    const rg = rig({ options: { fillerAfterMs: 300 } });
    await rg.session.start({ mode: 'vad' });
    sayOverVad(rg);
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.spoken).toEqual(['You have two tasks running.', 'The deploy is one of them.']);
    rg.session.close();
  });

  it('says a short version of an answer that was not written word by word', async () => {
    const rg = rig();
    rg.runner.script = async () => ({
      text: ['Here is what I can see right now:', ...Array.from({ length: 10 }, (_, i) => `- Task ${i} is waiting`)].join('\n'),
    });
    await rg.session.start();
    sayOverVad(rg);
    const done = (await rg.until((m) => m.type === 'reply_done')) as Extract<ServerMessage, { type: 'reply_done' }>;
    // Said a sentence at a time, so the first is heard before the rest has been made
    expect(rg.spoken.length).toBeGreaterThan(0);
    expect(rg.spoken.join(' ')).toMatch(/The details are in the chat\.$/);
    expect(rg.spoken.join(' ')).not.toMatch(/^- |Task 9/);
    // The page still gets the whole text to show
    expect(rg.messages.find((m) => m.type === 'reply')).toMatchObject({ delta: expect.stringContaining('Task 9 is waiting') });
    expect(done.spoken.length).toBeLessThan(done.text.length);
    rg.session.close();
  });

  it('is interrupted by the person speaking over it: the model call is cancelled and the new thing is heard', async () => {
    const rg = rig({ speechMs: 2000 });
    rg.stt.texts = [{ text: 'what is running' }, { text: 'never mind, what failed' }];
    let signal!: AbortSignal;
    rg.runner.script = async (text, hooks) => {
      signal = hooks.signal;
      if (text.startsWith('Never')) return { text: 'Nothing failed.' };
      hooks.onToken('Two tasks are running right now. ');
      await new Promise((resolve) => setTimeout(resolve, 5000)); // the model is slow to finish
      return { text: 'unreachable' };
    };
    await rg.session.start({ mode: 'vad', bargeIn: true });
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('speaking'), { timeout: 3000 });
    const first = signal;

    // The person talks while the answer is being spoken
    for (const piece of [tone(900), silence(1000)]) for (let at = 0; at < piece.length; at += 640) rg.session.pushAudio(piece.subarray(at, at + 640));
    await rg.until((m) => m.type === 'interrupted');
    expect(first.aborted).toBe(true);
    expect(rg.runner.interrupted).toEqual(['Two tasks are running right now. ']);
    // ...and what they said is the next turn
    await vi.waitFor(() => expect(rg.runner.texts).toEqual(['What is running?', 'Never mind, what failed']), { timeout: 3000 });
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.spoken.at(-1)).toBe('Nothing failed.');
    rg.session.close();
  });

  it('hears nothing while it speaks unless the page says it cancels its own echo', async () => {
    const rg = rig({ speechMs: 1500 });
    await rg.session.start({ mode: 'vad' }); // bargeIn not claimed
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('speaking'), { timeout: 3000 });
    for (const piece of [tone(900), silence(1000)]) for (let at = 0; at < piece.length; at += 640) rg.session.pushAudio(piece.subarray(at, at + 640));
    expect(rg.types()).not.toContain('interrupted');
    expect(rg.stt.calls).toBe(1);
    rg.session.close();
  });


  const feed = (rg: Rig, ...pieces: Buffer[]) => {
    for (const piece of pieces) for (let at = 0; at < piece.length; at += 640) rg.session.pushAudio(piece.subarray(at, at + 640));
  };

  it('only turns the voice down for a cough or a nod over it, then carries on from where it was', async () => {
    const rg = rig({ speechMs: 1500 });
    rg.stt.texts = [{ text: 'what is running' }, { text: 'Hmm.' }];
    await rg.session.start({ mode: 'vad', bargeIn: true });
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('speaking'), { timeout: 3000 });
    feed(rg, tone(900), silence(1000));
    await rg.until((m) => m.type === 'no_speech');
    const ducks = rg.messages.filter((m) => m.type === 'duck');
    expect(ducks).toEqual([
      { type: 'duck', ducked: true },
      { type: 'duck', ducked: false },
    ]);
    expect(rg.types()).not.toContain('interrupted');
    // The answer was not lost: it is finished and said in full
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.spoken).toEqual(['You have two tasks running.', 'The deploy is one of them.']);
    expect(rg.runner.interrupted).toEqual([]);
    rg.session.close();
  });

  it('stops for good when what was said over the answer is words, without turning the voice back up first', async () => {
    const rg = rig({ speechMs: 2000 });
    rg.stt.texts = [{ text: 'what is running' }, { text: 'never mind, what failed' }];
    rg.runner.script = async (text, hooks) => {
      if (text.startsWith('Never')) return { text: 'Nothing failed.' };
      hooks.onToken('Two tasks are running right now. ');
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return { text: 'unreachable' };
    };
    await rg.session.start({ mode: 'vad', bargeIn: true });
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('speaking'), { timeout: 3000 });
    feed(rg, tone(900), silence(1000));
    await rg.until((m) => m.type === 'interrupted');
    const order = rg.types().filter((t) => t === 'duck' || t === 'interrupted');
    expect(order).toEqual(['duck', 'interrupted']);
    expect(rg.messages.filter((m) => m.type === 'duck' && !(m as any).ducked)).toEqual([]);
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.spoken.at(-1)).toBe('Nothing failed.');
    rg.session.close();
  });

  it('stops for good while the person is still talking once they have gone on long enough, before it is known what they said', async () => {
    vi.useFakeTimers();
    const rg = rig({ speechMs: 5000, options: { bargeConfirmMs: 600 } });
    rg.runner.script = async (_text, hooks) => {
      hooks.onToken('Two tasks are running right now. ');
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      return { text: 'x' };
    };
    await rg.session.start({ mode: 'vad', bargeIn: true });
    sayOverVad(rg);
    await vi.advanceTimersByTimeAsync(50);
    expect(rg.session.currentState).toBe('speaking');
    feed(rg, tone(600)); // speaking over it, and not stopping
    expect(rg.types()).toContain('duck');
    expect(rg.types()).not.toContain('interrupted');
    await vi.advanceTimersByTimeAsync(700);
    expect(rg.types()).toContain('interrupted');
    expect(rg.runner.interrupted).toEqual(['Two tasks are running right now. ']);
    rg.session.close();
  });

  it('does not talk over a person who is speaking while the answer is being worked out, and says it once they are done if it was nothing', async () => {
    const rg = rig();
    rg.stt.texts = [{ text: 'what is running' }, { text: 'hmm' }];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    rg.runner.script = async (_text, hooks) => {
      await gate;
      hooks.onToken('Two tasks are running. ');
      return { text: 'Two tasks are running.' };
    };
    await rg.session.start({ mode: 'vad', bargeIn: true });
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('thinking'), { timeout: 3000 });
    feed(rg, tone(900)); // still talking
    release();
    await vi.waitFor(() => expect(rg.spoken).toEqual(['Two tasks are running.']), { timeout: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rg.audio).toHaveLength(0); // made, held back
    feed(rg, silence(1000)); // they stop: it was a "hmm"
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.audio.length).toBeGreaterThan(0);
    expect(rg.types().filter((t) => t === 'reply_done')).toHaveLength(1);
    rg.session.close();
  });

  it('drops the answer that was waiting when what the person said replaces the question', async () => {
    const rg = rig();
    rg.stt.texts = [{ text: 'what is running' }, { text: 'actually, what failed today' }];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    rg.runner.script = async (text, hooks) => {
      if (text.startsWith('Actually')) return { text: 'Nothing failed.' };
      await gate;
      hooks.onToken('Two tasks are running. ');
      return { text: 'Two tasks are running.' };
    };
    await rg.session.start({ mode: 'vad', bargeIn: true });
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('thinking'), { timeout: 3000 });
    feed(rg, tone(900));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    feed(rg, silence(1000));
    await rg.until((m) => m.type === 'reply_done');
    expect(rg.messages.filter((m) => m.type === 'reply_done')).toMatchObject([{ text: 'Nothing failed.' }]);
    expect(rg.spoken.at(-1)).toBe('Nothing failed.');
    rg.session.close();
  });

  it('keeps what is said while the recognizer is busy and understands it with the rest, instead of dropping it', async () => {
    const heard: number[] = [];
    let finishFirst!: () => void;
    const slow = new Promise<void>((resolve) => (finishFirst = resolve));
    const rg = rig({
      options: {
        stt: {
          name: 'slow-stt',
          warm: async () => undefined,
          transcribe: async (pcm) => {
            heard.push(pcm.length);
            if (heard.length === 1) {
              await slow;
              return { text: 'could you tell me' };
            }
            return { text: 'what is running right now' };
          },
          close: async () => undefined,
        },
        continuationMs: 0,
      },
    });
    await rg.session.start({ mode: 'vad' });
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('transcribing'), { timeout: 3000 });
    sayOverVad(rg); // said while the first is still being understood
    finishFirst();
    await rg.until((m) => m.type === 'reply_done');
    expect(heard).toHaveLength(2);
    expect(rg.runner.texts).toEqual(['Could you tell me what is running right now?']);
    rg.session.close();
  });

  it('does not act on filler, a low-confidence guess or silence', async () => {
    const rg = rig();
    rg.stt.texts = [{ text: 'um' }, { text: 'what is runny', confidence: 0.04 }, { text: '' }];
    await rg.session.start();
    for (let i = 0; i < 3; i++) sayOverVad(rg), await vi.waitFor(() => expect(rg.messages.filter((m) => m.type === 'no_speech').length).toBe(i + 1), { timeout: 3000 });
    expect(rg.runner.texts).toEqual([]);
    expect(rg.messages.filter((m) => m.type === 'no_speech')[1]).toMatchObject({ heard: 'What is runny?' });
    expect(rg.session.currentState).toBe('listening');
    rg.session.close();
  });

  it('takes push-to-talk: audio while the key is down is the utterance, and the key interrupts', async () => {
    const rg = rig({ speechMs: 2000 });
    rg.runner.script = async (_text, hooks) => {
      hooks.onToken('Two tasks are running right now. ');
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return { text: 'x' };
    };
    await rg.session.start({ mode: 'ptt' });
    rg.session.pushAudio(tone(500)); // key not down: not heard
    rg.session.pushToTalkDown();
    rg.session.pushAudio(tone(700));
    rg.session.pushToTalkUp();
    await vi.waitFor(() => expect(rg.session.currentState).toBe('speaking'), { timeout: 3000 });
    expect(rg.stt.calls).toBe(1);

    rg.session.pushToTalkDown(); // pressing the key while it speaks stops it
    expect(rg.types()).toContain('interrupted');
    rg.session.pushToTalkUp(); // released at once: too short to be anything
    expect(rg.messages.at(-1)).toMatchObject({ type: 'no_speech' });
    rg.session.close();
  });

  it('speaks a notice only when the line is quiet', async () => {
    const rg = rig();
    await rg.session.start();
    expect(await rg.session.announce('Task [TASK-ABCDEF123456] is waiting for your approval.')).toBe(true);
    expect(rg.spoken).toEqual(['Task that item is waiting for your approval.']);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('listening'), { timeout: 3000 });

    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('transcribing'), { timeout: 100 }).catch(() => undefined);
    expect(await rg.session.announce('Another notice.')).toBe(false);
    rg.session.close();
  });

  it('answers in text when there is no voice, and says so when there is no recognizer', async () => {
    const textOnly = rig({ tts: false });
    await textOnly.session.start();
    sayOverVad(textOnly);
    await textOnly.until((m) => m.type === 'reply_done');
    expect(textOnly.audio).toEqual([]);
    expect(textOnly.messages.find((m) => m.type === 'ready')).toMatchObject({ engines: { tts: null } });
    textOnly.session.close();

    const deaf = rig({ stt: false });
    await deaf.session.start();
    sayOverVad(deaf);
    await deaf.until((m) => m.type === 'error');
    expect(deaf.messages.find((m) => m.type === 'error')).toMatchObject({ recoverable: false, message: expect.stringMatching(/recognizer/) });
    deaf.session.close();
  });

  it('reports a failing turn and goes back to listening', async () => {
    const rg = rig();
    rg.runner.script = async () => {
      throw new Error('the model is down');
    };
    await rg.session.start();
    sayOverVad(rg);
    await rg.until((m) => m.type === 'error');
    expect(rg.messages.find((m) => m.type === 'error')).toMatchObject({ message: 'the model is down', recoverable: true });
    expect(rg.session.currentState).toBe('listening');
    rg.session.close();
  });

  it('can be interrupted while it is understanding you, and when it is closed nothing more is sent', async () => {
    const rg = rig();
    let release!: () => void;
    rg.stt.texts = [{ text: 'what is running' }];
    const slow = rg.session as any;
    const original = slow.options.stt.transcribe;
    slow.options.stt.transcribe = (pcm: Buffer, signal: AbortSignal) => new Promise((resolve, reject) => ((release = () => resolve({ text: 'late' })), signal.addEventListener('abort', () => reject(new Error('aborted')))));
    await rg.session.start();
    sayOverVad(rg);
    await vi.waitFor(() => expect(rg.session.currentState).toBe('transcribing'), { timeout: 3000 });
    expect(rg.session.interrupt('test')).toBe(true);
    expect(rg.session.currentState).toBe('listening');
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rg.runner.texts).toEqual([]);
    slow.options.stt.transcribe = original;
    rg.session.close();
    const count = rg.messages.length;
    sayOverVad(rg);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rg.messages.length).toBe(count);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Engines
// ---------------------------------------------------------------------------------------------------------------------------------

describe('speech engines', () => {
  it('keep your voice on this machine unless told otherwise', () => {
    expect(assertAudioStaysHome('http://localhost:8000/v1').hostname).toBe('localhost');
    expect(assertAudioStaysHome('http://127.0.0.1:9000').port).toBe('9000');
    expect(assertAudioStaysHome('http://[::1]:9000/v1').hostname).toBe('[::1]');
    expect(() => assertAudioStaysHome('https://api.openai.com/v1')).toThrow(/stays on this machine/);
    expect(() => assertAudioStaysHome('http://192.168.1.20:8000')).toThrow(/stays on this machine/);
    expect(() => assertAudioStaysHome('ftp://localhost/x')).toThrow(/http/);
    expect(assertAudioStaysHome('https://api.openai.com/v1', { PIPELINE_VOICE_ALLOW_REMOTE: '1' } as any).hostname).toBe('api.openai.com');
    // A WebSocket address is held to the same rule as an HTTP one
    expect(assertAudioStaysHome('ws://127.0.0.1:8787/api/voice/whisper-ws').protocol).toBe('ws:');
    expect(() => assertAudioStaysHome('wss://example.com')).toThrow(/stays on this machine/);
  });

  it('send an utterance to a transcription server and read the text back', async () => {
    let seen: { url: string; headers: Headers; body: FormData } | undefined;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, headers: new Headers(init.headers), body: init.body as FormData };
      return new Response(JSON.stringify({ text: ' what is running ' }), { status: 200 });
    }) as unknown as typeof fetch;
    const stt = new HttpStt({ baseUrl: 'http://localhost:8080/v1/', model: 'base.en', apiKey: 'k', fetch: fake });
    expect(await stt.transcribe(tone(300))).toEqual({ text: 'what is running' });
    expect(seen!.url).toBe('http://localhost:8080/v1/audio/transcriptions');
    expect(seen!.headers.get('authorization')).toBe('Bearer k');
    expect(seen!.body.get('model')).toBe('base.en');
    const file = seen!.body.get('file') as File;
    expect(pcmFromWav(Buffer.from(await file.arrayBuffer())).rate).toBe(16000);
    await expect(new HttpStt({ baseUrl: 'http://localhost:1/v1', fetch: (async () => new Response('no', { status: 500 })) as any }).transcribe(tone(100))).rejects.toThrow(/HTTP 500/);
    expect(() => new HttpStt({ baseUrl: 'https://api.openai.com/v1' })).toThrow(/stays on this machine/);
  });

  it('use the better recognizer while it runs, and the one that is always there when it does not', async () => {
    const make = (name: string, behaviour: { up: boolean; fails?: boolean }): SttEngine & { calls: number } => {
      const engine = {
        name,
        calls: 0,
        warm: async () => undefined,
        available: async () => behaviour.up,
        transcribe: async () => {
          engine.calls++;
          if (behaviour.fails) throw new Error(`${name} failed`);
          return { text: name };
        },
        close: async () => undefined,
      };
      return engine;
    };
    const behaviour = { up: false };
    const whisper = make('whisper', behaviour);
    const windows = make('windows', { up: true });
    const stt = new FallbackStt([whisper, windows], 0);
    // Not running: the Windows one, and its name says so
    await stt.warm();
    expect(stt.name).toBe('windows');
    expect((await stt.transcribe(tone(100))).text).toBe('windows');
    // Started later: used from then on
    behaviour.up = true;
    expect((await stt.transcribe(tone(100))).text).toBe('whisper');
    expect(stt.name).toBe('whisper');

    // Running but failing on an utterance: that utterance is still understood
    const flaky = make('whisper', { up: true, fails: true });
    const safe = new FallbackStt([flaky, make('windows', { up: true })], 0);
    expect((await safe.transcribe(tone(100))).text).toBe('windows');
    expect(flaky.calls).toBe(1);
    // With nothing to fall back to, the failure is the answer
    await expect(new FallbackStt([flaky], 0).transcribe(tone(100))).rejects.toThrow(/failed/);
    // A cancelled utterance is not retried elsewhere
    const stop = new AbortController();
    stop.abort();
    await expect(new FallbackStt([make('a', { up: true, fails: true }), windows], 0).transcribe(tone(100), stop.signal)).rejects.toThrow();
  });

  it('check whether a transcription server is there by asking for its models', async () => {
    const urls: string[] = [];
    const up = new HttpStt({ baseUrl: 'http://localhost:8081/v1', fetch: (async (url: string) => (urls.push(url), new Response('{}', { status: 200 }))) as any });
    const down = new HttpStt({ baseUrl: 'http://localhost:8081/v1', fetch: (async () => Promise.reject(new Error('ECONNREFUSED'))) as any });
    expect(await up.available()).toBe(true);
    expect(urls).toEqual(['http://localhost:8081/v1/models']);
    expect(await down.available()).toBe(false);
  });

  it('ask a speech server for raw PCM', async () => {
    let body: any;
    const pcm = sound(100);
    const fake = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(new Uint8Array(pcm), { status: 200 });
    }) as unknown as typeof fetch;
    const tts = new HttpTts({ baseUrl: 'http://127.0.0.1:8880/v1', voice: 'af_sky', sampleRate: 24000, fetch: fake });
    expect(await tts.synthesize('Hello there.')).toEqual(pcm);
    expect(body).toMatchObject({ input: 'Hello there.', voice: 'af_sky', response_format: 'pcm' });
    expect(tts.sampleRate).toBe(24000);
  });

  it('talks to the local STT endpoint over a persistent WebSocket', async () => {
    let calls = 0;
    const fakeEngine: SttEngine = {
      name: 'fake',
      warm: async () => {},
      transcribe: async () => {
        calls++;
        return { text: 'hello world' };
      },
      close: async () => {},
    };
    const server = http.createServer();
    const sttSocket = attachLocalSttSocket(server, { engine: fakeEngine });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const stt = new WsStt({ baseUrl: `ws://127.0.0.1:${port}${LOCAL_STT_WS_PATH}` });
    expect(await stt.available()).toBe(true);
    expect(await stt.transcribe(tone(100))).toEqual({ text: 'hello world' });
    // The same connection carries a second utterance; it is not reopened per request
    await stt.transcribe(tone(100));
    expect(calls).toBe(2);
    await stt.close();
    await sttSocket.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('reports a local STT endpoint that is not there, and a transcription failure as a rejection', async () => {
    expect(await new WsStt({ baseUrl: 'ws://127.0.0.1:1' }).available()).toBe(false);

    const fakeEngine: SttEngine = {
      name: 'fake',
      warm: async () => {},
      transcribe: async () => {
        throw new Error('boom');
      },
      close: async () => {},
    };
    const server = http.createServer();
    const sttSocket = attachLocalSttSocket(server, { engine: fakeEngine });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const stt = new WsStt({ baseUrl: `ws://127.0.0.1:${port}${LOCAL_STT_WS_PATH}` });
    await expect(stt.transcribe(tone(100))).rejects.toThrow(/boom/);
    await stt.close();
    await sttSocket.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('transcribes audio with sherpa-nemo (NeMo Parakeet via sherpa-onnx-node, no server, loaded into this process)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-nemo-'));
    for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) writeFileSync(join(dir, f), '');
    let constructCount = 0;
    let seenConfig: any;
    let seenWaveform: any;
    const module = {
      OfflineRecognizer: class {
        constructor(config: any) {
          constructCount++;
          seenConfig = config;
        }
        createStream() {
          return { acceptWaveform: (w: any) => (seenWaveform = w) };
        }
        decode() {}
        getResult() {
          return { text: ' hello there ' };
        }
      },
      OfflineTts: class {},
    } as any;
    const stt = new SherpaNemoStt({ modelDir: dir, module });
    expect(stt.name).toBe(`sherpa-nemo:${basename(dir)}`);
    expect(await stt.transcribe(tone(300))).toEqual({ text: 'hello there' });
    expect(seenConfig.modelConfig).toMatchObject({
      transducer: { encoder: join(dir, 'encoder.int8.onnx'), decoder: join(dir, 'decoder.int8.onnx'), joiner: join(dir, 'joiner.int8.onnx') },
      tokens: join(dir, 'tokens.txt'),
      modelType: 'nemo_transducer',
    });
    expect(seenWaveform.sampleRate).toBe(MIC_SAMPLE_RATE);
    // The model loads once, not again on a second utterance
    await stt.transcribe(tone(100));
    expect(constructCount).toBe(1);
  });

  it('synthesizes speech with sherpa-piper (Piper VITS via sherpa-onnx-node, no server, loaded into this process)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-piper-'));
    writeFileSync(join(dir, 'en_US-amy-medium.onnx'), '');
    writeFileSync(join(dir, 'en_US-amy-medium.onnx.json'), JSON.stringify({ audio: { sample_rate: 22050 } }));
    writeFileSync(join(dir, 'tokens.txt'), '');

    const floatSamples = new Float32Array([0, 0.5, -0.5, 1, -1, 1.5, -1.5]); // the last two exercise clamping past full scale
    const expectedPcm = Buffer.alloc(floatSamples.length * 2);
    for (let i = 0; i < floatSamples.length; i++) {
      const s = Math.max(-1, Math.min(1, floatSamples[i]));
      expectedPcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32768))), i * 2);
    }
    let constructCount = 0;
    let seenGenerate: any;
    const module = {
      OfflineRecognizer: class {},
      OfflineTts: class {
        constructor(config: any) {
          constructCount++;
          expect(config.model.vits).toMatchObject({ model: join(dir, 'en_US-amy-medium.onnx'), tokens: join(dir, 'tokens.txt') });
        }
        generate(options: any) {
          seenGenerate = options;
          return { samples: floatSamples, sampleRate: 22050 };
        }
      },
    } as any;
    const tts = new SherpaPiperTts({ modelDir: dir, module });
    expect(tts.name).toBe(`sherpa-piper:${basename(dir)}`);
    expect(tts.sampleRate).toBe(22050); // read from the .onnx.json config, not guessed
    expect(await tts.synthesize('Hello there.')).toEqual(expectedPcm);
    expect(seenGenerate).toMatchObject({ text: 'Hello there.', sid: 0, speed: 1 });
    // The model loads once, not again on a second utterance
    await tts.synthesize('Again.');
    expect(constructCount).toBe(1);
  });

  it('runs sherpa on its worker threads when it can, so the microphone is still heard while it works, and warms each engine once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-async-'));
    for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) writeFileSync(join(dir, f), '');
    writeFileSync(join(dir, 'voice.onnx'), '');
    const calls: string[] = [];
    const module = {
      OfflineRecognizer: class {
        createStream() {
          return { acceptWaveform: () => undefined };
        }
        decode() {
          calls.push('decode');
        }
        async decodeAsync() {
          calls.push('decodeAsync');
        }
        getResult() {
          return { text: 'hello' };
        }
      },
      OfflineTts: class {
        generate() {
          calls.push('generate');
          return undefined;
        }
        async generateAsync() {
          calls.push('generateAsync');
          return { samples: new Float32Array([0.1, -0.1]), sampleRate: 22050 };
        }
      },
    } as any;
    const stt = new SherpaNemoStt({ modelDir: dir, module });
    await stt.warm();
    await stt.warm();
    expect(calls).toEqual(['decodeAsync']); // one silent decode, off the main thread
    expect(await stt.transcribe(tone(300))).toEqual({ text: 'hello' });
    const tts = new SherpaPiperTts({ modelDir: dir, module });
    await tts.warm();
    await tts.warm();
    expect(calls).toEqual(['decodeAsync', 'decodeAsync', 'generateAsync']);
    expect((await tts.synthesize('Hi there.')).length).toBe(4);
    expect(calls).not.toContain('decode');
    expect(calls).not.toContain('generate');
  });

  it('reports a missing sherpa-onnx model folder clearly instead of a confusing native error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-empty-'));
    const stt = new SherpaNemoStt({ modelDir: dir, module: {} as any });
    await expect(stt.warm()).rejects.toThrow(/No NeMo Parakeet model found/);
    expect(() => new SherpaPiperTts({ modelDir: dir, module: {} as any })).toThrow(/No Piper \.onnx model found/);
  });

  it('are chosen from the environment', () => {
    const none = createVoiceEngines({ PIPELINE_VOICE_STT: 'off', PIPELINE_VOICE_TTS: 'off' } as any);
    expect(none.stt).toBeUndefined();
    expect(none.tts).toBeUndefined();
    const servers = createVoiceEngines({ PIPELINE_VOICE_STT_URL: 'http://localhost:8080/v1', PIPELINE_VOICE_TTS_URL: 'http://localhost:8880/v1' } as any);
    expect(servers.stt?.name).toBe('http:localhost:8080');
    expect(servers.tts?.name).toBe('http:localhost:8880');
    // A ws:// URL picks WsStt instead of HttpStt; everything else about choosing it is the same
    const wsServer = createVoiceEngines({ PIPELINE_VOICE_STT_URL: 'ws://localhost:8787/api/voice/whisper-ws', PIPELINE_VOICE_TTS: 'off' } as any);
    expect(wsServer.stt?.name).toBe('ws:localhost:8787');
    // A remote address is refused with a reason, not used
    const remote = createVoiceEngines({ PIPELINE_VOICE_STT_URL: 'https://api.openai.com/v1', PIPELINE_VOICE_TTS: 'off' } as any);
    expect(remote.stt).toBeUndefined();
    expect(remote.problems[0]).toMatch(/stays on this machine/);
    // The general OpenAI settings are not a reason to send audio anywhere
    const general = createVoiceEngines({ OPENAI_BASE_URL: 'https://api.openai.com/v1', OPENAI_API_KEY: 'k', PIPELINE_VOICE_STT: 'http', PIPELINE_VOICE_TTS: 'off' } as any);
    expect(general.stt).toBeUndefined();
    if (process.platform === 'win32') expect(createVoiceEngines({} as any).stt?.name).toBe('windows-speech');
    // The in-process engines are opt-in only: `auto` never reaches for them on its own. There is no auto-download for sherpa-nemo
    // or sherpa-piper, so each needs a model folder; given one, they are picked the same way as any other named mode
    const sherpaDir = mkdtempSync(join(tmpdir(), 'sherpa-choose-'));
    writeFileSync(join(sherpaDir, 'voice.onnx'), ''); // SherpaPiperTts resolves its sample rate eagerly, so it needs a real-looking folder
    writeFileSync(join(sherpaDir, 'tokens.txt'), '');
    const sherpa = createVoiceEngines({ PIPELINE_VOICE_STT: 'sherpa-nemo', PIPELINE_VOICE_STT_MODEL_DIR: sherpaDir, PIPELINE_VOICE_TTS: 'sherpa-piper', PIPELINE_VOICE_TTS_MODEL_DIR: sherpaDir } as any);
    expect(sherpa.stt?.name).toBe(`sherpa-nemo:${basename(sherpaDir)}`);
    expect(sherpa.tts?.name).toBe(`sherpa-piper:${basename(sherpaDir)}`);
    // Without one, that is a clear problem rather than a silent fallback or a crash
    const noDir = createVoiceEngines({ PIPELINE_VOICE_STT: 'sherpa-nemo', PIPELINE_VOICE_TTS: 'off' } as any);
    expect(noDir.stt).toBeUndefined();
    expect(noDir.problems[0]).toMatch(/PIPELINE_VOICE_STT_MODEL_DIR/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The socket, end to end
// ---------------------------------------------------------------------------------------------------------------------------------

describe('the voice WebSocket', () => {
  let server: http.Server | undefined;
  let socket: VoiceSocket | undefined;
  let gateway: ChannelGateway | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await socket?.close();
    await gateway?.stop();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    useChatStore(undefined);
    server = socket = gateway = undefined;
    vi.restoreAllMocks();
  });

  function fakeEngines(texts: string[]): VoiceEngines {
    let calls = 0;
    return {
      problems: [],
      stt: { name: 'fake-stt', warm: async () => undefined, transcribe: async () => ({ text: texts[Math.min(calls++, texts.length - 1)] }), close: async () => undefined },
      tts: { name: 'fake-tts', sampleRate: PCM_RATE, warm: async () => undefined, synthesize: async () => sound(200), close: async () => undefined },
      close: async () => undefined,
    };
  }

  async function start(options: { texts?: string[]; auth?: boolean; maxSessions?: number; greeting?: () => string | undefined } = {}) {
    const web = new WebAdapter({ timeoutMs: 5000 });
    gateway = new ChannelGateway({ adapters: [web], log: () => undefined });
    await gateway.start();
    server = http.createServer();
    socket = attachVoiceSocket(server, {
      gateway,
      engines: () => fakeEngines(options.texts ?? ['thanks']),
      maxSessions: options.maxSessions,
      greeting: options.greeting,
      ...(options.auth && { authenticate: { authenticate: async (h: http.IncomingHttpHeaders) => (h['x-pipeline-token'] === 'sekret-token-0123456789' ? { kind: 'token' } : undefined) } }),
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  interface Client {
    ws: WebSocket;
    json: any[];
    audio: Buffer[];
    until: (predicate: (m: any) => boolean) => Promise<any>;
  }

  function connect(port: number, headers: Record<string, string> = { 'x-pipeline-client': 'ui' }, query = ''): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${VOICE_WS_PATH}${query}`, { headers });
      sockets.push(ws);
      const json: any[] = [];
      const audio: Buffer[] = [];
      ws.on('message', (data, isBinary) => (isBinary ? audio.push(Buffer.from(data as Buffer)) : json.push(JSON.parse(String(data)))));
      ws.once('open', () => resolve({ ws, json, audio, until: (p) => vi.waitFor(() => json.find(p) ?? Promise.reject(new Error('not yet')), { timeout: 5000, interval: 10 }) as Promise<any> }));
      ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error(`refused ${res.statusCode}`), { status: res.statusCode })));
      ws.once('error', reject);
    });
  }

  const refusedWith = async (promise: Promise<unknown>) => (await promise.then(() => ({ status: 0 }), (e) => e)).status;

  const speak = async (client: Client) => {
    for (const piece of [silence(300), tone(800), silence(1000)]) for (let at = 0; at < piece.length; at += 640) client.ws.send(piece.subarray(at, at + 640));
  };

  it('hears you, runs it as a chat turn, and speaks the answer back, with the exchange saved in a chat', async () => {
    useChatStore(new ChatStore(':memory:'));
    const port = await start({ texts: ['thanks'] });
    const client = await connect(port);
    client.ws.send(JSON.stringify({ type: 'start', mode: 'vad' }));
    const ready = await client.until((m) => m.type === 'ready');
    expect(ready).toMatchObject({ engines: { stt: 'fake-stt', tts: 'fake-tts' }, speechRate: PCM_RATE });
    expect(gateway && socket!.sessions).toBe(1);

    await speak(client);
    const transcript = await client.until((m) => m.type === 'transcript');
    expect(transcript.text).toBe('Thanks');
    const turn = await client.until((m) => m.type === 'turn');
    await client.until((m) => m.type === 'reply_done');
    // "thanks" is a pleasantry: answered with no model, and spoken
    expect((await client.until((m) => m.type === 'reply')).delta).toMatch(/welcome/i);
    expect(client.audio.length).toBeGreaterThan(0);
    expect(client.audio.every((frame) => frame.length % 2 === 0)).toBe(true);

    // It is in the chat: the question as said and the answer as given
    const chat = new Map<string, string[]>();
    const store = (await import('../src/core/chat/store.js')).getChatStore()!;
    const page = store.messages(turn.conversationId, { limit: 10 });
    for (const m of page.messages) chat.set(m.role, [...(chat.get(m.role) ?? []), m.content]);
    expect(chat.get('user')).toEqual(['Thanks']);
    expect(chat.get('assistant')?.[0]).toMatch(/welcome/i);
  });

  it('takes the next thing said as the same conversation', async () => {
    useChatStore(new ChatStore(':memory:'));
    const port = await start({ texts: ['thanks', 'what can you do'] });
    const client = await connect(port);
    client.ws.send(JSON.stringify({ type: 'start', mode: 'ptt' }));
    await client.until((m) => m.type === 'ready');
    const press = async (n: number) => {
      client.ws.send(JSON.stringify({ type: 'ptt', down: true }));
      client.ws.send(tone(600));
      client.ws.send(JSON.stringify({ type: 'ptt', down: false }));
      await vi.waitFor(() => expect(client.json.filter((m) => m.type === 'reply_done')).toHaveLength(n), { timeout: 5000 });
    };
    await press(1);
    await press(2);
    const turns = client.json.filter((m) => m.type === 'turn');
    expect(turns).toHaveLength(2);
    expect(turns[0].conversationId).toBeTruthy();
    expect(turns[1].conversationId).toBe(turns[0].conversationId);
  });

  it('stops the model when the person interrupts, and does not fall back to the small model', async () => {
    useChatStore(new ChatStore(':memory:'));
    vi.stubEnv('VITEST', '');
    vi.stubEnv('PRIMARY_SLM_MODEL', 'gemma-4-e2b-it-qat');
    let seenSignal: AbortSignal | undefined;
    vi.spyOn(slmDispatcher, 'dispatchPrompt').mockImplementation(async (_prompt, options) => {
      seenSignal = options?.signal;
      options?.onToken?.('It is a long story. ');
      await new Promise((resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        setTimeout(resolve, 8000);
      });
      return { content: 'never', model: 'm', provider: 'lmstudio', routedToSecondary: false };
    });
    const port = await start({ texts: ['tell me about dragons'] });
    const client = await connect(port);
    client.ws.send(JSON.stringify({ type: 'start', mode: 'ptt' }));
    await client.until((m) => m.type === 'ready');
    client.ws.send(JSON.stringify({ type: 'ptt', down: true }));
    client.ws.send(tone(600));
    client.ws.send(JSON.stringify({ type: 'ptt', down: false }));
    await client.until((m) => m.type === 'reply' && /long story/.test(m.delta));
    expect(seenSignal?.aborted).toBe(false);

    client.ws.send(JSON.stringify({ type: 'interrupt' }));
    await client.until((m) => m.type === 'interrupted');
    expect(seenSignal?.aborted).toBe(true);
    // What had been written is kept in the chat, marked as cut short
    const store = (await import('../src/core/chat/store.js')).getChatStore()!;
    const turn = client.json.find((m) => m.type === 'turn') ?? { conversationId: undefined };
    const conversations = store.list({ userId: 'web-user' } as any);
    const id = turn.conversationId ?? conversations[0]?.id;
    const saved = store.messages(id, { limit: 10 }).messages.find((m) => m.role === 'assistant');
    expect(saved).toMatchObject({ status: 'interrupted' });
    expect(saved!.content).toContain('It is a long story.');
  });

  it('applies the HTTP API rules, and the limit on sessions', async () => {
    const port = await start({ auth: true, maxSessions: 1 });
    const token = 'sekret-token-0123456789';
    expect(await refusedWith(connect(port, { 'x-pipeline-client': 'ui' }))).toBe(401);
    expect(await refusedWith(connect(port, { origin: 'https://evil.example', 'x-pipeline-token': token }))).toBe(403);
    expect(await refusedWith(connect(port, { 'x-pipeline-token': token }))).toBe(403);
    const ok = await connect(port, { origin: 'http://localhost:5173' }, `?token=${token}`);
    ok.ws.send(JSON.stringify({ type: 'start' }));
    await ok.until((m) => m.type === 'ready');
    expect(await refusedWith(connect(port, { 'x-pipeline-client': 'ui', 'x-pipeline-token': token }))).toBe(503);
  });

  describe('speaking first', () => {
    const quiet = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

    it('greets a hands-free conversation before anyone has said a word, and shows what it said', async () => {
      const port = await start({ greeting: () => "Good morning. I'm listening. Since we last spoke: A run failed." });
      const client = await connect(port);
      client.ws.send(JSON.stringify({ type: 'start', mode: 'vad', greet: true }));
      await client.until((m) => m.type === 'ready');
      const said = await client.until((m) => m.type === 'announce');
      expect(said.text).toBe("Good morning. I'm listening. Since we last spoke: A run failed.");
      await client.until((m) => m.type === 'audio_end');
      expect(client.audio.length).toBeGreaterThan(0);
      expect(client.json.some((m) => m.type === 'transcript')).toBe(false);
      // The line is free again afterwards
      await vi.waitFor(() => {
        const end = client.json.findIndex((m) => m.type === 'audio_end');
        expect(client.json.slice(end).some((m) => m.type === 'state' && m.state === 'listening')).toBe(true);
      }, { timeout: 5000, interval: 20 });
    });

    it('waits to be spoken to when the page does not ask for a greeting', async () => {
      const port = await start({ greeting: () => 'Hello. I am listening.' });
      const client = await connect(port);
      client.ws.send(JSON.stringify({ type: 'start', mode: 'ptt' }));
      await client.until((m) => m.type === 'ready');
      await quiet();
      expect(client.json.some((m) => m.type === 'announce')).toBe(false);
      expect(client.audio).toHaveLength(0);
    });

    it('can be kept quiet by the setting, and says nothing when there is nothing to say', async () => {
      const before = process.env.PIPELINE_VOICE_GREET;
      process.env.PIPELINE_VOICE_GREET = '0';
      try {
        const port = await start({ greeting: () => 'Hello. I am listening.' });
        const client = await connect(port);
        client.ws.send(JSON.stringify({ type: 'start', mode: 'vad', greet: true }));
        await client.until((m) => m.type === 'ready');
        await quiet();
        expect(client.json.some((m) => m.type === 'announce')).toBe(false);
      } finally {
        if (before === undefined) delete process.env.PIPELINE_VOICE_GREET;
        else process.env.PIPELINE_VOICE_GREET = before;
      }
    });

    it('says nothing when there is nothing to say', async () => {
      const port = await start({ greeting: () => undefined });
      const silent = await connect(port);
      silent.ws.send(JSON.stringify({ type: 'start', mode: 'vad', greet: true }));
      await silent.until((m) => m.type === 'ready');
      await quiet();
      expect(silent.json.some((m) => m.type === 'announce')).toBe(false);
    });

    it('lets the person talk over the greeting', async () => {
      const port = await start({ greeting: () => 'Good evening. I am listening. Since we last spoke: Something happened. Something else happened too.' });
      const client = await connect(port);
      client.ws.send(JSON.stringify({ type: 'start', mode: 'vad', greet: true, bargeIn: true }));
      await client.until((m) => m.type === 'announce');
      await client.until((m) => m.type === 'state' && m.state === 'speaking');
      await speak(client);
      await client.until((m) => m.type === 'interrupted');
    });
  });

  it('answers a message it does not understand, and a ping', async () => {
    const port = await start();
    const client = await connect(port);
    client.ws.send('not json');
    await client.until((m) => m.type === 'error');
    client.ws.send(JSON.stringify({ type: 'warp' }));
    await client.until((m) => m.type === 'error' && /Unknown message type/.test(m.message));
    client.ws.send(JSON.stringify({ type: 'ping' }));
    await client.until((m) => m.type === 'pong');
  });
});

describe('the chat turn of a spoken message', () => {
  it('is a normal turn: history, saved chat, and it can be told to stop', async () => {
    const store = new ChatStore(':memory:');
    useChatStore(store);
    const web = new WebAdapter({ timeoutMs: 5000 });
    const gateway = new ChannelGateway({ adapters: [web], log: () => undefined });
    await gateway.start();
    const runner = new ChatTurnRunner({ gateway });
    const control = new AbortController();
    const outcome = await runner.run('hello', { onToken: () => undefined, onStatus: () => undefined, signal: control.signal });
    expect(outcome.text).toMatch(/personal assistant/i);
    expect(outcome.conversationId).toBeTruthy();
    expect(runner.conversationId).toBe(outcome.conversationId);

    // A signal that has already fired stops the turn before it starts
    const stopped = new AbortController();
    stopped.abort();
    await expect(runner.run('and now?', { onToken: () => undefined, onStatus: () => undefined, signal: stopped.signal })).rejects.toThrow();
    await gateway.stop();
    useChatStore(undefined);
  });

  it('leaves no answer pending when the turn is replaced before it finished', async () => {
    const store = new ChatStore(':memory:');
    useChatStore(store);
    const web = new WebAdapter({ timeoutMs: 5000 });
    const gateway = new ChannelGateway({ adapters: [web], log: () => undefined });
    await gateway.start();
    const runner = new ChatTurnRunner({ gateway });
    const control = new AbortController();
    const turn = runner.run('hello', { onToken: () => undefined, onStatus: () => undefined, signal: control.signal });
    control.abort();
    await expect(turn).rejects.toThrow();
    const saved = store.allMessages(runner.conversationId!).filter((m) => m.role === 'assistant');
    expect(saved).toHaveLength(1);
    expect(saved[0].status).toBe('interrupted');
    await gateway.stop();
    useChatStore(undefined);
  });

  it('SensoryResponder gives up at once when told to stop', async () => {
    const stopped = new AbortController();
    stopped.abort();
    await expect(new SensoryResponder().generateReply({ channel: 'web', text: 'hello', signal: stopped.signal })).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The page's audio conversion
// ---------------------------------------------------------------------------------------------------------------------------------

import { Downsampler, floatToPcm16, level, pcm16ToFloat } from '../src/ui/services/voicePcm.js';

describe('the page\'s audio conversion', () => {
  const sine = (rate: number, hz: number, seconds: number, amplitude = 0.5): Float32Array => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate) * amplitude);

  it('turns a 48 kHz microphone into 16 kHz speech audio of the same length and loudness', () => {
    const down = new Downsampler(48_000);
    const out = down.push(sine(48_000, 220, 1));
    expect(out.length).toBeGreaterThan(15_990);
    expect(out.length).toBeLessThanOrEqual(16_000);
    const rms = Math.sqrt(Array.from(out).reduce((n, v) => n + (v / 32768) ** 2, 0) / out.length);
    expect(rms).toBeCloseTo(0.5 / Math.SQRT2, 1);
  });

  it('gives the same audio however the input is cut into blocks (the audio thread hands over 128 samples at a time)', () => {
    const input = sine(44_100, 300, 0.5);
    const whole = new Downsampler(44_100).push(input);
    const piecewise = new Downsampler(44_100);
    const parts: number[] = [];
    for (let at = 0; at < input.length; at += 128) parts.push(...piecewise.push(input.subarray(at, at + 128)));
    // The same samples; the tail may be one short while the last block waits for its end
    expect(parts.slice(0, whole.length - 2)).toEqual(Array.from(whole).slice(0, whole.length - 2));
  });

  it('converts between floats and 16-bit integers without wrapping', () => {
    expect(Array.from(floatToPcm16(Float32Array.from([0, 1, -1, 2, -2, 0.5])))).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    const back = pcm16ToFloat(floatToPcm16(Float32Array.from([0.25, -0.25])).buffer as ArrayBuffer);
    expect(back[0]).toBeCloseTo(0.25, 3);
    expect(back[1]).toBeCloseTo(-0.25, 3);
    expect(level(Float32Array.from([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(level(new Float32Array(0))).toBe(0);
  });
});

describe('a preference is not "never mind"', () => {
  it('saves a stated preference and not the words people say to take something back', () => {
    const notes = new NoteStore(':memory:');
    useNoteStore(notes);
    const responder = new SensoryResponder();
    expect(responder.recordPreferenceIfDetected('Never mind')).toBe(false);
    expect(responder.recordPreferenceIfDetected('oh never mind, forget it')).toBe(false);
    expect(responder.recordPreferenceIfDetected('I prefer short answers')).toBe(true);
    expect(responder.recordPreferenceIfDetected('never send email without asking me')).toBe(true);
    expect(notes.list({}).map((n) => n.title)).toEqual(expect.arrayContaining(['Preference: I prefer short answers']));
    expect(notes.list({}).some((n) => /never mind/i.test(n.title))).toBe(false);
    useNoteStore(undefined);
  });
});
