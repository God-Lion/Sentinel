import { describe, it, expect, vi } from 'vitest';
import { ChannelGateway, WebAdapter, type IntentClassifier } from '../src/core/channels/index.js';
import {
  buildVoiceBriefing,
  replyWithoutModel,
  sanitizeVoiceReply,
  statusReply,
  type ChatTurn,
} from '../src/core/channels/reply_pipeline.js';
import { VOICE_NOTE } from '../src/core/channels/chat_prompt.js';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { VoiceSession, type ServerMessage } from '../src/core/voice/session.js';
import { MIC_SAMPLE_RATE, bytesFor } from '../src/core/voice/audio.js';
import { FakeLauncher } from './support/fake_launcher.js';

function makeBoardWithTasks() {
  const store = new BoardStore(':memory:');
  const board = new BoardService({ store, launcher: new FakeLauncher(), artifactsOf: async () => [], log: () => {} });
  const now = Date.now();
  const running = board.create('app', { title: 'Refactor voice VAD pipeline', description: 'Improve VAD' });
  store.update(running.id, { status: 'running' }, now);
  const done = board.create('app', { title: 'Fix Colab KV cache drift', description: 'Align q8_0' });
  store.update(done.id, { status: 'done' }, now);
  const failed = board.create('app', { title: 'Update tsconfig paths', description: 'Hit TS5090' });
  store.update(failed.id, { status: 'failed' }, now);
  return { store, board, running, done, failed };
}

function pcmTone(ms: number, amplitude = 0.25, hz = 300): Buffer {
  const samples = Math.round((ms * MIC_SAMPLE_RATE) / 1000);
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / MIC_SAMPLE_RATE) * amplitude * 32767), i * 2);
  }
  return out;
}

function pcmSilence(ms: number): Buffer {
  return Buffer.alloc(bytesFor(ms, MIC_SAMPLE_RATE));
}

function feedChunks(session: VoiceSession, chunks: Buffer[], chunkBytes = 640): void {
  for (const piece of chunks) {
    for (let at = 0; at < piece.length; at += chunkBytes) {
      session.pushAudio(piece.subarray(at, at + chunkBytes));
    }
  }
}

