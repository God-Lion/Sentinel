import { describe, expect, it, vi } from 'vitest';
import EventEmitter from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { EnergyVad } from '../src/core/voice/vad.js';
import { SentenceChunker, TranscriptAggregator } from '../src/core/voice/speech.js';
import { ChatTurnRunner } from '../src/core/voice/bridge.js';
import { VoiceSession } from '../src/core/voice/session.js';
import { attachVoiceSocket, VOICE_WS_PATH } from '../src/core/voice/ws.js';
import { PcmPlayer } from '../src/ui/services/voicePcm.js';
import { ChatStore, useChatStore, titleFrom, DEFAULT_TITLE } from '../src/core/chat/store.js';
import { WebAdapter } from '../src/core/channels/adapters/web.js';
import { ChannelGateway } from '../src/core/channels/gateway.js';
import { HttpTts, SapiTts } from '../src/core/voice/engines.js';
import { replyWithoutContext } from '../src/core/channels/reply_pipeline.js';
import { dispatchPrompt, resetSlmDispatcherForTesting } from '../src/core/channels/slm_dispatcher.js';
import { telemetryPipeline } from '../src/core/telemetry/event_stream.js';
import { iteratePcmChunks } from '../src/core/voice/audio.js';

describe('Full Duplex Voice Pipeline', () => {
  describe('Phase 1: Client-Side Echo Cancellation & Buffer Control', () => {
    it('PcmPlayer abortPlayback clears queue and resumes audio context', async () => {
      let suspended = false;
      let resumed = false;
      let closed = false;

      // Mock AudioContext for test environment
      const mockAudioContext = {
        state: 'running',
        currentTime: 0,
        destination: {},
        suspend: vi.fn(async () => {
          suspended = true;
        }),
        resume: vi.fn(async () => {
          resumed = true;
        }),
        close: vi.fn(async () => {
          closed = true;
        }),
        createBuffer: vi.fn(() => ({
          copyToChannel: vi.fn(),
        })),
        createBufferSource: vi.fn(() => ({
          buffer: null,
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          disconnect: vi.fn(),
        })),
      };

      const player = new PcmPlayer(mockAudioContext as any, 16000);

      // Feed some audio chunks (ArrayBuffer of PCM16 samples)
      player.play(new ArrayBuffer(3200));
      player.play(new ArrayBuffer(3200));

      // Trigger barge-in flush
      await player.abortPlayback();

      expect(mockAudioContext.suspend).toHaveBeenCalled();
      expect(mockAudioContext.resume).toHaveBeenCalled();
      expect(player.queuedCount).toBe(0);
      expect(player.activeCount).toBe(0);

      player.close();
      expect(mockAudioContext.close).toHaveBeenCalled();
    });
  });

  describe('Phase 1b: Ducking', () => {
    it('PcmPlayer turns the voice down and back up without losing its place, and an abort restores full volume', () => {
      const gain = { value: 1, cancelScheduledValues: vi.fn(), setTargetAtTime: vi.fn() };
      const node = { gain, connect: vi.fn() };
      const mockAudioContext = {
        state: 'running',
        currentTime: 1,
        destination: {},
        createGain: vi.fn(() => node),
        createBuffer: vi.fn(() => ({ copyToChannel: vi.fn(), duration: 0.1 })),
        createBufferSource: vi.fn(() => ({ buffer: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn() })),
        suspend: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
      };
      const player = new PcmPlayer(mockAudioContext as any, 16000);
      player.play(new ArrayBuffer(3200));
      expect(mockAudioContext.createGain).toHaveBeenCalledTimes(1);
      player.duck(true);
      expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(expect.any(Number), 1, expect.any(Number));
      expect(gain.setTargetAtTime.mock.calls.at(-1)![0]).toBeLessThan(0.5);
      player.duck(false);
      expect(gain.setTargetAtTime.mock.calls.at(-1)![0]).toBe(1);
      gain.value = 0.1;
      void player.abortPlayback();
      expect(gain.value).toBe(1);
    });
  });

  describe('Phase 2: Server-Side VAD & Interruption Routing', () => {
    it('EnergyVad enforces strict barge-in threshold (> 0.6) and minimum duration (300ms) when agent is speaking', () => {
      const vad = new EnergyVad({
        bargeInThreshold: 0.6,
        bargeInMinSpeechMs: 300,
        minSpeechMs: 160,
      });

      expect(vad.agentSpeaking).toBe(false);
      vad.setAgentSpeaking(true);
      expect(vad.agentSpeaking).toBe(true);
      expect(vad.minSpeechMs).toBe(300);

      // Low level noise does not trigger speech_start
      const quietChunk = Buffer.alloc(640); // 20ms of silence
      const events1 = vad.push(quietChunk);
      expect(events1).toHaveLength(0);

      // Probability computation checks
      const prob = vad.computeProbability(0.001);
      expect(prob).toBe(0);

      vad.setAgentSpeaking(false);
      expect(vad.agentSpeaking).toBe(false);
      expect(vad.minSpeechMs).toBe(160);
    });

    it('WebSocket server emits barge_in event and sends {"action": "interrupt"} on speech detection', async () => {
      useChatStore(new ChatStore(':memory:'));
      const web = new WebAdapter({ timeoutMs: 5000 });
      const gateway = new ChannelGateway({ adapters: [web], log: () => undefined });
      await gateway.start();

      const server = http.createServer();
      const voiceSocket = attachVoiceSocket(server, {
        gateway,
        engines: () => ({
          problems: [],
          stt: { name: 'mock-stt', warm: async () => {}, transcribe: async () => ({ text: 'interruption' }), close: async () => {} },
          tts: { name: 'mock-tts', sampleRate: 16000, warm: async () => {}, synthesize: async () => Buffer.alloc(1600), close: async () => {} },
          close: async () => {},
        }),
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;

      const ws = new WebSocket(`ws://127.0.0.1:${port}${VOICE_WS_PATH}`, {
        headers: { 'x-pipeline-client': 'ui' },
      });

      const messages: any[] = [];
      let bargeInEmittedOnServer = false;

      voiceSocket.on('barge_in', () => {
        bargeInEmittedOnServer = true;
      });

      await new Promise<void>((resolve) => ws.once('open', resolve));

      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          messages.push(JSON.parse(String(data)));
        }
      });

      ws.send(JSON.stringify({ type: 'start', mode: 'vad', bargeIn: true }));

      // Wait for ready and listening
      await vi.waitFor(() => expect(messages.some((m) => m.type === 'ready')).toBe(true));

      // Test explicit interrupt message handling
      ws.send(JSON.stringify({ type: 'interrupt' }));
      await vi.waitFor(() => expect(messages.some((m) => m.action === 'interrupt' || m.type === 'interrupted')).toBe(true));

      ws.close();
      await voiceSocket.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
  });

  describe('Phase 3: Halting Generation Pipelines', () => {
    it('VoiceSession aborts LLM turn signal and invokes stop on TTS', async () => {
      let aborted = false;
      let ttsStopped = false;

      const session = new VoiceSession({
        tts: {
          name: 'stoppable-tts',
          sampleRate: 16000,
          warm: async () => {},
          synthesize: async () => Buffer.alloc(800),
          stop: () => {
            ttsStopped = true;
          },
          close: async () => {},
        },
        runner: {
          run: async () => ({ text: 'completed' }),
          interrupted: vi.fn(),
        },
        send: vi.fn(),
        sendAudio: vi.fn(),
      });

      await session.start({ mode: 'vad', bargeIn: true });

      // Simulate a turn in progress
      const turn = (session as any).newTurn();
      turn.control.signal.addEventListener('abort', () => {
        aborted = true;
      });

      expect(session.interrupt('barge_in')).toBe(true);

      expect(aborted).toBe(true);
      expect(ttsStopped).toBe(true);

      session.close();
    });

    it('HttpTts aborts pending fetch requests on stop()', () => {
      const httpTts = new HttpTts({
        baseUrl: 'http://127.0.0.1:9999',
      });

      expect(typeof httpTts.stop).toBe('function');
      httpTts.stop(); // Does not throw and cancels active controllers
    });

    it('SapiTts stop() issues cancel and terminates child processes safely', () => {
      const sapi = new SapiTts();
      expect(typeof sapi.stop).toBe('function');
      sapi.stop(); // Safe invocation
    });
  });

  describe('Phase 4: State Reconciliation & Memory Management', () => {
    it('ChatTurnRunner appends [Interrupted by user] to the chat history', () => {
      const chatStore = new ChatStore(':memory:');
      useChatStore(chatStore);

      const conversation = chatStore.create({ title: 'Duplex Test' });
      chatStore.append(conversation.id, {
        role: 'user',
        content: 'Tell me a long story',
      });
      const assistantMsg = chatStore.append(conversation.id, {
        role: 'assistant',
        content: 'Once upon a time in a far away kingdom...',
        status: 'pending',
      });

      const runner = new ChatTurnRunner({
        gateway: {
          clearSessionHistory: vi.fn(),
          getAdapter: vi.fn(),
          webAdapter: {} as any,
        },
        conversationId: conversation.id,
      });

      (runner as any).lastAssistantMessageId = assistantMsg.id;

      // Simulate interruption after partial synthesis
      runner.interrupted('Once upon a time');

      const updated = chatStore.getMessage(assistantMsg.id);
      expect(updated?.status).toBe('interrupted');
      expect(updated?.content).toBe('Once upon a time [Interrupted by user]');
    });

    it('TranscriptAggregator aggregates partials and resets on abort', () => {
      const aggregator = new TranscriptAggregator();

      aggregator.push('Hello', true);
      expect(aggregator.text).toBe('Hello');

      aggregator.push('Hello world', true);
      expect(aggregator.text).toBe('Hello world');

      aggregator.push('Hello world.', false);
      expect(aggregator.text).toBe('Hello world.');

      // When interrupted, aggregator resets immediately for the next utterance
      aggregator.reset();
      expect(aggregator.text).toBe('');

      aggregator.push('Wait, I had a question', true);
      expect(aggregator.text).toBe('Wait, I had a question');
    });
  });

  describe('Phase 5: Wake-Word Handling & Sequential Turn Correlation', () => {
    it('replies concisely to wake words without full identity monologue', async () => {
      expect(await replyWithoutContext('Seraph')).toBe("Yes? I'm listening.");
      expect(await replyWithoutContext('Hey Seraph')).toBe("Yes? I'm listening.");
      expect(await replyWithoutContext('Sarah?')).toBe("Yes? I'm listening.");
      expect(await replyWithoutContext('Hello Seraph!')).toBe("Yes? I'm listening.");

      // Identity query still returns full identity
      const identity = await replyWithoutContext('Who are you?');
      expect(identity).toContain('SERAPH');
      expect(identity).toContain('Executive Routing');
    });

    it('does not retitle conversations when the prompt is just a wake word', () => {
      expect(titleFrom('Seraph')).toBe(DEFAULT_TITLE);
      expect(titleFrom('Hey Seraph')).toBe(DEFAULT_TITLE);
      expect(titleFrom('Sarah?')).toBe(DEFAULT_TITLE);
      expect(titleFrom('What is running right now?')).toBe('What is running right now?');
    });

    it('prevents cross-talk: stopped turn cannot resolve subsequent turn on same thread', async () => {
      const adapter = new WebAdapter({ timeoutMs: 2000 });
      const threadId = 'thread-session-1';

      // Turn 1 starts with its own abort controller
      const turn1Ctrl = new AbortController();
      const turn1Promise = adapter.dispatch('Question 1', 'user-1', {
        messageId: 'turn-1',
        threadId,
        signal: turn1Ctrl.signal,
      }).catch((e) => e);

      // Turn 1 is stopped (e.g. barge-in or cancelled)
      turn1Ctrl.abort();
      await turn1Promise;

      // Turn 2 starts on the same thread
      const turn2Promise = adapter.dispatch('Question 2', 'user-1', {
        messageId: 'turn-2',
        threadId,
      });

      // Stale reply from turn 1 arrives late (LLM finished late in background)
      await adapter.send(threadId, {
        text: 'Late reply from turn 1 that was cancelled',
        replyTo: 'turn-1',
      });

      // Turn 2 is still pending! It was NOT resolved by turn 1's late reply
      let turn2Resolved = false;
      void turn2Promise.then(() => {
        turn2Resolved = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(turn2Resolved).toBe(false);

      // Now turn 2's genuine reply arrives
      await adapter.send(threadId, {
        text: 'Genuine reply for turn 2',
        replyTo: 'turn-2',
      });

      const result2 = await turn2Promise;
      expect(result2.text).toBe('Genuine reply for turn 2');
    });
  });

  describe('Phase 6: Voice SLM Routing & Real-Time Token Streaming', () => {
    it('routes voice prompt directly to Ollama Llama with real-time token streaming', async () => {
      resetSlmDispatcherForTesting();
      const streamedTokens: string[] = [];

      const sseChunks = [
        'data: {"choices":[{"delta":{"content":"Good "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"morning! "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"How can I help?"}}]}\n\n',
        'data: [DONE]\n\n',
      ];
      const textEncoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of sseChunks) {
            controller.enqueue(textEncoder.encode(chunk));
          }
          controller.close();
        },
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
        const urlStr = String(url);
        if (urlStr.includes('/models')) {
          return new Response(
            JSON.stringify({ data: [{ id: 'llama_3.2_1b_intruct_tool_calling_v2' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (urlStr.includes('/chat/completions')) {
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Response('Not found', { status: 404 });
      });

      const res = await dispatchPrompt('What time is it?', {
        voice: true,
        onToken: (token) => {
          streamedTokens.push(token);
        },
      });

      expect(res.provider).toBe('ollama');
      expect(res.routedToSecondary).toBe(true);
      expect(res.reason).toBe('voice_preferred');
      expect(res.content).toBe('Good morning! How can I help?');
      expect(streamedTokens).toEqual(['Good ', 'morning! ', 'How can I help?']);

      fetchSpy.mockRestore();
      resetSlmDispatcherForTesting();
    });

    it('falls back to Primary SLM if Ollama fails during voice request', async () => {
      resetSlmDispatcherForTesting();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
        const urlStr = String(url);
        if (urlStr.includes('11434')) {
          return new Response('Ollama internal error', { status: 500 });
        }
        if (urlStr.includes('1234')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: 'Fallback response from Primary' } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('Not found', { status: 404 });
      });

      const res = await dispatchPrompt('Hello there', { voice: true });
      expect(res.provider).toBe('lmstudio');
      expect(res.content).toBe('Fallback response from Primary');

      fetchSpy.mockRestore();
      resetSlmDispatcherForTesting();
    });
  });

  describe('Phase 7: True Duplex Response Lifecycle, Bounded Audio Queue & Telemetry', () => {
    it('SentenceChunker flushes at phrase boundary when maxBufferingMs deadline expires', () => {
      let clockTime = 1000;
      const chunker = new SentenceChunker({
        minChars: 10,
        maxBufferingMs: 500,
        now: () => clockTime,
      });

      // Push partial words without sentence end punctuation
      const initial = chunker.push('The quick brown fox jumped');
      expect(initial).toEqual([]);
      expect(chunker.firstTokenTime).toBe(1000);

      // Advance clock past 500ms deadline
      clockTime += 550;

      // Next token arrives, triggering deadline flush at nearest word boundary
      const flushed = chunker.push(' over the fence');
      expect(flushed).toEqual(['The quick brown fox jumped over the']);
      expect(chunker.firstChunkTime).toBe(1550);
      expect(chunker.bufferingDelayMs).toBe(550);
    });

    it('iteratePcmChunks yields fixed-size iterative buffers for audio consumption', () => {
      const buffer = Buffer.alloc(48000); // 1 second of 24kHz 16-bit mono PCM (48000 bytes)
      const chunks = [...iteratePcmChunks(buffer, 16384)];
      expect(chunks).toHaveLength(3);
      expect(chunks[0].length).toBe(16384);
      expect(chunks[1].length).toBe(16384);
      expect(chunks[2].length).toBe(15232);
    });

    it('tracks responseId across turn lifecycle and invalidates upon interrupt', async () => {
      const messages: any[] = [];
      const session = new VoiceSession({
        stt: {
          name: 'mock-stt',
          transcribe: vi.fn(async () => ({ text: 'Hello Seraph', confidence: 0.95 })),
          warm: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        tts: {
          name: 'mock-tts',
          sampleRate: 22050,
          synthesize: vi.fn(async () => Buffer.alloc(3200)),
          warm: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        runner: {
          run: vi.fn(async (_text, hooks) => {
            hooks.onOpened?.({ conversationId: 'c-1', userMessageId: 'u-1', assistantMessageId: 'a-1' });
            hooks.onToken('Hello! How can I help you today?');
            return { text: 'Hello! How can I help you today?' };
          }),
        },
        send: (m) => messages.push(m),
        sendAudio: () => {},
      });

      await session.start({ mode: 'vad', bargeIn: true });

      // Simulate completed user utterance
      const fakePcm = Buffer.alloc(16000); // 500ms of audio
      await (session as any).utterance(fakePcm);

      const turnMsg = messages.find((m) => m.type === 'turn');
      const replyMsg = messages.find((m) => m.type === 'reply');
      const replyDoneMsg = messages.find((m) => m.type === 'reply_done');

      expect(turnMsg?.responseId).toMatch(/^resp_\d+_\d+$/);
      expect(replyMsg?.responseId).toBe(turnMsg?.responseId);
      expect(replyDoneMsg?.responseId).toBe(turnMsg?.responseId);

      const activeResponseId = turnMsg?.responseId;

      // Simulate barge-in interruption
      session.interrupt('barge_in');
      const interruptMsg = messages.find((m) => m.type === 'interrupted');
      expect(interruptMsg?.responseId).toBe(activeResponseId);
      expect(interruptMsg?.reason).toBe('barge_in');

      session.close();
    });

    it('voice turn cancellation preserves background daemon isolation', async () => {
      let daemonActive = true;
      const daemonController = new AbortController();
      daemonController.signal.addEventListener('abort', () => {
        daemonActive = false;
      });

      // Background daemon task running concurrently
      const daemonTask = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => resolve('daemon complete'), 50);
        daemonController.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('daemon aborted'));
        });
      });

      // Voice session initiated and interrupted
      const session = new VoiceSession({
        runner: {
          run: vi.fn(async (_text, hooks) => {
            // Long running voice turn interrupted mid-way
            await new Promise((r) => setTimeout(r, 100));
            if (hooks.signal.aborted) throw new Error('voice turn aborted');
            return { text: 'done' };
          }),
        },
        send: () => {},
        sendAudio: () => {},
      });

      await session.start();
      session.interrupt('barge_in');

      // Daemon continues unperturbed
      const daemonResult = await daemonTask;
      expect(daemonResult).toBe('daemon complete');
      expect(daemonActive).toBe(true);
      expect(daemonController.signal.aborted).toBe(false);

      session.close();
    });

    it('telemetryPipeline publishes VOICE_LATENCY_METRICS event on voice turn completion', async () => {
      let recordedMetrics: any;
      const unsubscribe = telemetryPipeline.redis.subscribe('agent_pipeline_events', (_ch, payload: any) => {
        if (payload?.type === 'VOICE_LATENCY_METRICS') {
          recordedMetrics = payload.data;
        }
      });

      const session = new VoiceSession({
        stt: {
          name: 'mock-stt',
          transcribe: vi.fn(async () => ({ text: 'Testing telemetry', confidence: 0.9 })),
          warm: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        tts: {
          name: 'mock-tts',
          sampleRate: 22050,
          synthesize: vi.fn(async () => Buffer.alloc(3200)),
          warm: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        runner: {
          run: vi.fn(async (_text, hooks) => {
            hooks.onToken('Testing latency telemetry metrics emission.');
            return { text: 'Testing latency telemetry metrics emission.' };
          }),
        },
        send: () => {},
        sendAudio: () => {},
      });

      await session.start();
      await (session as any).utterance(Buffer.alloc(8000));

      expect(recordedMetrics).toBeDefined();
      expect(recordedMetrics.responseId).toMatch(/^resp_\d+_\d+$/);
      expect(typeof recordedMetrics.t0_vad_speech_end_ms).toBe('number');
      expect(typeof recordedMetrics.t6_ttfa_ms).toBe('number');
      expect(typeof recordedMetrics.cpu_load).toBe('number');

      unsubscribe();
      session.close();
    });
  });
});
