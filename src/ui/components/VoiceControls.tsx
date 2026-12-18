import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, IconButton, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from '@mui/material';
import MicRoundedIcon from '@mui/icons-material/MicRounded';
import MicOffRoundedIcon from '@mui/icons-material/MicOffRounded';
import { VoiceClient, voiceSupported, type VoiceRoute, type VoiceUiState } from '../services/voiceClient.js';
import { WaveBuffer } from '../services/voiceWave.js';
import { VoiceFaceOverlay } from './VoiceFaceOverlay.js';
import type { AIState } from './smoothui/components/ai-core.js';

export interface VoiceTurnMeta {
  conversationId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
}

interface Props {
  /** The chat the voice conversation continues; without one, the first thing said starts a new chat. */
  conversationId?: string;
  /** A chat turn was opened by something said: show it (and follow it into a new chat). */
  onTurn: (meta: VoiceTurnMeta) => void;
  /** An answer is complete: the chat can be read again. */
  onSettled: (conversationId?: string) => void;
}

/** Seraph's face shows `done` for a beat after an answer finishes, then settles back with everything else. */
const DONE_FLASH_MS = 900;
/** How long "Didn't catch that" stays up before the caption clears itself. Without this, a mishear is silent and looks like a dead microphone. */
const NO_SPEECH_FLASH_MS = 2500;

const FACE_STATE: Record<VoiceUiState, AIState> = {
  off: 'idle',
  connecting: 'idle',
  idle: 'idle',
  listening: 'listening',
  transcribing: 'thinking',
  thinking: 'thinking',
  speaking: 'streaming',
};

const LABEL: Record<VoiceUiState, string> = {
  off: 'Voice off',
  connecting: 'Starting…',
  idle: 'Starting…',
  listening: 'Listening',
  transcribing: 'Understanding…',
  thinking: 'Thinking…',
  speaking: 'Speaking',
};

/**
 * Talk to Seraph. Hands-free (it hears where you start and stop; speak over it to interrupt it) or push-to-talk (hold the button, or
 * the space bar while nothing is being typed). What is said and answered is part of the chat shown on this page.
 */
export const VoiceControls: React.FC<Props> = ({ conversationId, onTurn, onSettled }) => {
  const [state, setState] = useState<VoiceUiState>('off');
  const [mode, setMode] = useState<'vad' | 'ptt'>('vad');
  const [heard, setHeard] = useState('');
  const [status, setStatus] = useState('');
  const [route, setRoute] = useState<VoiceRoute | undefined>(undefined);
  const [error, setError] = useState('');
  const [level, setLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [said, setSaid] = useState('');
  // A brief "done" flash on Seraph's face after an answer finishes, before it settles back to idle/listening.
  const [justDone, setJustDone] = useState(false);
  // The last moments of the microphone, read by the wave on every animation frame (a state would re-render the page hundreds of times a second)
  const wave = useRef(new WaveBuffer()).current;
  const lastGlow = useRef(0);
  const doneTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noSpeechTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const client = useRef<VoiceClient | null>(null);
  const settledId = useRef<string | undefined>(undefined);
  // The latest props, for a client that outlives a render
  const latest = useRef({ conversationId, onTurn, onSettled });
  latest.current = { conversationId, onTurn, onSettled };

  const supported = voiceSupported();
  const on = state !== 'off';
  const faceState: AIState = error ? 'error' : justDone ? 'done' : FACE_STATE[state];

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
        // The glow on the button needs only a few updates a second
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
    setLevel(0);
    setSpeaking(false);
    setSaid('');
    setJustDone(false);
    clearTimeout(doneTimer.current);
    clearTimeout(noSpeechTimer.current);
    wave.reset();
    setStatus('');
    setRoute(undefined);
  }, [wave]);

  // Space is the push-to-talk key, unless the person is typing
  useEffect(() => {
    if (!on || mode !== 'ptt') return;
    const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    const down = (e: KeyboardEvent) => e.code === 'Space' && !e.repeat && !typing(e.target) && (e.preventDefault(), client.current?.pushToTalk(true));
    const up = (e: KeyboardEvent) => e.code === 'Space' && !typing(e.target) && (e.preventDefault(), client.current?.pushToTalk(false));
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [on, mode]);

  // Leaving the page ends the conversation (and lets go of the microphone)
  useEffect(() => () => {
    void client.current?.stop();
    clearTimeout(doneTimer.current);
    clearTimeout(noSpeechTimer.current);
  }, []);

  if (!supported) {
    return (
      <Tooltip title='This browser cannot capture the microphone here (it needs a secure page such as localhost).'>
        <span>
          <IconButton disabled aria-label='Voice is not available in this browser'>
            <MicOffRoundedIcon />
          </IconButton>
        </span>
      </Tooltip>
    );
  }

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      {!on && (
        <ToggleButtonGroup size='small' exclusive value={mode} onChange={(_e, value) => value && setMode(value)} aria-label='How to talk'>
          <ToggleButton value='vad' sx={{ textTransform: 'none', px: 1 }}>
            Hands-free
          </ToggleButton>
          <ToggleButton value='ptt' sx={{ textTransform: 'none', px: 1 }}>
            Push to talk
          </ToggleButton>
        </ToggleButtonGroup>
      )}
      <Tooltip title={on ? 'Stop voice' : 'Talk to Seraph'}>
        <IconButton
          aria-label={on ? 'Stop voice' : 'Start voice'}
          color={on ? 'error' : 'primary'}
          onClick={() => void (on ? stop() : start())}
          sx={{ boxShadow: on ? `0 0 0 ${Math.round(level * 40)}px rgba(244, 67, 54, 0.25)` : undefined, transition: 'box-shadow 80ms' }}
        >
          <MicRoundedIcon />
        </IconButton>
      </Tooltip>
      {error && !on && (
        <Typography variant='caption' color='error'>
          {error}
        </Typography>
      )}
      <VoiceFaceOverlay
        open={on}
        faceState={faceState}
        amplitude={level}
        label={status && (state === 'thinking' || state === 'transcribing') ? status : LABEL[state]}
        route={route}
        caption={heard || said || undefined}
        captionKind={heard ? 'heard' : 'said'}
        mode={mode}
        canInterrupt={state === 'speaking' || state === 'thinking'}
        error={error || undefined}
        onClose={() => void stop()}
        onInterrupt={() => client.current?.interrupt()}
        onPttDown={() => client.current?.pushToTalk(true)}
        onPttUp={() => client.current?.pushToTalk(false)}
      />
    </Box>
  );
};
