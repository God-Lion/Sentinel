/**
 * The spoken round trip as the server runs it, measured: speech goes in over the voice WebSocket (real voice-activity detection), is
 * "recognized" (scripted: no microphone, no speech engine), becomes a chat turn through the real gateway, intent classifier, prompt
 * builders and the live local models, and the answer comes back as audio (a stand-in voice with a modeled cost, about Piper's: 200 ms
 * plus 6 ms per character). Everything between "the person stopped talking" and "the first sound arrived" is real except the recognizer
 * and the voice.
 *
 *   npx tsx scripts/bench_voice_e2e.ts [board.db] [rounds]
 *
 * It runs twice, with the machine idle and with three busy processes standing in for background agents (a 4-core CPU). Nothing is written
 * to your data: the board is a copy and the chat is in memory. Read the table as milliseconds from the end of speech to: the first reply
 * text, the first sound (a "one moment" counts), and the first sound of the answer itself.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { ChannelGateway, WebAdapter } from '../src/core/channels/index.js';
import { classifierFromEnv } from '../src/core/channels/intent_classifier.js';
import { ChatStore, useChatStore } from '../src/core/chat/store.js';
import { MIC_SAMPLE_RATE } from '../src/core/voice/audio.js';
import { AdaptiveFullDuplexVad } from '../src/core/voice/adaptive_vad.js';
import { EnergyVad } from '../src/core/voice/vad.js';
import type { VoiceEngines } from '../src/core/voice/engines.js';
import { VOICE_WS_PATH, attachVoiceSocket } from '../src/core/voice/ws.js';
import { getDbDir } from '../src/core/utils/sqlite_file.js';

try {
  process.loadEnvFile('.env');
} catch {
  // no .env: the defaults
}

const makeTone = (ms: number, amp = 0.25, freq = 220): Buffer => {
  const n = Math.round((ms / 1000) * MIC_SAMPLE_RATE);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / MIC_SAMPLE_RATE) * amp * 32767), i * 2);
  return out;
};
const makeQuiet = (ms: number, noiseAmp = 0): Buffer => {
  const n = Math.round((ms / 1000) * MIC_SAMPLE_RATE);
  const out = Buffer.alloc(n * 2);
  if (noiseAmp > 0) {
    for (let i = 0; i < n; i++) {
      const sample = Math.sin(i * 12.9898) * noiseAmp;
      out.writeInt16LE(Math.round(sample * 32767), i * 2);
    }
  }
  return out;
};

if (process.argv.includes('--synthetic')) {
  interface SyntheticResult {
    scenario: string;
    staticMetric: string;
    adaptiveMetric: string;
    details: Record<string, number | string | boolean>;
  }
  const results: SyntheticResult[] = [];
  const FRAME_BYTES = Math.round((20 / 1000) * MIC_SAMPLE_RATE) * 2;
  const pushFrames = (
    vad: { push(c: Buffer): Array<{ type: string; speechMs?: number }> },
    buf: Buffer,
    onFrame?: (offsetMs: number, evs: Array<{ type: string; speechMs?: number }>) => void,
    startMs = 0
  ) => {
    const out: Array<{ atMs: number; type: string; speechMs?: number }> = [];
    for (let off = 0; off < buf.length; off += FRAME_BYTES) {
      const slice = buf.subarray(off, Math.min(buf.length, off + FRAME_BYTES));
      const evs = vad.push(slice);
      const atMs = startMs + ((off / FRAME_BYTES) + 1) * 20;
      onFrame?.(atMs, evs);
      for (const e of evs) out.push({ atMs, ...e });
    }
    return out;
  };

  // Scenario 1: short utterance turn-end latency
  {
    const sVad = new EnergyVad();
    const aVad = new AdaptiveFullDuplexVad();
    const sig = Buffer.concat([makeQuiet(200), makeTone(500, 0.22), makeQuiet(1200)]);
    const sEnd = pushFrames(sVad, sig).find((e) => e.type === 'speech_end')?.atMs;
    const aEnd = pushFrames(aVad, sig).find((e) => e.type === 'speech_end')?.atMs;
    const sLat = sEnd !== undefined ? sEnd - 700 : -1;
    const aLat = aEnd !== undefined ? aEnd - 700 : -1;
    results.push({
      scenario: '1. Short utterance turn-end latency',
      staticMetric: `${sLat} ms`,
      adaptiveMetric: `${aLat} ms`,
      details: { staticLatencyMs: sLat, adaptiveLatencyMs: aLat },
    });
  }

  // Scenario 2: intra-phrase natural pause retention (180 ms pause inside sentence)
  {
    const sVad = new EnergyVad();
    const aVad = new AdaptiveFullDuplexVad();
    const sig = Buffer.concat([makeQuiet(200), makeTone(400, 0.22), makeQuiet(180), makeTone(400, 0.22), makeQuiet(1200)]);
    const sEnds = pushFrames(sVad, sig).filter((e) => e.type === 'speech_end').length;
    const aEnds = pushFrames(aVad, sig).filter((e) => e.type === 'speech_end').length;
    results.push({
      scenario: '2. Intra-phrase natural pause retention',
      staticMetric: `${sEnds} utterance(s)`,
      adaptiveMetric: `${aEnds} utterance(s)`,
      details: { staticUtterances: sEnds, adaptiveUtterances: aEnds },
    });
  }

  // Scenario 3: TTS speaker echo rejection with AEC (must have 0 false-positive barge-ins)
  {
    const sVad = new EnergyVad();
    const aVad = new AdaptiveFullDuplexVad();
    sVad.setAgentSpeaking(true);
    aVad.setAgentSpeaking(true);
    const echo = makeTone(900, 0.14);
    const sFp = pushFrames(sVad, echo).filter((e) => e.type === 'speech_start').length;
    let aFp = 0;
    for (let off = 0; off < echo.length; off += FRAME_BYTES) {
      const slice = echo.subarray(off, Math.min(echo.length, off + FRAME_BYTES));
      aVad.feedTtsReference(slice);
      aFp += aVad.push(slice).filter((e) => e.type === 'speech_start').length;
    }
    const metrics = aVad.getMetrics();
    results.push({
      scenario: '3. TTS speaker echo rejection (AEC)',
      staticMetric: `${sFp} false positive(s)`,
      adaptiveMetric: `${aFp} false positive(s) (${metrics.echoSuppressedFrames} suppressed)`,
      details: { staticFalsePositives: sFp, adaptiveFalsePositives: aFp, echoSuppressedFrames: metrics.echoSuppressedFrames },
    });
    if (aFp !== 0) {
      console.error('Synthetic AEC benchmark failed: falsePositiveBargeIns =', aFp);
      process.exit(1);
    }
  }

  // Scenario 4: true user barge-in confirm latency + atomic buffer purge bytes
  {
    const sVad = new EnergyVad();
    const aVad = new AdaptiveFullDuplexVad();
    sVad.setAgentSpeaking(true);
    aVad.setAgentSpeaking(true);
    const ttsEcho = makeTone(800, 0.08);
    const userBarge = makeTone(800, 0.35, 310);
    const sStart = pushFrames(sVad, userBarge).find((e) => e.type === 'speech_start')?.atMs ?? -1;
    let aStart = -1;
    for (let off = 0; off < userBarge.length; off += FRAME_BYTES) {
      aVad.feedTtsReference(ttsEcho.subarray(off, Math.min(ttsEcho.length, off + FRAME_BYTES)));
      const evs = aVad.push(userBarge.subarray(off, Math.min(userBarge.length, off + FRAME_BYTES)));
      if (aStart < 0 && evs.some((e) => e.type === 'speech_start')) aStart = ((off / FRAME_BYTES) + 1) * 20;
    }
    const purgedBytes = aVad.purgeBuffers();
    results.push({
      scenario: '4. True barge-in confirm + atomic purge',
      staticMetric: `${sStart} ms`,
      adaptiveMetric: `${aStart} ms (purged ${purgedBytes} B)`,
      details: { staticConfirmMs: sStart, adaptiveConfirmMs: aStart, purgedBytes },
    });
  }

  console.log('\nSynthetic VAD Benchmark (offline CI): Static EnergyVad vs AdaptiveFullDuplexVad');
  console.log('Scenario'.padEnd(42), 'Static'.padEnd(22), 'Adaptive');
  console.log('-'.repeat(96));
  for (const row of results) {
    console.log(row.scenario.padEnd(42), row.staticMetric.padEnd(22), row.adaptiveMetric);
  }
  console.log('\nJSON:', JSON.stringify({ mode: 'synthetic', ok: true, results }));
  process.exit(0);
}

const source = process.argv[2] ?? process.env.PIPELINE_BOARD_DB?.trim() ?? join(getDbDir(), 'board.db');
const rounds = Number(process.argv[3] ?? 1);
const copy = join(mkdtempSync(join(tmpdir(), 'bench-e2e-')), 'board.db');
copyFileSync(source, copy);
useBoardService(new BoardService({ store: new BoardStore(copy), launcher: {} as any, artifactsOf: async () => [], log: () => undefined }));
useChatStore(new ChatStore(':memory:'));

const SPEECH_RATE = 22_050;
const QUESTIONS = [
  'What are you working on today?',
  'Tell me something interesting about whales.',
  'Which tasks failed last night?',
  'So could you move a task from backlog to to do',
  'What do you think about the weather?',
  'How is the backlog looking?',
];

const tone = (ms: number): Buffer => {
  const n = Math.round((ms / 1000) * MIC_SAMPLE_RATE);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / MIC_SAMPLE_RATE) * 0.25 * 32767), i * 2);
  return out;
};
const quiet = (ms: number): Buffer => Buffer.alloc(Math.round((ms / 1000) * MIC_SAMPLE_RATE) * 2);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let asked = 0;
const engines = (): VoiceEngines => ({
  problems: [],
  stt: { name: 'scripted-stt', warm: async () => undefined, transcribe: async () => ({ text: QUESTIONS[asked++ % QUESTIONS.length] }), close: async () => undefined },
  tts: {
    name: 'modeled-tts',
    sampleRate: SPEECH_RATE,
    warm: async () => undefined,
    synthesize: async (text) => {
      await sleep(200 + 6 * text.length);
      return Buffer.alloc(Math.round((Math.min(4000, 60 * text.length) / 1000) * SPEECH_RATE) * 2);
    },
    close: async () => undefined,
  },
  close: async () => undefined,
});

const web = new WebAdapter({ timeoutMs: 60_000 });
const gateway = new ChannelGateway({ adapters: [web], intentClassifier: classifierFromEnv(), log: () => undefined });
await gateway.start();
const server = http.createServer();
const voice = attachVoiceSocket(server, { gateway, engines, greeting: () => undefined });
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;

interface Row {
  said: string;
  replyMs?: number;
  soundMs?: number;
  answerMs?: number;
  filler: boolean;
  words: string;
}

interface Entry {
  at: number;
  msg?: any;
  audio?: boolean;
}

async function conversation(label: string): Promise<Row[]> {
  const rows: Row[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}${VOICE_WS_PATH}`, { headers: { 'x-pipeline-client': 'ui' } });
  const log: Entry[] = [];
  ws.on('message', (data, isBinary) => log.push(isBinary ? { at: performance.now(), audio: true } : { at: performance.now(), msg: JSON.parse(String(data)) }));
  await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)));
  ws.send(JSON.stringify({ type: 'start', mode: 'vad', bargeIn: false, greet: false }));
  const until = async (pred: () => boolean, ms: number) => {
    const end = performance.now() + ms;
    while (!pred()) {
      if (performance.now() > end) throw new Error('timed out');
      await sleep(10);
    }
  };
  await until(() => log.some((l) => l.msg?.type === 'ready'), 10_000);
  // The session primes the model as it opens; a person takes a moment to start talking too
  await sleep(2500);
  for (let r = 0; r < rounds; r++) {
    for (let q = 0; q < QUESTIONS.length; q++) {
      const lastState = () => [...log].reverse().find((l) => l.msg?.type === 'state')?.msg?.state;
      await until(() => lastState() === 'listening', 90_000).catch(() => undefined);
      const from = log.length;
      for (const piece of [quiet(200), tone(900), quiet(1100)]) {
        for (let at = 0; at < piece.length; at += 640) ws.send(piece.subarray(at, at + 640));
        await sleep(40);
      }
      await until(() => log.slice(from).some((l) => l.msg?.type === 'vad' && l.msg.speaking === false), 5000);
      const endAt = log.slice(from).find((l) => l.msg?.type === 'vad' && l.msg.speaking === false)!.at;
      await until(() => log.slice(from).some((l) => ['audio_end', 'error', 'no_speech'].includes(l.msg?.type)), 90_000).catch(() => undefined);
      const mine = log.slice(from);
      const firstReply = mine.find((l) => l.msg?.type === 'reply');
      const firstSound = mine.find((l) => l.audio);
      const done = mine.find((l) => l.msg?.type === 'reply_done');
      // A sound that came before any reply text was the "one moment"; the answer's own sound is the first one at or after the reply text
      const fillerSounded = Boolean(firstSound && firstReply && firstSound.at < firstReply.at);
      const answerSound = firstReply ? mine.find((l) => l.audio && l.at >= firstReply.at) : fillerSounded ? undefined : firstSound;
      rows.push({
        said: QUESTIONS[(asked - 1 + QUESTIONS.length * 1000) % QUESTIONS.length],
        replyMs: firstReply ? Math.round(firstReply.at - endAt) : undefined,
        soundMs: firstSound ? Math.round(firstSound.at - endAt) : undefined,
        answerMs: answerSound ? Math.round(answerSound.at - endAt) : undefined,
        filler: fillerSounded,
        words: String(done?.msg?.text ?? mine.find((l) => l.msg?.type === 'error')?.msg?.message ?? '(no answer)').replace(/\s+/g, ' ').slice(0, 60),
      });
      await sleep(300);
    }
  }
  ws.close();
  console.log(`\n${label}`);
  console.log('said'.padEnd(46), 'reply'.padStart(7), 'sound'.padStart(7), 'answer'.padStart(7), ' filler  answer text');
  for (const row of rows) {
    console.log(row.said.padEnd(46), String(row.replyMs ?? '-').padStart(7), String(row.soundMs ?? '-').padStart(7), String(row.answerMs ?? '-').padStart(7), `  ${row.filler ? 'yes' : '-'}    ${row.words}`);
  }
  const med = (pick: (r: Row) => number | undefined) => {
    const xs = rows.map(pick).filter((x): x is number => x !== undefined).sort((a, b) => a - b);
    return xs.length ? xs[Math.floor(xs.length / 2)] : NaN;
  };
  console.log(`median ms: first reply text ${med((r) => r.replyMs)}, first sound ${med((r) => r.soundMs)}, first sound of the answer ${med((r) => r.answerMs)}`);
  return rows;
}

function burn(count: number): ChildProcess[] {
  return Array.from({ length: count }, () => spawn(process.execPath, ['-e', 'for(;;){}'], { stdio: 'ignore' }));
}

console.log(`Voice round trip, ${QUESTIONS.length} questions x ${rounds} round(s); models: ${process.env.SECONDARY_SLM_MODEL} (Ollama) and ${process.env.PRIMARY_SLM_MODEL} (LM Studio); voice goes to ${process.env.VOICE_SLM_PROVIDER ?? 'ollama'} first`);
await conversation('Machine idle');
const burners = burn(3);
await sleep(1500);
await conversation('Three background processes burning CPU');
for (const b of burners) b.kill();
await voice.close();
await gateway.stop();
process.exit(0);
