import { useCallback, useEffect, useRef, useState } from 'react';
import { VoiceClient, voiceSupported, type VoiceRoute, type VoiceUiState } from '../services/voiceClient.js';
import { WaveBuffer } from '../services/voiceWave.js';
import type { AIState } from '../components/smoothui/components/ai-core.js';

export interface VoiceTurnMeta {
  conversationId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
}

export interface UseVoiceSessionOptions {
  conversationId?: string;
  onTurn: (meta: VoiceTurnMeta) => void;
  onSettled: (conversationId?: string) => void;
}

const DONE_FLASH_MS = 900;
const NO_SPEECH_FLASH_MS = 2500;

export const VOICE_FACE_STATE: Record<VoiceUiState, AIState> = {
  off: 'idle',
  connecting: 'idle',
  idle: 'idle',
  listening: 'listening',
  transcribing: 'thinking',
  thinking: 'thinking',
  speaking: 'streaming',
};

export const VOICE_STATE_LABEL: Record<VoiceUiState, string> = {
  off: 'Voice off',
  connecting: 'Starting…',
  idle: 'Starting…',
  listening: 'Listening',
  transcribing: 'Understanding…',
  thinking: 'Thinking…',
  speaking: 'Speaking',
};

export interface VoiceSession {
  supported: boolean;
  on: boolean;
  state: VoiceUiState;
  mode: 'vad' | 'ptt';
  setMode: (mode: 'vad' | 'ptt') => void;
  heard: string;
  said: string;
  status: string;
  route?: VoiceRoute;
  error: string;
  level: number;
  speaking: boolean;
  faceState: AIState;
  label: string;
  wave: WaveBuffer;
  canInterrupt: boolean;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  interrupt: () => void;
  pushToTalk: (active: boolean) => void;
}

/**
 * Manages a live voice session (microphone capture, waveform buffer, transcripts, and state transitions)
 * so the sticky bottom dock, top progress strip, and optional orb overlay stay synchronized.
 */
export function useVoiceSession({ conversationId, onTurn, onSettled }: UseVoiceSessionOptions): VoiceSession {
  const [state, setState] = useState<VoiceUiState>('off');
  const [mode, setMode] = useState<'vad' | 'ptt'>('vad');
  const [heard, setHeard] = useState('');
  const [status, setStatus] = useState('');
  const [route, setRoute] = useState<VoiceRoute | undefined>(undefined);
  const [error, setError] = useState('');
  const [level, setLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [said, setSaid] = useState('');
  const [justDone, setJustDone] = useState(false);

  const wave = useRef(new WaveBuffer()).current;
  const lastGlow = useRef(0);
  const doneTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noSpeechTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const client = useRef<VoiceClient | null>(null);
  const settledId = useRef<string | undefined>(undefined);
  const latest = useRef({ conversationId, onTurn, onSettled });
  latest.current = { conversationId, onTurn, onSettled };

  const supported = voiceSupported();
  const on = state !== 'off';
  const faceState: AIState = error ? 'error' : justDone ? 'done' : VOICE_FACE_STATE[state];
  const label = status && (state === 'thinking' || state === 'transcribing') ? status : VOICE_STATE_LABEL[state];
  const canInterrupt = state === 'speaking' || state === 'thinking';

  const start = useCallback(async () => {
    setError('');
    setHeard('');
    setSaid('');
    wave.reset();
    const voice = new VoiceClient({
      onState: (s) => {
        setState(s);
        if (s === 'listening') {
          setStatus('');
          setRoute(undefined);
        }
      },
      onTranscript: (text) => {
        setHeard(text);
        setSaid('');
      },
      onSpeaking: (value) => setSpeaking(value),
      onAnnounce: (text) => setSaid(text),
      onNoSpeech: () => {
        setHeard('');
        setSaid("Didn't catch that — try again.");
        clearTimeout(noSpeechTimer.current);
        noSpeechTimer.current = setTimeout(() => setSaid(''), NO_SPEECH_FLASH_MS);
      },
      onReply: () => undefined,
      onReplyDone: () => {
        setJustDone(true);
        clearTimeout(doneTimer.current);
        doneTimer.current = setTimeout(() => setJustDone(false), DONE_FLASH_MS);
        latest.current.onSettled(settledId.current ?? latest.current.conversationId);
      },
      onTurn: (meta) => {
        if (meta.conversationId) settledId.current = meta.conversationId;
        latest.current.onTurn(meta);
      },
      onStatus: (text, nextRoute) => {
        setStatus(text);
        if (nextRoute) setRoute(nextRoute);
      },
      onError: (message) => setError(message),
      onLevel: (value) => {
        wave.push(value);
        const now = performance.now();
        if (now - lastGlow.current > 80) {
          lastGlow.current = now;
          setLevel(value);
        }
      },
    });
    client.current = voice;
    await voice.start({ mode, conversationId: latest.current.conversationId });
  }, [mode, wave]);

  const stop = useCallback(async () => {
    const voice = client.current;
    client.current = null;
    await voice?.stop();
    setState('off');
    setLevel(0);
    setSpeaking(false);
    setSaid('');
    setHeard('');
    setJustDone(false);
    clearTimeout(doneTimer.current);
    clearTimeout(noSpeechTimer.current);
    wave.reset();
    setStatus('');
    setRoute(undefined);
  }, [wave]);

  const interrupt = useCallback(() => {
    client.current?.interrupt();
  }, []);

  const pushToTalk = useCallback((active: boolean) => {
    client.current?.pushToTalk(active);
  }, []);

  // Space is the push-to-talk key, unless the person is typing
  useEffect(() => {
    if (!on || mode !== 'ptt') return;
    const typing = (target: EventTarget | null) =>
      target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    const down = (e: KeyboardEvent) =>
      e.code === 'Space' && !e.repeat && !typing(e.target) && (e.preventDefault(), client.current?.pushToTalk(true));
    const up = (e: KeyboardEvent) =>
      e.code === 'Space' && !typing(e.target) && (e.preventDefault(), client.current?.pushToTalk(false));
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [on, mode]);

  useEffect(
    () => () => {
      void client.current?.stop();
      clearTimeout(doneTimer.current);
      clearTimeout(noSpeechTimer.current);
    },
    []
  );

  return {
    supported,
    on,
    state,
    mode,
    setMode,
    heard,
    said,
    status,
    route,
    error,
    level,
    speaking,
    faceState,
    label,
    wave,
    canInterrupt,
    start,
    stop,
    interrupt,
    pushToTalk,
  };
}
