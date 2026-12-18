import React, { useRef, useState } from 'react';
import { Box, Chip, Fade, IconButton, Modal, Tooltip, Typography } from '@mui/material';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import AIOrbFace from './smoothui/components/ai-orb-face.js';
import type { AIState } from './smoothui/components/ai-core.js';

interface Props {
  open: boolean;
  faceState: AIState;
  /** Microphone level, 0..1. */
  amplitude: number;
  label: string;
  route?: 'chat' | 'clarify' | 'board' | 'command';
  caption?: string;
  captionKind: 'heard' | 'said';
  mode: 'vad' | 'ptt';
  /** Seraph is speaking or thinking: the face can be clicked to stop it. */
  canInterrupt: boolean;
  error?: string;
  /** Ends the voice conversation and closes the overlay (also fires on Escape or a click outside the face). */
  onClose: () => void;
  onInterrupt: () => void;
  /** Push-to-talk, held by pressing the face (or the Space bar, handled outside this component). */
  onPttDown: () => void;
  onPttUp: () => void;
}

/**
 * The hands-free screen: Seraph's face fills the view, the way ChatGPT's mobile voice mode does. The orb already
 * tracks the pointer on its own (`gaze` defaults to on), so moving the mouse across the whole overlay is enough —
 * nothing here has to wire that up.
 */
export const VoiceFaceOverlay: React.FC<Props> = ({ open, faceState, amplitude, label, route, caption, captionKind, mode, canInterrupt, error, onClose, onInterrupt, onPttDown, onPttUp }) => {
  // Local only: a pressed look while the face is held for push-to-talk. The actual mic gating lives in VoiceClient.
  const [pressed, setPressed] = useState(false);
  const lastInterruptAt = useRef(0);

  const triggerInterrupt = (e?: React.SyntheticEvent) => {
    e?.stopPropagation();
    if (mode !== 'vad' || !canInterrupt) return;
    const now = Date.now();
    if (now - lastInterruptAt.current < 300) return;
    lastInterruptAt.current = now;
    onInterrupt();
  };

  const press = () => {
    if (mode !== 'ptt') return;
    setPressed(true);
    onPttDown();
  };
  const release = () => {
    if (mode !== 'ptt' || !pressed) return;
    setPressed(false);
    onPttUp();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeAfterTransition
      slotProps={{ backdrop: { sx: { backgroundColor: 'rgba(4, 7, 15, 0.94)', backdropFilter: 'blur(8px)' } } }}
    >
      <Fade in={open}>
        <Box sx={{ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3, px: 3, outline: 'none' }}>
          <Tooltip title='End voice mode'>
            <IconButton aria-label='End voice mode' onClick={onClose} sx={{ position: 'absolute', top: 20, right: 20, color: 'rgba(255,255,255,0.75)' }}>
              <CloseRoundedIcon />
            </IconButton>
          </Tooltip>

          <Box
            role='button'
            tabIndex={0}
            aria-label={mode === 'ptt' ? `${label}. Hold to talk` : canInterrupt ? `${label}. Tap orb to stop` : label}
            aria-pressed={mode === 'ptt' ? pressed : canInterrupt}
            data-testid='voice-orb-action'
            onClick={mode === 'vad' && canInterrupt ? triggerInterrupt : (e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && mode === 'vad' && canInterrupt) {
                e.preventDefault();
                triggerInterrupt(e);
              }
            }}
            onMouseDown={press}
            onMouseUp={release}
            onMouseLeave={release}
            onTouchStart={press}
            onTouchEnd={release}
            sx={{
              cursor: mode === 'ptt' || canInterrupt ? 'pointer' : 'default',
              transform: pressed ? 'scale(0.96)' : 'scale(1)',
              transition: 'transform 120ms ease-out',
              userSelect: 'none',
              borderRadius: '50%',
              outline: 'none',
              '&:focus-visible': { boxShadow: '0 0 0 3px rgba(183, 166, 255, 0.55)' },
            }}
          >
            <AIOrbFace amplitude={amplitude} aria-label={label} size={240} state={faceState} />
          </Box>

          <Typography variant='h6' sx={{ color: 'rgba(255,255,255,0.85)', fontWeight: 600 }}>
            {label}
          </Typography>

          {route && (
            <Chip
              size='small'
              label={`Route: ${route}`}
              sx={{
                color: 'rgba(255,255,255,0.85)',
                borderColor: 'rgba(255,255,255,0.28)',
                backgroundColor: 'rgba(255,255,255,0.08)',
                textTransform: 'capitalize',
              }}
              variant='outlined'
            />
          )}

          {caption && (
            <Typography
              variant='body1'
              sx={{ color: 'rgba(255,255,255,0.65)', maxWidth: 480, textAlign: 'center', fontStyle: captionKind === 'said' ? 'italic' : 'normal' }}
            >
              {captionKind === 'heard' ? `“${caption}”` : caption}
            </Typography>
          )}

          {error && (
            <Typography variant='body2' color='error'>
              {error}
            </Typography>
          )}

          {mode === 'ptt' ? (
            <Typography variant='caption' sx={{ color: 'rgba(255,255,255,0.5)' }}>
              Hold the face (or Space) to talk
            </Typography>
          ) : canInterrupt ? (
            <Typography variant='caption' sx={{ color: 'rgba(255,255,255,0.42)' }}>
              Tap orb to stop
            </Typography>
          ) : null}
        </Box>
      </Fade>
    </Modal>
  );
};
