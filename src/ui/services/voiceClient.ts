import { apiUrl } from './apiClient.js';
import { reconnectWithBackoff } from './reconnect.js';
import { Downsampler, MIC_RATE, PcmPlayer, level, pcm16ToFloat } from './voicePcm.js';
import type { ServerMessage, VoiceState } from '../../core/voice/session.js';

export type { ServerMessage, VoiceState };

/** What the page shows: the session's own states, and the two before it exists. */
export type VoiceUiState = 'off' | 'connecting' | VoiceState;

export type VoiceRoute = 'chat' | 'clarify' | 'board' | 'command';

export interface VoiceHandlers {
  onState(state: VoiceUiState): void;
  /** What was heard, once the person has finished speaking. */
  onTranscript(text: string): void;
  /** The answer as it is written. */
  onReply(delta: string): void;
  onReplyDone(): void;
  /** A chat turn was opened or ended: which conversation it is in. */
  onTurn(meta: { conversationId?: string; userMessageId?: string; assistantMessageId?: string }): void;
  /** The stage of an answer that is being worked out ("Checking the system..."). */
  onStatus(text: string, route?: VoiceRoute): void;
  onError(message: string): void;
  /** The microphone level, 0..1, for a meter. */
  onLevel(level: number): void;
  /** The person started or stopped speaking (as the server's voice detector hears it; the key being held in push-to-talk). */
  onSpeaking(speaking: boolean): void;
  /** Seraph is about to say something unprompted (the greeting, a notice): the words. */
  onAnnounce(text: string): void;
  /** The recognizer heard too little, or was not confident enough to act on it: without this, a mishear is silent and looks like a dead microphone. */
  onNoSpeech(): void;
}

export interface VoiceStartOptions {
  conversationId?: string;
  /** `vad`: hands-free, the server hears where you start and stop. `ptt`: push-to-talk. */
  mode: 'vad' | 'ptt';
  /** Have Seraph speak first. Default: yes when hands-free, no with push-to-talk. */
  greet?: boolean;
}

/** The microphone side runs in a worklet (its own audio thread), which only hands the samples back. */
const WORKLET = `
class MicCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor('mic-capture', MicCapture);
`;

/** Routine tracing, tagged so it is easy to filter in devtools; hidden under the console's default "Verbose" filter. */
const log = (...args: unknown[]): void => console.debug('[voice]', ...args);