describe('Voice briefing & anti-help output guard', () => {
  it('routes spoken help to a factual 2-3 sentence voice briefing while preserving typed /help', async () => {
    const { store, board } = makeBoardWithTasks();
    const classifier: IntentClassifier = {
      classify: vi.fn(async () => ({ intent: 'command' as const, command: 'help' })),
    };
    const web = new WebAdapter({ timeoutMs: 2000 });
    const gateway = new ChannelGateway({
      adapters: [web],
      board,
      launcher: new FakeLauncher(),
      intentClassifier: classifier,
      log: () => {},
    });
    await gateway.start();

    try {
      // Spoken help -> factual voice briefing with no slash commands
      const voiceReply = await web.dispatch('what can you do', 'owner', { threadId: 'voice-help', voice: true });
      expect(voiceReply.text).toContain('Refactor voice VAD pipeline');
      expect(voiceReply.text).toContain('Fix Colab KV cache drift');
      expect(voiceReply.text).toContain('Update tsconfig paths');
      expect(voiceReply.text).not.toMatch(/\/help|\/status|\/tasks|•/);

      // Typed /help -> preserves the full command menu
      const typedReply = await web.dispatch('/help', 'owner', { threadId: 'typed-help' });
      expect(typedReply.text).toContain('/help');
      expect(typedReply.text).toContain('/status');
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  it('keeps voice fallback strings free of /help hints and canned filler', async () => {
    const { store, board } = makeBoardWithTasks();
    try {
      const turn = {
        trimmed: 'hello',
        startedAt: Date.now(),
        vitals: {
          state: 'IDLE',
          currentFocus: undefined,
          metabolism: { frontierEnabled: false, energyPercent: 100, spentTodayUsd: 0, dailyBudgetUsd: 5 },
        },
        recordedPref: false,
        board,
        taskMatch: null,
        targetTask: undefined,
        cognitive: { semanticArtifacts: [] },
        memoryText: '',
        isAskingTaskSummary: false,
        isAskingRecentTasks: false,
        isAskingStatus: false,
        primarySnapshot: { topics: [], text: '', sections: [] },
        fromSnapshot: undefined,
        snapshotFor: () => ({ topics: [], text: '', sections: [] }),
      } as unknown as ChatTurn;

      const voiceStatus = statusReply(turn, true);
      expect(voiceStatus).toContain('Refactor voice VAD pipeline');
      expect(voiceStatus).not.toContain('/help');
      expect(voiceStatus).not.toContain('/status');

      const voiceFallback = await replyWithoutModel({ text: 'hello', channel: 'web', voice: true }, turn);
      expect(voiceFallback).toContain('Refactor voice VAD pipeline');
      expect(voiceFallback).not.toContain('/help');
      expect(voiceFallback).not.toContain('Message received:');

      // Typed fallback still includes /help for non-voice text channels
      const typedFallback = await replyWithoutModel({ text: 'hello', channel: 'web', voice: false }, turn);
      expect(typedFallback).toContain('/help');
    } finally {
      store.close();
    }
  });

  it('strengthens VOICE_NOTE and sanitizes slash-command dumps and clichés without mangling grounded answers', () => {
    const { store, board } = makeBoardWithTasks();
    try {
      expect(VOICE_NOTE).toMatch(/slash-command menus/i);
      expect(VOICE_NOTE).toMatch(/executive partner/i);

      // 1. Raw /help dump -> swapped to factual briefing
      const helpDump = [
        'Available commands:',
        '• `/help` — Prints registered commands (/help, /status, /slm, /task, /clear)',
        '• `/status` — Shows pipeline state',
      ].join('\n');
      const cleanedDump = sanitizeVoiceReply(helpDump, board);
      expect(cleanedDump).toBe(buildVoiceBriefing(board));
      expect(cleanedDump).not.toContain('/help');

      // 2. Mixed filler + grounded sentence -> strips only filler sentence, keeps grounded sentence
      const mixed =
        'I have plenty of data and I am ready to jump on a call as your executive partner. Typecheck passed with zero errors on main.';
      expect(sanitizeVoiceReply(mixed, board)).toBe('Typecheck passed with zero errors on main.');

      // 3. Pure grounded technical answer -> untouched
      const technical = 'Ollama is serving gemma4 and qwen3 with q8_0 KV cache and zero offload.';
      expect(sanitizeVoiceReply(technical, board)).toBe(technical);
    } finally {
      store.close();
    }
  });

  it('ignores short VAD blips during thinking without cutting off the active turn', async () => {
    const messages: ServerMessage[] = [];
    const transcribe = vi
      .fn<(...args: any[]) => Promise<{ text: string; confidence: number }>>()
      .mockResolvedValueOnce({ text: 'What is running right now?', confidence: 0.95 })
      .mockResolvedValueOnce({ text: 'should not be transcribed', confidence: 0.95 });

    let finishThinking!: () => void;
    const thinkingDone = new Promise<void>((resolve) => {
      finishThinking = resolve;
    });
    const run = vi.fn(async (_text: string, hooks: { signal: AbortSignal }) => {
      await thinkingDone;
      if (hooks.signal.aborted) throw new Error('aborted');
      return { text: 'Everything is green.' };
    });

    const session = new VoiceSession({
      stt: { name: 'fake-stt', warm: async () => {}, transcribe, close: async () => {} },
      tts: {
        name: 'fake-tts',
        sampleRate: 16_000,
        warm: async () => {},
        synthesize: async () => pcmTone(120, 0.1),
        close: async () => {},
      },
      runner: { run, interrupted: () => {} },
      send: (m) => messages.push(m),
      sendAudio: () => {},
      minInterruptSpeechMs: 350,
      bargeConfirmMs: 850,
      vad: { minSpeechMs: 80, minUtteranceMs: 120, endpointMs: 250 },
    });

    await session.start({ mode: 'vad', bargeIn: true });
    try {
      // Initial normal utterance -> enters 'thinking'
      feedChunks(session, [pcmTone(420), pcmSilence(400)]);
      await vi.waitFor(() => expect(session.currentState).toBe('thinking'), { timeout: 2000 });
      expect(transcribe).toHaveBeenCalledTimes(1);

      // Short 180 ms VAD blip while thinking (< 350 ms minInterruptSpeechMs) -> ignored
      feedChunks(session, [pcmTone(180), pcmSilence(400)]);
      await new Promise((r) => setTimeout(r, 80));

      expect(session.currentState).toBe('thinking');
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(messages.some((m) => m.type === 'interrupted')).toBe(false);

      // Complete the original turn cleanly
      finishThinking();
      await vi.waitFor(() => expect(messages.some((m) => m.type === 'reply_done')).toBe(true), { timeout: 2000 });
      expect(messages.some((m) => m.type === 'interrupted')).toBe(false);
    } finally {
      session.close();
    }
  });
});
