/**
 * One voice conversation: microphone audio in, what Seraph says out, and the rules for taking turns.
 *
 *   listening    nobody is talking; audio goes to the voice activity detector (or, with push-to-talk, is kept while the key is down)
 *   transcribing an utterance ended; the recognizer is turning it into text
 *   thinking     the text is a chat message being answered (the same turn as one typed: same history, same commands, same saved chat)
 *   speaking     the answer is being said, a sentence at a time, starting with the first one while the model is still writing the rest
 *
 * Speaking over the answer ("barge-in") is a two-step (floor.ts): the voice is turned down at once; if they keep going, or what they
 * said turns out to be words, the model call is cancelled, what is queued is dropped, the page is told to stop playing, and what they
 * said becomes the next turn. A cough or a "yeah" only turns the voice down for a moment. That is only safe when the page cancels the
 * echo of the speakers (a browser does, when asked); a page that cannot says so, and then nothing is heard while Seraph speaks.
 * Pressing a key (push-to-talk) always interrupts and never mistakes the speakers for a person.
 *
 * A person who has the floor (talking, being understood, about to finish a sentence) is never talked over: an answer that is ready
 * waits, and is dropped if what they said replaces the question. Speech that arrives while the recognizer is busy is kept and
 * understood with the rest.
 *
 * The session knows nothing about sockets, Windows or HTTP: the engines, the way a turn is run and the way messages go out are given
 * to it, which is how it is tested without a microphone.
 */
import os from 'node:os';
import { recordChatStage, recordChatTier } from '../channels/chat_metrics.js';
import { sensoryResponder } from '../channels/sensory_responder.js';
import { telemetryPipeline } from '../telemetry/event_stream.js';
import { MIC_SAMPLE_RATE, pcmMs } from './audio.js';
import type { SttEngine, SttResult, TtsEngine } from './engines.js';
import { correctTranscript } from './lexicon.js';
import { BACKCHANNEL, SentenceChunker, TranscriptAggregator, cleanDisfluencies, isTranscriptNoise, joinHalves, looksUnfinished, plainSpeech, POINTER, punctuateTranscript, SpokenBudget, spokenVersion } from './speech.js';
import { Duck, Floor } from './floor.js';
import { EnergyVad, type VadOptions } from './vad.js';

export type VoiceState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking';

export type ServerMessage =
  | { type: 'ready'; protocol: 1; micRate: number; speechRate: number; engines: { stt: string | null; tts: string | null }; mode: 'vad' | 'ptt'; bargeIn: boolean; problems: string[] }
  | { type: 'state'; state: VoiceState; responseId?: string }
  | { type: 'vad'; speaking: boolean; level: number }
  /** Seraph is about to say something unprompted (a notice, the greeting): the words, for the page to show. */
  | { type: 'announce'; text: string; responseId?: string }
  | { type: 'transcript'; text: string; confidence?: number; ms: number; partial?: boolean; speculativeIntent?: string; responseId?: string }
  | { type: 'no_speech'; heard?: string; responseId?: string }
  | { type: 'status'; stage: string; text: string; responseId?: string }
  | { type: 'reply'; delta: string; responseId?: string }
  | { type: 'reply_done'; text: string; spoken: string; responseId?: string }
  | { type: 'turn'; conversationId?: string; userMessageId?: string; assistantMessageId?: string; responseId?: string }
  | { type: 'audio_end'; responseId?: string }
  | { type: 'interrupted'; reason: string; action?: 'interrupt'; responseId?: string }
  /** Turn the voice down (a person may be speaking over it) or back up (it was not a person). An `interrupted` also turns it back up. */
  | { type: 'duck'; ducked: boolean }
  | { action: 'interrupt'; type?: 'interrupted'; reason?: string; responseId?: string }
  | { type: 'error'; message: string; recoverable: boolean; responseId?: string }
  | { type: 'pong' };

export interface TurnHooks {
  onToken(delta: string): void;
  onStatus(status: { stage: string; text: string }): void;
  /** The chat turn exists (its question is saved): which conversation it is in, so a page can show it at once. */
  onOpened?(meta: { conversationId?: string; userMessageId?: string; assistantMessageId?: string }): void;
  /** Fires when the person speaks over the answer or leaves. */
  signal: AbortSignal;
}

export interface TurnOutcome {
  text: string;
  conversationId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
}

/** How a spoken message becomes a chat turn. */
export interface TurnRunner {
  run(text: string, hooks: TurnHooks): Promise<TurnOutcome>;
  /** The turn was stopped by the person speaking: `shown` is how much of the answer had been written. */
  interrupted?(shown: string): void;
}