function socketUrl(): string {
  const url = new URL(apiUrl('/voice/ws'), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/** Whether this browser can capture and play audio at all. */
export const voiceSupported = (): boolean => typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && typeof AudioWorkletNode !== 'undefined' && typeof WebSocket !== 'undefined';

/**
 * One voice conversation from the browser: the microphone goes up as 16 kHz PCM, Seraph's voice comes back as PCM and is played as it
 * arrives, sentence after sentence. Speaking over it, or pressing the stop button, silences it at once.
 */
export class VoiceClient {
  private socket?: WebSocket;
  private context?: AudioContext;
  private stream?: MediaStream;
  private capture?: AudioWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private resampler?: Downsampler;
  private pending: Int16Array[] = [];
  private pendingSamples = 0;
  private speechRate = 22_050;
  private player?: PcmPlayer;
  private bargeIn = false;
  private state: VoiceUiState = 'off';
  private mode: 'vad' | 'ptt' = 'vad';
  private ptt = false;
  private options?: VoiceStartOptions;
  /** The conversation this session is in, so a new connection carries on in it. */
  private conversationId?: string;
  private reconnecting = false;

  constructor(private readonly handlers: VoiceHandlers) {}

  get active(): boolean {
    return this.state !== 'off';
  }

  private setState(state: VoiceUiState): void {
    if (this.state === state) return;
    log(`state: ${this.state} -> ${state}`);
    this.state = state;
    this.handlers.onState(state);
  }

  async start(options: VoiceStartOptions): Promise<void> {
    if (this.active) return;
    log('start', options);
    this.setState('connecting');
    this.mode = options.mode;
    this.options = options;
    this.conversationId = options.conversationId;
    try {
      // Echo cancellation is what lets the person talk over Seraph without Seraph hearing itself
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 16000, // Align with Whisper/Sherpa STT expectations
        },
      });
      this.bargeIn = this.stream.getAudioTracks()[0]?.getSettings().echoCancellation === true;
      log(`microphone open, bargeIn=${this.bargeIn}`);
      this.context = new AudioContext();
      this.player = new PcmPlayer(this.context, this.speechRate);
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      try {
        await this.context.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      this.resampler = new Downsampler(this.context.sampleRate);
      this.source = this.context.createMediaStreamSource(this.stream);
      this.capture = new AudioWorkletNode(this.context, 'mic-capture');
      this.capture.port.onmessage = (event: MessageEvent<Float32Array>) => this.heard(event.data);
      // Connected to nothing: the microphone must not play through the speakers
      this.source.connect(this.capture);
      await this.open(options);
    } catch (err) {
      const message = err instanceof DOMException && err.name === 'NotAllowedError' ? 'The microphone is blocked: allow it for this page and try again.' : ((err as Error)?.message ?? 'Could not start the voice channel.');
      console.error('[voice] start failed:', err);
      this.handlers.onError(message);
      await this.stop();
    }
  }

  private open(options: VoiceStartOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(socketUrl());
      socket.binaryType = 'arraybuffer';
      this.socket = socket;
      socket.onopen = () => {
        log('socket open');
        socket.send(JSON.stringify({ type: 'start', mode: options.mode, bargeIn: this.bargeIn, greet: options.greet ?? options.mode === 'vad', ...(options.conversationId && { conversationId: options.conversationId }) }));
      };
      socket.onerror = () => {
        console.error('[voice] socket error');
        reject(new Error('Could not reach the voice channel on the server.'));
      };
      socket.onclose = (event) => {
        log(`socket closed: code=${event.code} reason=${event.reason || '(none)'}`);
        reject(new Error('The voice channel closed before it was ready.'));
        // Stopped on purpose, or replaced by a newer connection: nothing to do
        if (this.socket !== socket || !this.active) return;
        // Refused (1008: not allowed from here) is final; anything else (the server restarting is a 1006) is worth another try
        if (event.code === 1008 || event.code === 1000) return void this.stop();
        void this.reconnect();
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== 'string') return this.play(event.data as ArrayBuffer);
        let message: ServerMessage;
        try {
          message = JSON.parse(event.data);
        } catch {
          console.error('[voice] unparsable message:', event.data);
          return;
        }
        if ((message as any).action === 'interrupt') {
          this.silence();
        }
        if (message.type === 'ready') resolve();
        this.received(message);
      };
    });
  }

  /** The connection dropped while the microphone is still open: the server may be restarting, so the same conversation is resumed on a new one. */
  private async reconnect(): Promise<void> {
    if (this.reconnecting || !this.options) return;
    this.reconnecting = true;
    this.silence();
    this.ptt = false;
    this.setState('connecting');
    this.handlers.onStatus('Connection lost - reconnecting...');
    try {
      const options = { ...this.options, greet: false, conversationId: this.conversationId ?? this.options.conversationId };
      const back = await reconnectWithBackoff(() => this.open(options), { wanted: () => this.active });
      if (back) return void this.handlers.onStatus('');
      if (this.active) {
        this.handlers.onError('Lost the connection to the server.');
        await this.stop();
      }
    } finally {
      this.reconnecting = false;
    }
  }

  private received(message: ServerMessage): void {
    if (message.type === 'error') console.error(`[voice] server error: ${message.message}${message.recoverable ? '' : ' (fatal)'}`);
    else log(`<- ${message.type}`, message);
    switch (message.type) {
      case 'ready':
        this.speechRate = message.speechRate;
        this.player?.setSpeechRate(message.speechRate);
        return;
      case 'state':
        return this.setState(message.state);
      case 'vad':
        return this.handlers.onSpeaking(message.speaking);
      case 'announce':
        return this.handlers.onAnnounce(message.text);
      case 'transcript':
        return this.handlers.onTranscript(message.text);
      case 'no_speech':
        return this.handlers.onNoSpeech();
      case 'status': {
        const stage = typeof message.stage === 'string' ? message.stage : '';
        const route = stage.startsWith('route:') ? (stage.slice(6) as VoiceRoute) : undefined;
        return this.handlers.onStatus(message.text, route);
      }
      case 'reply':
        return this.handlers.onReply(message.delta);
      case 'reply_done':
        return this.handlers.onReplyDone();
      case 'turn':
        if (message.conversationId) this.conversationId = message.conversationId;
        return this.handlers.onTurn(message);
      case 'interrupted':
        return this.silence();
      case 'duck':
        return this.player?.duck(message.ducked);
      case 'error':
        this.handlers.onError(message.message);
        return;
      default:
    }
  }

  // ---- microphone ----

  private heard(block: Float32Array): void {
    this.handlers.onLevel(level(block));
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.resampler) return;
    // Nothing is sent while Seraph speaks unless the browser cancels the echo, and in push-to-talk only while the key is down
    if (this.state === 'speaking' && !this.bargeIn) return;
    if (this.mode === 'ptt' && !this.ptt) return;
    const pcm = this.resampler.push(block);
    if (pcm.length === 0) return;
    this.pending.push(pcm);
    this.pendingSamples += pcm.length;
    // Frames of about 40 ms: fewer messages than the audio thread's 3 ms blocks, and still prompt
    if (this.pendingSamples >= (MIC_RATE * 40) / 1000) this.flushMic();
  }

  private flushMic(): void {
    if (this.pendingSamples === 0 || this.socket?.readyState !== WebSocket.OPEN) return;
    const joined = new Int16Array(this.pendingSamples);
    let at = 0;
    for (const part of this.pending) {
      joined.set(part, at);
      at += part.length;
    }
    this.pending = [];
    this.pendingSamples = 0;
    this.socket.send(joined.buffer);
  }

  // ---- voice ----

  private play(bytes: ArrayBuffer): void {
    this.player?.play(bytes);
  }

  /** Stops what is being played and what is queued immediately. */
  private silence(): void {
    void this.player?.abortPlayback();
  }

  /** Aborts playback instantly and flushes queue. */
  async abortPlayback(): Promise<void> {
    await this.player?.abortPlayback();
  }

  // ---- control ----

  pushToTalk(down: boolean): void {
    if (this.mode !== 'ptt' || this.socket?.readyState !== WebSocket.OPEN) return;
    if (down === this.ptt) return;
    log(`push-to-talk ${down ? 'down' : 'up'}`);
    if (down) this.silence();
    else this.flushMic();
    this.ptt = down;
    this.handlers.onSpeaking(down);
    this.socket.send(JSON.stringify({ type: 'ptt', down }));
  }

  /** Silences Seraph and drops what it was working on. */
  interrupt(): void {
    log('interrupt');
    this.silence();
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'interrupt' }));
  }

  async stop(): Promise<void> {
    log('stop');
    this.silence();
    this.capture?.disconnect();
    this.source?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState <= WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: 'stop' }));
      } catch {
        // closing anyway
      }
      socket.close();
    }
    const context = this.context;
    this.player?.close();
    this.player = undefined;
    this.context = this.capture = this.source = this.stream = this.resampler = undefined;
    this.pending = [];
    this.pendingSamples = 0;
    this.ptt = false;
    this.handlers.onSpeaking(false);
    await context?.close().catch(() => undefined);
    this.setState('off');
  }
}
