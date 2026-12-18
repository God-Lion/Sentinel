import React from 'react';
import { Box, IconButton, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from '@mui/material';
import MicRoundedIcon from '@mui/icons-material/MicRounded';
import MicOffRoundedIcon from '@mui/icons-material/MicOffRounded';
import { VoiceFaceOverlay } from './VoiceFaceOverlay.js';
import { useVoiceSession, type VoiceTurnMeta } from '../hooks/useVoiceSession.js';

export type { VoiceTurnMeta };

interface Props {
  /** The chat the voice conversation continues; without one, the first thing said starts a new chat. */
  conversationId?: string;
  /** A chat turn was opened by something said: show it (and follow it into a new chat). */
  onTurn: (meta: VoiceTurnMeta) => void;
  /** An answer is complete: the chat can be read again. */
  onSettled: (conversationId?: string) => void;
}

/**
 * Standalone voice controls wrapper backed by `useVoiceSession`.
 */
export const VoiceControls: React.FC<Props> = ({ conversationId, onTurn, onSettled }) => {
  const voice = useVoiceSession({ conversationId, onTurn, onSettled });

  if (!voice.supported) {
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
      {!voice.on && (
        <ToggleButtonGroup size='small' exclusive value={voice.mode} onChange={(_e, value) => value && voice.setMode(value)} aria-label='How to talk'>
          <ToggleButton value='vad' sx={{ textTransform: 'none', px: 1 }}>
            Hands-free
          </ToggleButton>
          <ToggleButton value='ptt' sx={{ textTransform: 'none', px: 1 }}>
            Push to talk
          </ToggleButton>
        </ToggleButtonGroup>
      )}
      <Tooltip title={voice.on ? 'Stop voice' : 'Talk to Seraph'}>
        <IconButton
          aria-label={voice.on ? 'Stop voice' : 'Start voice'}
          color={voice.on ? 'error' : 'primary'}
          onClick={() => void (voice.on ? voice.stop() : voice.start())}
          sx={{ boxShadow: voice.on ? `0 0 0 ${Math.round(voice.level * 40)}px rgba(244, 67, 54, 0.25)` : undefined, transition: 'box-shadow 80ms' }}
        >
          <MicRoundedIcon />
        </IconButton>
      </Tooltip>
      {voice.error && !voice.on && (
        <Typography variant='caption' color='error'>
          {voice.error}
        </Typography>
      )}
      <VoiceFaceOverlay
        open={voice.on}
        faceState={voice.faceState}
        amplitude={voice.level}
        label={voice.label}
        route={voice.route}
        caption={voice.heard || voice.said || undefined}
        captionKind={voice.heard ? 'heard' : 'said'}
        mode={voice.mode}
        canInterrupt={voice.canInterrupt}
        error={voice.error || undefined}
        onClose={() => void voice.stop()}
        onInterrupt={voice.interrupt}
        onPttDown={() => voice.pushToTalk(true)}
        onPttUp={() => voice.pushToTalk(false)}
      />
    </Box>
  );
};