export interface VoiceSessionOptions {
  stt?: SttEngine;
  tts?: TtsEngine;
  problems?: string[];
  runner: TurnRunner;
  send: (message: ServerMessage) => void;
  /** PCM16 mono speech at the engine's rate, in pieces. */
  sendAudio: (pcm: Buffer) => void;
  vad?: VadOptions;
  /** The longest answer read aloud, in characters (the rest is in the chat). */
  spokenChars?: number;
  /** An utterance the recognizer is less sure of than this is not acted on. Default 0.12. */
  minConfidence?: number;
  now?: () => number;
  /** The most speech, in ms, sent to the page ahead of what it has played (default 3000, VOICE_AUDIO_LEAD_MS; 0 sends each sentence as soon as it is made). */
  audioLeadMs?: number;
  /** Invoked when a barge-in event occurs while agent is speaking. */
  onBargeIn?: () => void;
  /**
   * How long to wait for the rest of a sentence that sounds unfinished ("so could you move", "what are your") before answering it.
   * The silence that ends an utterance (700 ms) is shorter than a breath between two halves of a thought, and each half used to be
   * answered as a question of its own. 0 answers whatever was heard at once. Default 1500 (`VOICE_CONTINUATION_MS`).
   */
  continuationMs?: number;
  /** When an answer has not begun this long after the question, a short "one moment" is said so the line is not silent. 0 never. Default 2500 (`VOICE_FILLER_MS`). */
  fillerAfterMs?: number;
  /** Has the model read the start of its prompt, so the first question is answered from its cache. Called once when the session opens; failures are ignored. */
  prime?: () => Promise<unknown>;
  /** After each answer, once the line is quiet: has the model read the start of its prompt again if that has changed since (a task was made, the board moved). Failures are ignored. */
  reprime?: () => Promise<unknown>;
  /** Say the "one moment" phrases once when the session opens and keep their audio, so saying one later costs no synthesis (default off: the voice engine is busy enough). */
  cacheFillers?: boolean;
  /**
   * How long a person must keep talking over the answer before it is stopped for good. Until then the voice is only turned down, and
   * comes back if they stop without saying anything. 0 stops it the moment they start. Default 850 (`VOICE_BARGE_CONFIRM_MS`).
   */
  bargeConfirmMs?: number;
  /**
   * Minimum speech duration in ms required for a VAD `speech_end` event to interrupt or replace an active
   * `thinking` or `speaking` turn. Shorter blips (coughs, breath pauses, brief clicks) are ignored and restore
   * ducked audio without cutting off the turn. Default 350 (`VOICE_MIN_INTERRUPT_SPEECH_MS`).
   */
  minInterruptSpeechMs?: number;
}

interface Turn {
  id: number;
  responseId: string;
  control: AbortController;
  dead: boolean;
  shown: string;
  synthesized: string;
  /** When the person stopped talking, for how long they waited for the first sound. */
  speechEndedAt: number;
  transcriptionDoneAt?: number;
  /** When a filler ("one moment") was first heard, if one was needed. */
  fillerAt?: number;
  firstTokenAt?: number;
  firstChunkAt?: number;
  firstAudioAt?: number;
}

/** The sentences said while the answer is being worked out, in turn. */
const HOLDING_PHRASES = ['One moment.', 'Let me check.', 'Just a second.'];
/** A person held for the rest of a sentence at most this often and this long. */
const MAX_HOLDS = 2;
const MAX_HOLD_MS = 6000;
/** If the recognizer never reports back for an utterance that interrupted a hold, the held text is answered after this. */
const HOLD_SAFETY_MS = 15_000;
const AUDIO_CHUNK_BYTES = 16 * 1024;
/** Pieces of speech kept while the recognizer is busy. */
const MAX_BACKLOG = 4;

export class VoiceSession {
  private state: VoiceState = 'idle';
  private mode: 'vad' | 'ptt' = 'vad';
  private bargeIn = false;
  private readonly vad: EnergyVad;
  private readonly clock: () => number;
  private readonly minConfidence: number;
  private readonly spokenChars: number;
  private current?: Turn;
  private activeResponseId?: string;
  private currentTranscribeControl?: AbortController;
  private turnSeq = 0;
  private pttDown = false;
  private pttChunks: Buffer[] = [];
  /** When the audio already sent will have finished playing on the page. */
  private playbackEndsAt = 0;
  private playbackTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private started = false;
  private readonly transcriptAccumulator = new TranscriptAggregator();
  private readonly continuationMs: number;
  private readonly fillerAfterMs: number;
  private readonly minInterruptSpeechMs: number;
  /** The most audio sent to the page ahead of what it has played: past that, the next sentence is not made yet. */
  private readonly audioLeadMs: number;
  /** What was heard that sounds unfinished, kept until the rest comes or the wait ends. */
  private held?: { text: string; holds: number; since: number; confidence?: number; timer?: ReturnType<typeof setTimeout> };
  /** The answer just given ended on a question, so "yeah" is an answer and not noise. */
  private lastAskedQuestion = false;
  /** When the person last stopped talking (the voice activity detector's call), where every wait is counted from. */
  private lastSpeechEndAt?: number;
  private readonly fillerPcm = new Map<string, Buffer>();
  /** The voice is turned down while a person may be speaking over it. */
  private readonly duck: Duck;
  /** What Seraph has to say waits here while a person has the floor. */
  private readonly floor: Floor;
  /** The recognizer is working on an utterance; speech that ends meanwhile waits in `backlog`. */
  private recognizing = false;
  private backlog: Buffer[] = [];

