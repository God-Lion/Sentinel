import type { SttEngine, TtsEngine } from './engines.js';
import type { VadOptions } from './vad.js';

export type VoiceState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking';

export type ServerMessage =
  | { type: 'ready'; protocol: 1; micRate: number; speechRate: number; engines: { stt: string | null; tts: string | null }; mode: 'vad' | 'ptt'; bargeIn: boolean; problems: string[] }
  | { type: 'state'; state: VoiceState; responseId?: string }
  | { type: 'vad'; speaking: boolean; level: number }
  /** Seraph is about to say something unprompted (a notice, the greeting): the words, for the page to show. */
  | { type: 'announce'; text: string; responseId?: string }
  | { type: 'transcript'; text: string; confidence?: number; ms: number; partial?: boolean; speculativeIntent?: string; responseId?: string; traceId?: string }
  | { type: 'no_speech'; heard?: string; responseId?: string }
  | { type: 'status'; stage: string; text: string; responseId?: string }
  | { type: 'reply'; delta: string; responseId?: string; traceId?: string }
  | { type: 'reply_done'; text: string; spoken: string; responseId?: string; traceId?: string }
  | { type: 'turn'; conversationId?: string; userMessageId?: string; assistantMessageId?: string; responseId?: string; traceId?: string }
  | { type: 'audio_end'; responseId?: string; traceId?: string }
  | { type: 'interrupted'; reason: string; action?: 'interrupt'; responseId?: string }
  /** Turn the voice down (a person may be speaking over it) or back up (it was not a person). An `interrupted` also turns it back up. */
  | { type: 'duck'; ducked: boolean }
  | { action: 'interrupt'; type?: 'interrupted'; reason?: string; responseId?: string }
  | { type: 'error'; message: string; recoverable: boolean; responseId?: string }
  | { type: 'pong' };

export interface TurnHooks {
  /** Unified OTLP trace ID spanning STT → intent → lane wait → TTFT → TTS first chunk. */
  traceId?: string;
  onToken(delta: string): void;
  onStatus(status: { stage: string; text: string }): void;
  /** The chat turn exists (its question is saved): which conversation it is in, so a page can show it at once. */
  onOpened?(meta: { conversationId?: string; userMessageId?: string; assistantMessageId?: string }): void;
  /** Fires when the person speaks over the answer or leaves. */
  signal: AbortSignal;
}

export interface TurnOutcome {
  text: string;
  traceId?: string;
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
  /** How long to wait for the rest of a sentence that sounds unfinished before answering it. Default 1500 (`VOICE_CONTINUATION_MS`). */
  continuationMs?: number;
  /** When an answer has not begun this long after the question, a short "one moment" is said so the line is not silent. 0 never. Default 2500 (`VOICE_FILLER_MS`). */
  fillerAfterMs?: number;
  /** Has the model read the start of its prompt, so the first question is answered from its cache. */
  prime?: () => Promise<unknown>;
  /** After each answer, once the line is quiet: has the model read the start of its prompt again if that has changed since. */
  reprime?: () => Promise<unknown>;
  /** Say the "one moment" phrases once when the session opens and keep their audio. */
  cacheFillers?: boolean;
  /** How long a person must keep talking over the answer before it is stopped for good. Default 850 (`VOICE_BARGE_CONFIRM_MS`). */
  bargeConfirmMs?: number;
  /** Minimum speech duration in ms required for a VAD `speech_end` event to interrupt an active turn. Default 350 (`VOICE_MIN_INTERRUPT_SPEECH_MS`). */
  minInterruptSpeechMs?: number;
}

export interface Turn {
  id: number;
  responseId: string;
  traceId: string;
  control: AbortController;
  dead: boolean;
  shown: string;
  synthesized: string;
  /** When the person stopped talking, for how long they waited for the first sound. */
  speechEndedAt: number;
  sttStartedAt?: number;
  transcriptionDoneAt?: number;
  /** When a filler ("one moment") was first heard, if one was needed. */
  fillerAt?: number;
  firstTokenAt?: number;
  firstChunkAt?: number;
  firstAudioAt?: number;
}

/** The sentences said while the answer is being worked out, in turn. */
export const HOLDING_PHRASES = ['One moment.', 'Let me check.', 'Just a second.'];
/** A person held for the rest of a sentence at most this often and this long. */
export const MAX_HOLDS = 2;
export const MAX_HOLD_MS = 6000;
/** If the recognizer never reports back for an utterance that interrupted a hold, the held text is answered after this. */
export const HOLD_SAFETY_MS = 15_000;
export const AUDIO_CHUNK_BYTES = 16 * 1024;
/** Pieces of speech kept while the recognizer is busy. */
export const MAX_BACKLOG = 4;
