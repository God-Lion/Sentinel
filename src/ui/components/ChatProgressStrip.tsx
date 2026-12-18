import React from 'react';
import { Box, ButtonBase, LinearProgress, Typography } from '@mui/material';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import { TOP_HEADER_HEIGHT } from './ChatTopHeader.js';

export type LiveSessionState = 'Idle' | 'Listening' | 'Thinking' | 'Acting';

export interface BreadcrumbSegment {
  id: string;
  label: string;
  onClick?: () => void;
}

export interface ChatProgressStripProps {
  /** Horizontal path breadcrumbs (e.g., Home > Session > Sub-step). */
  breadcrumbs: BreadcrumbSegment[];
  /** Unified live state pill value. */
  state: LiveSessionState;
  /** Optional concise active step/stage label (shown as tooltip / aria detail). */
  detail?: string;
  /** Determinate progress 0..100 when known; omit for indeterminate pulsing when state !== 'Idle'. */
  progress?: number;
}

export const PROGRESS_STRIP_HEIGHT = 34;

const STATE_STYLES: Record<LiveSessionState, { dot: string; text: string; bg: string; border: string; barColor: string }> = {
  Idle: {
    dot: '#64748b',
    text: '#94a3b8',
    bg: 'rgba(148, 163, 184, 0.10)',
    border: 'rgba(148, 163, 184, 0.22)',
    barColor: '#64748b',
  },
  Listening: {
    dot: '#10b981',
    text: '#34d399',
    bg: 'rgba(16, 185, 129, 0.14)',
    border: 'rgba(16, 185, 129, 0.35)',
    barColor: '#10b981',
  },
  Thinking: {
    dot: '#818cf8',
    text: '#a5b4fc',
    bg: 'rgba(129, 140, 248, 0.15)',
    border: 'rgba(129, 140, 248, 0.38)',
    barColor: '#818cf8',
  },
  Acting: {
    dot: '#f59e0b',
    text: '#fbbf24',
    bg: 'rgba(245, 158, 11, 0.15)',
    border: 'rgba(245, 158, 11, 0.38)',
    barColor: '#f59e0b',
  },
};

/**
 * Compact 34dp sticky sub-header strip directly beneath the top bar. Combines horizontal path
 * breadcrumbs with an inline live state pill (Idle, Listening, Thinking, Acting) and a subtle
 * determinate/indeterminate progress bar during active tool, voice, or background runs.
 */
export const ChatProgressStrip: React.FC<ChatProgressStripProps> = ({ breadcrumbs, state, detail, progress }) => {
  const active = state !== 'Idle';
  const style = STATE_STYLES[state];
  const hasDeterminate = active && typeof progress === 'number' && Number.isFinite(progress);

  return (
    <Box
      component='nav'
      aria-label='Session progress and breadcrumbs'
      data-testid='chat-progress-strip'
      data-state={state}
      sx={{
        position: 'sticky',
        top: TOP_HEADER_HEIGHT,
        zIndex: 1050,
        height: PROGRESS_STRIP_HEIGHT,
        minHeight: PROGRESS_STRIP_HEIGHT,
        px: 2,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 1.5,
        backgroundColor: 'rgba(9, 14, 28, 0.84)',
        backdropFilter: 'blur(16px)',
        borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
        flexShrink: 0,
      }}
    >
      {/* Horizontal path breadcrumbs */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.25,
          minWidth: 0,
          overflowX: 'auto',
          scrollbarWidth: 'none',
          '&::-webkit-scrollbar': { display: 'none' },
        }}
      >
        {breadcrumbs.map((crumb, index) => {
          const isLast = index === breadcrumbs.length - 1;
          const content = (
            <Typography
              variant='caption'
              noWrap
              sx={{
                fontWeight: isLast ? 600 : 500,
                color: isLast ? 'text.primary' : 'text.secondary',
                maxWidth: { xs: 110, sm: 180, md: 240 },
                fontSize: '0.75rem',
                lineHeight: 1.2,
              }}
            >
              {crumb.label}
            </Typography>
          );

          return (
            <React.Fragment key={crumb.id}>
              {index > 0 && (
                <ChevronRightRoundedIcon
                  aria-hidden='true'
                  sx={{ fontSize: 14, color: 'text.disabled', flexShrink: 0 }}
                />
              )}
              {crumb.onClick ? (
                <ButtonBase
                  onClick={crumb.onClick}
                  sx={{
                    px: 0.5,
                    py: 0.25,
                    borderRadius: 1,
                    '&:hover': { backgroundColor: 'rgba(255, 255, 255, 0.06)' },
                  }}
                >
                  {content}
                </ButtonBase>
              ) : (
                <Box sx={{ px: 0.25, py: 0.25, display: 'inline-flex', alignItems: 'center' }}>{content}</Box>
              )}
            </React.Fragment>
          );
        })}
      </Box>

      {/* Inline live state pill */}
      <Box
        role='status'
        aria-live='polite'
        title={detail || state}
        data-testid='live-state-pill'
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 0.75,
          px: 1.1,
          height: 22,
          borderRadius: 999,
          flexShrink: 0,
          backgroundColor: style.bg,
          border: `1px solid ${style.border}`,
          transition: 'background-color 180ms ease, border-color 180ms ease',
        }}
      >
        <Box
          sx={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            backgroundColor: style.dot,
            boxShadow: active ? `0 0 8px ${style.dot}` : 'none',
            animation: active ? 'statePulse 1.4s ease-in-out infinite' : 'none',
            '@keyframes statePulse': {
              '0%, 100%': { opacity: 1, transform: 'scale(1)' },
              '50%': { opacity: 0.45, transform: 'scale(0.8)' },
            },
          }}
        />
        <Typography
          variant='caption'
          noWrap
          sx={{
            fontWeight: 700,
            fontSize: '0.7rem',
            letterSpacing: '0.02em',
            color: style.text,
            lineHeight: 1,
          }}
        >
          {state}
        </Typography>
      </Box>

      {/* Subtle determinate / indeterminate progress bar along bottom edge */}
      {active && (
        <LinearProgress
          variant={hasDeterminate ? 'determinate' : 'indeterminate'}
          value={hasDeterminate ? Math.max(0, Math.min(100, progress)) : undefined}
          aria-label={detail ? `Progress: ${detail}` : `${state} in progress`}
          sx={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: 2,
            backgroundColor: 'rgba(255, 255, 255, 0.06)',
            '& .MuiLinearProgress-bar': {
              backgroundColor: style.barColor,
            },
          }}
        />
      )}
    </Box>
  );
};