  constructor(private readonly options: VoiceSessionOptions) {
    this.vad = new EnergyVad(options.vad);
    this.clock = options.now ?? Date.now;
    this.minConfidence = options.minConfidence ?? 0.12;
    const fromEnv = (name: string, fallback: number) => (process.env[name] !== undefined && Number.isFinite(Number(process.env[name])) ? Math.max(0, Number(process.env[name])) : fallback);
    // About two sentences: Piper speaks ~15 characters a second, and a spoken answer of 300+ kept the person waiting half a minute
    this.spokenChars = options.spokenChars ?? fromEnv('VOICE_SPOKEN_CHARS', 220);
    this.continuationMs = options.continuationMs ?? fromEnv('VOICE_CONTINUATION_MS', 1500);
    this.fillerAfterMs = options.fillerAfterMs ?? fromEnv('VOICE_FILLER_MS', 2500);
    this.minInterruptSpeechMs = options.minInterruptSpeechMs ?? fromEnv('VOICE_MIN_INTERRUPT_SPEECH_MS', 350);
    this.audioLeadMs = options.audioLeadMs ?? fromEnv('VOICE_AUDIO_LEAD_MS', 3000);
    this.floor = new Floor(() => this.userHasFloor(), this.clock);
    this.duck = new Duck({
      confirmMs: options.bargeConfirmMs ?? fromEnv('VOICE_BARGE_CONFIRM_MS', 850),
      talking: () => this.vad.speaking,
      recognizing: () => this.recognizing,
      show: (ducked) => this.options.send({ type: 'duck', ducked }),
      confirm: () => this.confirmBargeIn(),
      changed: () => this.floor.release(),
    });
  }

  get currentState(): VoiceState {
    return this.state;
  }

  get isAgentSpeaking(): boolean {
    return this.state === 'speaking';
  }

  // ---- control ----

