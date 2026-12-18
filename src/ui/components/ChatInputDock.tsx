import React, { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Box,
  Chip,
  IconButton,
  Paper,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import AttachFileRoundedIcon from '@mui/icons-material/AttachFileRounded';
import MicRoundedIcon from '@mui/icons-material/MicRounded';
import SendRoundedIcon from '@mui/icons-material/SendRounded';
import StopRoundedIcon from '@mui/icons-material/StopRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import OpenInFullRoundedIcon from '@mui/icons-material/OpenInFullRounded';
import RecordVoiceOverRoundedIcon from '@mui/icons-material/RecordVoiceOverRounded';
import { VoiceWave } from './VoiceWave.js';
import type { VoiceSession } from '../hooks/useVoiceSession.js';

export const DOCK_BASE_HEIGHT = 60;

export interface ChatInputDockProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  busy: boolean;
  attachedIds: string[];
  artifactTitle: (id: string) => string;
  onRemoveAttachment: (id: string) => void;
  onOpenAttach: (anchor: HTMLElement) => void;
  voice: VoiceSession;
  onOpenVoiceOrb?: () => void;
  /** Reports live outer height (px) so the scrollable canvas maintains dockHeight + 16dp bottom padding. */
  onHeightChange?: (height: number) => void;
}

/**
 * Sticky thumb-friendly bottom chat & microphone dock anchored to the bottom safe area.
 * Houses a 48x48dp attachment trigger, multi-line expandable input, and 48x48dp primary
 * Microphone / Send action button. Tapping the microphone morphs the dock into an active
 * waveform and live-transcript bar; submitting text blurs the input to collapse mobile keyboards.
 */