  /** Begins: the engines are brought up (the recognizer in the background) and the page is told what it can rely on. */
  async start(settings: { mode?: 'vad' | 'ptt'; bargeIn?: boolean; endpointMs?: number } = {}): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    this.mode = settings.mode === 'ptt' ? 'ptt' : 'vad';
    // Only the page can say it cancels the echo of the speakers; without that, speaking over the answer is off
    this.bargeIn = settings.bargeIn === true;
    if (settings.endpointMs && settings.endpointMs >= 200) this.vad.setEndpointMs(settings.endpointMs);
    const { stt, tts } = this.options;
    if (stt) void stt.warm().catch((err) => this.options.send({ type: 'error', message: `The speech recognizer could not start: ${(err as Error).message}`, recoverable: false }));
    void this.options.prime?.()?.catch(() => undefined);
    try {
      await tts?.warm();
      if (this.options.cacheFillers) void this.prepareFillers();
    } catch (err) {
      this.options.send({ type: 'error', message: `The voice could not start: ${(err as Error).message}`, recoverable: true });
    }
    this.options.send({
      type: 'ready',
      protocol: 1,
      micRate: MIC_SAMPLE_RATE,
      speechRate: tts?.sampleRate ?? 22_050,
      engines: { stt: stt?.name ?? null, tts: tts?.name ?? null },
      mode: this.mode,
      bargeIn: this.bargeIn,
      problems: this.options.problems ?? [],
    });
    this.setState('listening');
  }

  /** Synthesizes the holding phrases ahead, quietly; a failure just means they are made when needed. */
  private async prepareFillers(): Promise<void> {
    const tts = this.options.tts;
    if (!tts || this.fillerAfterMs <= 0) return;
    for (const phrase of HOLDING_PHRASES) {
      if (this.closed) return;
      try {
        const pcm = await tts.synthesize(phrase);
        if (pcm.length > 0) this.fillerPcm.set(plainSpeech(phrase), pcm);
      } catch {
        return;
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dropHeld();
    this.duck.clear();
    this.backlog = [];
    this.stopTurn();
    this.floor.release();
    clearTimeout(this.playbackTimer);
    this.vad.reset();
    this.state = 'idle';
  }

  /** Stops whatever Seraph is saying or working out. Returns whether there was something to stop. */
  interrupt(reason = 'requested'): boolean {
    const turn = this.current;
    const oldResponseId = turn?.responseId ?? this.activeResponseId;
    const playing = this.clock() < this.playbackEndsAt;
    const spokenTokens = turn?.shown ?? turn?.synthesized ?? '';
    const wasLive = Boolean(turn && !turn.dead);
    this.dropHeld();
    this.duck.clear();
    this.stopTurn();
    if (wasLive) this.options.runner.interrupted?.(spokenTokens);
    this.options.send({ type: 'interrupted', reason, action: 'interrupt', responseId: oldResponseId } as any);
    this.setState('listening');
    return true;
  }

  // ---- input ----

  /** Microphone audio: 16 kHz mono PCM16, any chunk size. */
  pushAudio(chunk: Buffer): void {
    if (!this.started || this.closed || this.state === 'idle') return;
    if (this.mode === 'ptt') {
      if (this.pttDown) this.pttChunks.push(chunk);
      return;
    }
    // Without echo cancellation the microphone hears the answer: nothing is listened to until it has been said
    if (this.state === 'speaking' && !this.bargeIn) return;
    for (const event of this.vad.push(chunk)) {
      if (event.type === 'speech_start') {
        // More is coming: whatever was held waits for it
        if (this.held) clearTimeout(this.held.timer);
        this.options.send({ type: 'vad', speaking: true, level: this.vad.level });
        if (this.state === 'speaking') this.duck.start();
      } else if (event.type === 'speech_end') {
        if ((this.state === 'thinking' || this.state === 'speaking') && event.speechMs < this.minInterruptSpeechMs) {
          // Ignore very short VAD blips while thinking/speaking so brief coughs or pauses don't cut off an active turn.
          this.options.send({ type: 'vad', speaking: false, level: this.vad.level });
          this.duck.end();
          if (this.held) this.armHold();
          continue;
        }
        this.options.send({ type: 'vad', speaking: false, level: this.vad.level });
        this.lastSpeechEndAt = this.clock();
        // Recognition can take seconds: if it never reports back, what was held is still answered
        this.armHold(HOLD_SAFETY_MS);
        void this.utterance(event.audio);
      } else {
        // A click or a cough: nothing was said, so a voice turned down for it comes back up
        this.options.send({ type: 'vad', speaking: false, level: this.vad.level });
        this.duck.end();
        if (this.held) this.armHold();
      }
    }
    this.floor.release();
  }

  // ---- taking turns ----

  /** Words were said over the answer (or enough of them): it stops now. */
  private confirmBargeIn(): void {
    this.options.onBargeIn?.();
    this.interrupt('barge_in');
  }

  /** Whether a person is in the middle of something: talking, being recognized, about to finish a sentence. What Seraph has to say waits. */
  private userHasFloor(): boolean {
    return this.mode === 'vad' && (this.vad.speaking || this.recognizing || this.backlog.length > 0 || this.duck.active || Boolean(this.held));
  }

  /** Push-to-talk: the key went down. Interrupts anything being said. */
  pushToTalkDown(): void {
    if (!this.started || this.closed) return;
    if (this.state === 'thinking' || this.state === 'speaking') this.interrupt('push-to-talk');
    this.pttDown = true;
    this.pttChunks = [];
  }

  /** Push-to-talk: the key came up; what was said while it was down is the utterance. */
  pushToTalkUp(): void {
    if (!this.pttDown) return;
    this.pttDown = false;
    const audio = Buffer.concat(this.pttChunks);
    this.pttChunks = [];
    if (pcmMs(audio) < 250) return void this.options.send({ type: 'no_speech' });
    this.lastSpeechEndAt = this.clock();
    void this.utterance(audio);
  }

  /**
   * Says something unprompted (a notice). Only when the line is quiet: never over a person talking or an answer being given.
   * Returns whether it was said.
   */
  async announce(text: string): Promise<boolean> {
    if (!this.started || this.closed || this.state !== 'listening' || this.vad.speaking || this.pttDown || !this.options.tts) return false;
    const spoken = spokenVersion(text, { maxChars: this.spokenChars });
    if (!spoken) return false;
    this.options.send({ type: 'announce', text: plainSpeech(spoken) });
    const turn = this.newTurn();
    this.setState('thinking');
    try {
      await this.speak(turn, [spoken]);
      return true;
    } catch (err) {
      if (!turn.dead) this.options.send({ type: 'error', message: (err as Error).message, recoverable: true });
      return false;
    } finally {
      if (!turn.dead) this.endOfTurn(turn);
    }
  }

  // ---- a turn ----

  private newTurn(): Turn {
    this.stopTurn();
    const id = ++this.turnSeq;
    const responseId = `resp_${id}_${this.clock()}`;
    const turn: Turn = {
      id,
      responseId,
      control: new AbortController(),
      dead: false,
      shown: '',
      synthesized: '',
      // From the person's last word, not from when the words were understood: recognition is part of the wait
      speechEndedAt: this.lastSpeechEndAt ?? this.clock(),
    };
    this.lastSpeechEndAt = undefined;
    this.current = turn;
    this.activeResponseId = responseId;
    return turn;
  }

  /** Ends the turn in progress: nothing more of it is sent, and what it was waiting for is cancelled. */
  private stopTurn(): void {
    const turn = this.current;
    this.current = undefined;
    this.activeResponseId = undefined;
    this.currentTranscribeControl?.abort();
    this.currentTranscribeControl = undefined;
    clearTimeout(this.playbackTimer);
    this.playbackEndsAt = 0;
    this.options.tts?.stop?.();
    this.transcriptAccumulator.reset();
    if (turn && !turn.dead) {
      turn.dead = true;
      turn.control.abort(Object.assign(new Error('The turn was stopped'), { name: 'AbortError' }));
    }
    this.floor.release();
  }

  private setState(state: VoiceState): void {
    if (this.closed || this.state === state) return;
    this.state = state;
    // Tell VAD whether Seraph is speaking so strict barge-in thresholds apply
    this.vad.setAgentSpeaking(state === 'speaking');
    this.options.send({ type: 'state', state });
    this.floor.release();
  }

  private async utterance(audio: Buffer): Promise<void> {
    if (this.closed) return;
    const stt = this.options.stt;
    if (!stt) return void this.options.send({ type: 'error', message: 'There is no speech recognizer to understand you with.', recoverable: false });
    // A person who talks again while the last thing is still being understood: it is kept, and understood with the rest
    if (this.recognizing) {
      this.backlog.push(audio);
      if (this.backlog.length > MAX_BACKLOG) this.backlog.shift();
      return;
    }

    const previousState = this.state;
    const previousTurn = this.current;
    const transcribeCtrl = new AbortController();
    this.currentTranscribeControl = transcribeCtrl;
    this.setState('transcribing');
    try {
      const startedAt = this.clock();
      const heard = await this.recognizeAll(stt, audio, transcribeCtrl, startedAt);
      if (transcribeCtrl.signal.aborted) return;
      this.currentTranscribeControl = undefined;
      this.transcriptAccumulator.push(heard.text, false);
      const ms = this.clock() - startedAt;
      recordChatStage('voice:stt', ms);
      // What was said without its "um"s and stumbles, written the way it would have been typed
      const heardText = punctuateTranscript(cleanDisfluencies(correctTranscript(heard.text)));
      if (!this.understood(heardText, heard.confidence)) {
        return this.dismiss(heardText, previousState, previousTurn);
      }

      // The first half of a sentence and its second half are one question
      const earlier = this.takeHeld();
      // Words were said over the answer: it stops now, whatever it had left (the page flushes what it had already been sent)
      if (this.duck.active) this.confirmBargeIn();
      const text = earlier ? joinHalves(earlier.text, heardText) : heardText;
      if (this.shouldHold(text, earlier)) {
        this.hold(text, earlier, heard.confidence);
        if (previousTurn && !previousTurn.dead && previousState === 'thinking') return this.setState('thinking');
        return this.setState('listening');
      }
      await this.runTurn(text, ms, heard.confidence, transcribeCtrl);
    } catch (err) {
      if (transcribeCtrl.signal.aborted) return;
      this.currentTranscribeControl = undefined;
      this.options.send({ type: 'error', message: (err as Error)?.message ?? String(err), recoverable: true });
      this.duck.end();
      this.stopTurn();
      this.setState('listening');
    }
  }

  /** The recognizer is given the audio, and then whatever was said while it worked: all of it is one thought, understood before anything is answered. */
  private async recognizeAll(stt: SttEngine, audio: Buffer, ctrl: AbortController, startedAt: number): Promise<SttResult> {
    const recognize = (pcm: Buffer) =>
      stt.transcribe(pcm, ctrl.signal, (partial) => {
        if (ctrl.signal.aborted || !partial.text) return;
        this.transcriptAccumulator.push(partial.text, true);
        const corrected = correctTranscript(partial.text);
        const precomputed = isTranscriptNoise(corrected, { allowBackchannel: true }) ? undefined : sensoryResponder.precomputeStreamRouting(partial.text);
        this.options.send({
          type: 'transcript',
          text: corrected,
          ms: this.clock() - startedAt,
          partial: true,
          ...(partial.confidence !== undefined && { confidence: partial.confidence }),
          ...(precomputed && { speculativeIntent: precomputed.intent }),
        });
      });
    this.recognizing = true;
    try {
      let heard = await recognize(audio);
      while (!ctrl.signal.aborted && this.backlog.length > 0) {
        const more = await recognize(Buffer.concat(this.backlog.splice(0)));
        const confidence = heard.confidence !== undefined && more.confidence !== undefined ? Math.min(heard.confidence, more.confidence) : (more.confidence ?? heard.confidence);
        heard = { ...heard, text: `${heard.text} ${more.text}`.trim(), ...(confidence !== undefined && { confidence }) };
      }
      return heard;
    } finally {
      this.recognizing = false;
    }
  }

  /** What was heard is nothing to act on: whatever was in progress carries on. */
  private dismiss(heardText: string, previousState: VoiceState, previousTurn: Turn | undefined): void {
    this.options.send({ type: 'no_speech', ...(heardText && { heard: heardText }) });
    this.lastSpeechEndAt = undefined;
    // Someone mid-sentence who coughed or trailed off is still waited for, then answered
    this.armHold();
    // The voice comes back up, and an answer that was waiting for them is said
    this.duck.end();
    if (previousTurn && !previousTurn.dead && this.current === previousTurn) {
      this.setState(previousState);
      this.floor.release();
      return;
    }
    if (!this.held) this.stopTurn();
    this.setState('listening');
  }

  /** Whether what was heard is something to act on: words, not a hesitation, not a nod (unless the last answer asked something). */
  private understood(text: string, confidence: number | undefined): boolean {
    return !isTranscriptNoise(text, { confidence, minConfidence: this.minConfidence, allowBackchannel: Boolean(this.held || this.lastAskedQuestion) });
  }

  /** The answer for what was said: the question is shown as heard, then a turn is begun. */
  private async runTurn(text: string, ms: number, confidence: number | undefined, transcribeCtrl?: AbortController): Promise<void> {
    this.options.send({ type: 'transcript', text, ...(confidence !== undefined && { confidence }), ms });
    let turn: Turn | undefined;
    try {
      turn = this.newTurn();
      turn.transcriptionDoneAt = this.clock();
      await this.answer(turn, text);
    } catch (err: any) {
      if (transcribeCtrl?.signal.aborted) return;
      if (this.currentTranscribeControl === transcribeCtrl) {
        this.currentTranscribeControl = undefined;
      }
      if (turn?.dead || err?.name === 'AbortError' || err?.message === 'The turn was stopped') {
        return;
      }
      this.options.send({ type: 'error', message: err?.message ?? String(err), recoverable: true, responseId: turn?.responseId });
      this.stopTurn();
      this.setState('listening');
    }
  }

  // ---- unfinished sentences ----

  /** Whether to wait for more: the words sound like the first half of a sentence, and the person has not already been waited for long. */
  private shouldHold(text: string, earlier: VoiceSession['held']): boolean {
    if (this.continuationMs <= 0 || this.mode !== 'vad') return false;
    if ((earlier?.holds ?? 0) >= MAX_HOLDS || (earlier && this.clock() - earlier.since > MAX_HOLD_MS)) return false;
    return looksUnfinished(text);
  }

  /** Keeps what was heard for `continuationMs`; the page sees it as it is so far. */
  private hold(text: string, earlier: VoiceSession['held'], confidence?: number): void {
    this.options.send({ type: 'transcript', text, ms: 0, partial: true });
    this.held = { text, holds: (earlier?.holds ?? 0) + 1, since: earlier?.since ?? this.clock(), confidence };
    this.armHold();
  }

  /** (Re)starts the wait for the rest of what is held. */
  private armHold(ms = this.continuationMs): void {
    const held = this.held;
    if (!held) return;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => void this.commitHeld(), ms);
    held.timer.unref?.();
  }

  private takeHeld(): VoiceSession['held'] {
    const held = this.held;
    if (held) clearTimeout(held.timer);
    this.held = undefined;
    this.floor.release();
    return held;
  }

  private dropHeld(): void {
    this.takeHeld();
  }

  /** The wait is over and nothing more came: what was heard is the question. */
  private async commitHeld(): Promise<void> {
    // Something new is being understood right now: it joins what is held, or ends the wait itself
    if (!this.held || this.closed || this.recognizing) return;
    const held = this.takeHeld()!;
    const cleaned = held.text.replace(/[\s,;:-]+$/, '').trim();
    if (!cleaned || !this.understood(cleaned, held.confidence)) return;
    await this.runTurn(cleaned, 0, held.confidence);
  }

  private async answer(turn: Turn, text: string): Promise<void> {
    this.setState('thinking');
    const chunker = new SentenceChunker({
      minChars: 18,
      maxBufferingMs: 500,
      now: this.clock,
    });
    const queue = this.speaker(turn);
    let streamed = false;
    let opened = false;
    // A streamed answer is shown whole but only its first sentences are said, as with a written one
    const budget = new SpokenBudget(this.spokenChars);
    const say = (sentence: string): void => void (budget.take(sentence) && queue.add(sentence));
    // An answer that is slow to begin is preceded by a short "one moment", so the person is not left to wonder whether they were heard
    const holding = this.fillerAfterMs > 0 && this.options.tts
      ? setTimeout(() => {
          if (turn.dead || turn.firstTokenAt || turn.firstChunkAt || turn.firstAudioAt !== undefined) return;
          queue.add(HOLDING_PHRASES[turn.id % HOLDING_PHRASES.length], true);
        }, this.fillerAfterMs)
      : undefined;
    holding?.unref?.();

    const outcome = await this.options.runner.run(text, {
      signal: turn.control.signal,
      onOpened: (meta) => {
        if (turn.dead) return;
        opened = true;
        this.options.send({ type: 'turn', ...meta, responseId: turn.responseId });
      },
      onStatus: (status) => !turn.dead && this.options.send({ type: 'status', ...status, responseId: turn.responseId }),
      onToken: (delta) => {
        if (turn.dead) return;
        streamed = true;
        turn.shown += delta;
        if (!turn.firstTokenAt) {
          turn.firstTokenAt = this.clock();
        }
        this.options.send({ type: 'reply', delta, responseId: turn.responseId });
        for (const sentence of chunker.push(delta)) {
          if (!turn.firstChunkAt) {
            turn.firstChunkAt = this.clock();
            if (chunker.bufferingDelayMs !== undefined) {
              recordChatStage('voice:buffering', chunker.bufferingDelayMs);
            }
          }
          say(sentence);
        }
      },
    }).finally(() => clearTimeout(holding));
    if (turn.dead) return;
    // An answer that was not written word by word (a reply from the system's own data) is shown whole and summarised for the ear
    let spoken: string;
    if (streamed) {
      for (const sentence of chunker.flush()) {
        turn.firstChunkAt ??= this.clock();
        say(sentence);
      }
      if (budget.capped) queue.add(POINTER);
      spoken = budget.spoken;
    } else {
      spoken = spokenVersion(outcome.text, { maxChars: this.spokenChars });
      this.options.send({ type: 'reply', delta: outcome.text, responseId: turn.responseId });
      // A sentence at a time, like a streamed answer: the first is heard while the rest is still being made, not after all of it
      if (spoken) {
        const sentences = new SentenceChunker({ minChars: 18 });
        for (const sentence of [...sentences.push(`${spoken} `), ...sentences.flush()]) queue.add(sentence);
      }
    }
    if (!opened) this.options.send({ type: 'turn', ...(outcome.conversationId && { conversationId: outcome.conversationId }), ...(outcome.userMessageId && { userMessageId: outcome.userMessageId }), ...(outcome.assistantMessageId && { assistantMessageId: outcome.assistantMessageId }), responseId: turn.responseId });
    this.lastAskedQuestion = /\?[\s"')\]]*$/.test(outcome.text.trim());
    await queue.drain();
    if (turn.dead) return;
    this.options.send({ type: 'reply_done', text: outcome.text, spoken: plainSpeech(spoken), responseId: turn.responseId });
    this.endOfTurn(turn);
  }

  /** Says the sentences one after another, nothing else. */
  private async speak(turn: Turn, sentences: string[]): Promise<void> {
    const queue = this.speaker(turn);
    for (const sentence of sentences) queue.add(sentence);
    await queue.drain();
  }

  /**
   * Bounded producer-consumer queue turning sentences into audio in order.
   * Keeps active synthesis to 1 task at a time with a max backlog of 3 chunks
   * to balance CPU load alongside local SLMs and background daemons.
   */
  private speaker(turn: Turn, maxPending = 3): { add(sentence: string, filler?: boolean): void; drain(): Promise<void> } {
    const tts = this.options.tts;
    const pendingText: Array<{ text: string; filler: boolean }> = [];
    let activeSynthesis: Promise<void> = Promise.resolve();
    let isProcessing = false;

    const processQueue = async () => {
      if (isProcessing || turn.dead || !tts) return;
      isProcessing = true;
      try {
        while (pendingText.length > 0 && !turn.dead) {
          const { text: sentence, filler } = pendingText.shift()!;
          const text = plainSpeech(sentence);
          if (!text || turn.dead) continue;
          // Once the real answer has begun, a "one moment" that was still waiting its turn is no longer true
          if (filler && (turn.firstTokenAt || turn.firstAudioAt !== undefined)) continue;
          // ... and nobody is told to wait while they are the one talking
          if (filler && this.userHasFloor()) continue;
          // The voice is not made far ahead of what has been played: a barge-in would throw it away, and the CPU is wanted by the model
          if (!filler) await this.audioLead(turn);
          if (turn.dead) break;
          try {
            const pcm = (filler && this.fillerPcm.get(text)) || (await tts.synthesize(text, turn.control.signal));
            // Made, but not said over a person: it waits until they are done (and is dropped if what they said replaces the question)
            if (!turn.dead && pcm.length > 0) await this.floor.wait(() => turn.dead || this.closed);
            if (!turn.dead && pcm.length > 0) {
              if (!filler) turn.synthesized += (turn.synthesized ? ' ' : '') + sentence;
              this.emitAudio(turn, pcm, filler);
            }
          } catch (err: any) {
            if (!turn.dead && err?.name !== 'AbortError') {
              this.options.send({ type: 'error', message: `Could not say that: ${err?.message ?? err}`, recoverable: true, responseId: turn.responseId });
            }
          }
        }
      } finally {
        isProcessing = false;
      }
    };

    return {
      add: (sentence, filler = false) => {
        if (!tts || turn.dead) return;
        // Bounded queue: when the voice falls behind, new text joins the last waiting chunk (fewer, longer syntheses) - nothing is dropped
        const last = pendingText[pendingText.length - 1];
        if (pendingText.length >= maxPending && last && !last.filler && !filler) {
          last.text += ` ${sentence}`;
        } else {
          pendingText.push({ text: sentence, filler });
        }
        activeSynthesis = activeSynthesis.then(() => processQueue());
      },
      drain: async () => {
        await activeSynthesis;
        while (pendingText.length > 0 && !turn.dead) {
          await processQueue();
        }
      },
    };
  }

  /** Resolves when no more than `audioLeadMs` of what was sent is still unplayed, or the turn ends. Never delays the first sentence. */
  private audioLead(turn: Turn): Promise<void> {
    const wait = this.playbackEndsAt - this.clock() - this.audioLeadMs;
    if (this.audioLeadMs <= 0 || wait <= 0 || turn.dead) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const signal = turn.control.signal;
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      // Not unref'd: something is waiting on this, it ends by itself within `wait` and at once if the turn is stopped
      const timer = setTimeout(done, wait);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private emitAudio(turn: Turn, pcm: Buffer, filler = false): void {
    const rate = this.options.tts?.sampleRate ?? 22_050;
    if (filler) {
      // Heard, but it is not the answer: the wait for the answer is still being counted
      turn.fillerAt ??= this.clock();
      this.setState('speaking');
    } else if (turn.firstAudioAt === undefined) {
      turn.firstAudioAt = this.clock();
      this.setState('speaking');
      // How long the person waited from their last word to the first sound
      const ttfa = turn.firstAudioAt - turn.speechEndedAt;
      recordChatTier('voice', ttfa);

      // Emit voice latency telemetry metrics event
      let avgCpuLoad = 0;
      try {
        const cpus = os.cpus();
        if (cpus.length > 0) {
          avgCpuLoad = cpus.reduce((acc, cpu) => {
            const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
            return acc + (total > 0 ? (total - cpu.times.idle) / total : 0);
          }, 0) / cpus.length;
        }
      } catch {
        // Fallback if cpus() fails
      }

      telemetryPipeline.emitVoiceLatencyMetrics({
        responseId: turn.responseId,
        t0_vad_speech_end_ms: turn.speechEndedAt,
        t1_stt_transcription_ms: turn.transcriptionDoneAt ?? turn.speechEndedAt,
        t3_first_token_ms: turn.firstTokenAt,
        t4_first_chunk_ms: turn.firstChunkAt,
        t5_first_tts_audio_ms: turn.firstAudioAt,
        t6_ttfa_ms: ttfa,
        buffering_delta_ms: turn.firstChunkAt && turn.firstTokenAt ? turn.firstChunkAt - turn.firstTokenAt : undefined,
        cpu_load: Number(avgCpuLoad.toFixed(3)),
      });
    }
    for (let at = 0; at < pcm.length; at += AUDIO_CHUNK_BYTES) this.options.sendAudio(pcm.subarray(at, at + AUDIO_CHUNK_BYTES));
    // Sent faster than it is played: the page plays it in order, so it ends when everything before it and this have played
    this.playbackEndsAt = Math.max(this.playbackEndsAt, this.clock()) + pcmMs(pcm, rate);
  }

  /** The answer is complete and sent; the turn is over once the page has played it. */
  private endOfTurn(turn: Turn): void {
    if (turn.dead) return;
    this.options.send({ type: 'audio_end', responseId: turn.responseId });
    const wait = Math.max(0, this.playbackEndsAt - this.clock());
    clearTimeout(this.playbackTimer);
    this.playbackTimer = setTimeout(() => {
      if (this.current === turn && !turn.dead) {
        this.current = undefined;
        this.activeResponseId = undefined;
        // Someone talking over the end of it is being understood: that, not silence, is what the line is doing
        if (this.state !== 'transcribing') this.setState('listening');
        if (!this.userHasFloor()) void this.options.reprime?.()?.catch(() => undefined);
      }
    }, wait);
    this.playbackTimer.unref?.();
  }
}