export const ChatInputDock: React.FC<ChatInputDockProps> = ({
  value,
  onChange,
  onSend,
  busy,
  attachedIds,
  artifactTitle,
  onRemoveAttachment,
  onOpenAttach,
  voice,
  onOpenVoiceOrb,
  onHeightChange,
}) => {
  const dockRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement | HTMLInputElement>(null);
  const [pttPressed, setPttPressed] = useState(false);

  useEffect(() => {
    const el = dockRef.current;
    if (!el || !onHeightChange) return;
    const report = () => onHeightChange(Math.ceil(el.getBoundingClientRect().height));
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [onHeightChange]);

  const hasText = value.trim().length > 0;
  const showMicPrimary = !hasText && voice.supported;

  const submit = () => {
    if (!hasText || busy) return;
    // Collapse virtual keyboard smoothly on mobile / touch devices
    inputRef.current?.blur();
    onSend();
  };

  const handlePttDown = () => {
    setPttPressed(true);
    voice.pushToTalk(true);
  };
  const handlePttUp = () => {
    if (!pttPressed) return;
    setPttPressed(false);
    voice.pushToTalk(false);
  };

  const liveTranscript = voice.heard
    ? `“${voice.heard}”`
    : voice.said || voice.error || voice.label;

  return (
    <Box
      ref={dockRef}
      data-testid='chat-input-dock'
      data-mode={voice.on ? 'voice' : 'text'}
      sx={{
        position: 'sticky',
        bottom: 0,
        zIndex: 1060,
        px: 2,
        pt: 1,
        pb: 'max(12px, env(safe-area-inset-bottom))',
        background: 'linear-gradient(180deg, rgba(3, 7, 18, 0) 0%, rgba(3, 7, 18, 0.92) 28%, rgba(3, 7, 18, 0.98) 100%)',
        flexShrink: 0,
      }}
    >
      <Box sx={{ maxWidth: 820, mx: 'auto', width: '100%' }}>
        <Paper
          elevation={0}
          sx={{
            minHeight: DOCK_BASE_HEIGHT,
            px: 1,
            py: 0.75,
            borderRadius: 4,
            backgroundColor: voice.on ? 'rgba(15, 23, 42, 0.92)' : 'rgba(17, 24, 39, 0.88)',
            border: '1px solid',
            borderColor: voice.on ? 'rgba(16, 185, 129, 0.45)' : 'rgba(255, 255, 255, 0.14)',
            boxShadow: voice.on
              ? '0 10px 32px -8px rgba(16, 185, 129, 0.35)'
              : '0 12px 32px -10px rgba(0, 0, 0, 0.65)',
            transition: 'border-color 220ms ease, box-shadow 220ms ease, background-color 220ms ease',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
          }}
        >
          {/* Attached artifact chips */}
          {!voice.on && attachedIds.length > 0 && (
            <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', px: 1, pt: 0.25, pb: 0.75 }}>
              {attachedIds.map((id) => (
                <Chip
                  key={id}
                  size='small'
                  icon={<AttachFileRoundedIcon />}
                  label={artifactTitle(id)}
                  onDelete={() => onRemoveAttachment(id)}
                  color='primary'
                  variant='outlined'
                  sx={{ maxWidth: 240 }}
                />
              ))}
            </Box>
          )}

          {voice.on ? (
            /* Morphed Voice Waveform & Live Transcript Bar */
            <Box
              data-testid='voice-dock-bar'
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 1,
                minHeight: 48,
                px: 0.5,
              }}
            >
              <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', pl: 0.5 }}>
                <VoiceWave
                  buffer={voice.wave}
                  speaking={voice.speaking || voice.state === 'listening'}
                  width={92}
                  height={32}
                />
              </Box>

              <Box sx={{ flexGrow: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                <Typography
                  variant='body2'
                  noWrap
                  sx={{
                    color: voice.error ? 'error.light' : 'text.primary',
                    fontWeight: voice.heard ? 500 : 600,
                    fontStyle: !voice.heard && voice.said ? 'italic' : 'normal',
                  }}
                >
                  {liveTranscript}
                </Typography>
                <Typography variant='caption' color='text.secondary' noWrap sx={{ fontSize: '0.7rem' }}>
                  {voice.mode === 'ptt' ? 'Hold mic or Space to speak' : voice.route ? `Route: ${voice.route}` : 'Live voice active'}
                </Typography>
              </Box>

              {voice.mode === 'ptt' && (
                <Tooltip title='Hold to talk'>
                  <IconButton
                    aria-label='Hold to talk'
                    onMouseDown={handlePttDown}
                    onMouseUp={handlePttUp}
                    onMouseLeave={handlePttUp}
                    onTouchStart={handlePttDown}
                    onTouchEnd={handlePttUp}
                    sx={{
                      width: 48,
                      height: 48,
                      flexShrink: 0,
                      bgcolor: pttPressed ? 'success.main' : 'rgba(16, 185, 129, 0.18)',
                      color: pttPressed ? '#fff' : 'success.light',
                      border: '1px solid rgba(16, 185, 129, 0.45)',
                      transform: pttPressed ? 'scale(0.95)' : 'scale(1)',
                      transition: 'transform 100ms ease, background-color 120ms ease',
                    }}
                  >
                    <RecordVoiceOverRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>
              )}

              {voice.canInterrupt && (
                <Tooltip title='Stop speaking'>
                  <IconButton
                    aria-label='Interrupt assistant'
                    onClick={voice.interrupt}
                    sx={{
                      width: 44,
                      height: 44,
                      flexShrink: 0,
                      bgcolor: 'rgba(245, 158, 11, 0.16)',
                      color: 'warning.light',
                    }}
                  >
                    <StopRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>
              )}

              {onOpenVoiceOrb && (
                <Tooltip title='Expand voice orb'>
                  <IconButton
                    aria-label='Expand full-screen voice orb'
                    onClick={onOpenVoiceOrb}
                    sx={{ width: 40, height: 40, flexShrink: 0, color: 'text.secondary' }}
                  >
                    <OpenInFullRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>
              )}

              <Tooltip title='End voice'>
                <IconButton
                  aria-label='Stop voice'
                  onClick={() => void voice.stop()}
                  sx={{
                    width: 48,
                    height: 48,
                    flexShrink: 0,
                    bgcolor: 'error.main',
                    color: '#fff',
                    boxShadow: `0 0 0 ${Math.round(voice.level * 14)}px rgba(244, 63, 94, 0.28)`,
                    transition: 'box-shadow 80ms ease, background-color 150ms ease',
                    '&:hover': { bgcolor: 'error.dark' },
                  }}
                >
                  <CloseRoundedIcon />
                </IconButton>
              </Tooltip>
            </Box>
          ) : (
            /* Default Text & Mic Dock */
            <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: 0.75 }}>
              <Tooltip title='Attach an artifact as context'>
                <IconButton
                  aria-label='Attach artifact'
                  onClick={(e) => onOpenAttach(e.currentTarget)}
                  disabled={busy}
                  sx={{
                    width: 48,
                    height: 48,
                    flexShrink: 0,
                    color: attachedIds.length > 0 ? 'primary.light' : 'text.secondary',
                  }}
                >
                  <Badge badgeContent={attachedIds.length} color='primary' max={9}>
                    <AttachFileRoundedIcon fontSize='small' />
                  </Badge>
                </IconButton>
              </Tooltip>

              <TextField
                inputRef={inputRef}
                fullWidth
                multiline
                minRows={1}
                maxRows={5}
                variant='standard'
                placeholder='Message Seraph…'
                value={value}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  }
                }}
                disabled={busy}
                slotProps={{
                  input: {
                    disableUnderline: true,
                    sx: {
                      py: 1.25,
                      px: 0.5,
                      fontSize: '0.96rem',
                      lineHeight: 1.45,
                      color: 'text.primary',
                    },
                  },
                }}
              />

              {showMicPrimary ? (
                <Tooltip title='Start voice input'>
                  <IconButton
                    aria-label='Start voice'
                    onClick={() => void voice.start()}
                    disabled={busy}
                    sx={{
                      width: 48,
                      height: 48,
                      flexShrink: 0,
                      borderRadius: '14px',
                      background: 'linear-gradient(135deg, #6366F1 0%, #A855F7 100%)',
                      color: '#fff',
                      boxShadow: '0 6px 18px -4px rgba(99, 102, 241, 0.55)',
                      transition: 'transform 140ms ease, box-shadow 140ms ease',
                      '&:hover': {
                        background: 'linear-gradient(135deg, #4F46E5 0%, #9333EA 100%)',
                        transform: 'scale(1.03)',
                      },
                      '&.Mui-disabled': {
                        background: 'rgba(148, 163, 184, 0.16)',
                        color: 'text.disabled',
                        boxShadow: 'none',
                      },
                    }}
                  >
                    <MicRoundedIcon />
                  </IconButton>
                </Tooltip>
              ) : (
                <Tooltip title={hasText ? 'Send message' : 'Type a message'}>
                  <span>
                    <IconButton
                      aria-label='Send'
                      onClick={submit}
                      disabled={!hasText || busy}
                      sx={{
                        width: 48,
                        height: 48,
                        flexShrink: 0,
                        borderRadius: '14px',
                        background: hasText && !busy ? 'linear-gradient(135deg, #6366F1 0%, #A855F7 100%)' : 'rgba(148, 163, 184, 0.14)',
                        color: hasText && !busy ? '#fff' : 'text.disabled',
                        boxShadow: hasText && !busy ? '0 6px 18px -4px rgba(99, 102, 241, 0.55)' : 'none',
                        transition: 'transform 140ms ease, background 140ms ease',
                        '&:hover': {
                          background: 'linear-gradient(135deg, #4F46E5 0%, #9333EA 100%)',
                          transform: 'scale(1.03)',
                        },
                      }}
                    >
                      <SendRoundedIcon fontSize='small' />
                    </IconButton>
                  </span>
                </Tooltip>
              )}
            </Box>
          )}
        </Paper>
        {voice.error && !voice.on && (
          <Typography variant='caption' color='error.light' sx={{ display: 'block', px: 1.5, pt: 0.5 }}>
            {voice.error}
          </Typography>
        )}
      </Box>
    </Box>
  );
};
