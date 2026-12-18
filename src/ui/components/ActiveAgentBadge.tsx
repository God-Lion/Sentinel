import React from 'react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import SmartToyRoundedIcon from '@mui/icons-material/SmartToyRounded';
import type { ActiveRunIndicator } from '../hooks/useActiveRunIndicator.js';
import { fmtMs } from './StatusBits.js';

export const LIVE_AGENT_PULSE_SX = {
  width: 8,
  height: 8,
  borderRadius: '50%',
  backgroundColor: '#818cf8',
  boxShadow: '0 0 0 0 rgba(129, 140, 248, 0.7)',
  flexShrink: 0,
  animation: 'agentPulse 1.6s ease-out infinite',
  '@keyframes agentPulse': {
    '0%': { boxShadow: '0 0 0 0 rgba(129, 140, 248, 0.7)' },
    '70%': { boxShadow: '0 0 0 6px rgba(129, 140, 248, 0)' },
    '100%': { boxShadow: '0 0 0 0 rgba(129, 140, 248, 0)' },
  },
} as const;

export interface ActiveAgentBadgeProps {
  indicator: ActiveRunIndicator;
  variant: 'compact' | 'banner' | 'card';
  onClick?: (e: React.MouseEvent | React.KeyboardEvent) => void;
}

/**
 * Shared Active Agent indicator rendered across the Top Bar (`compact`),
 * Board status banner (`banner`), and In Progress Kanban card (`card`).
 * All three surfaces read the exact same `ActiveRunIndicator` so agent name,
 * step count, and elapsed time never drift out of sync.
 */
export const ActiveAgentBadge: React.FC<ActiveAgentBadgeProps> = ({ indicator, variant, onClick }) => {
  if (!indicator.active) return null;

  const agentDisplay = indicator.agentNames.join(', ') || indicator.agentName;
  const stepText = indicator.totalSteps > 0 ? `${indicator.step}/${indicator.totalSteps}` : '';

  if (variant === 'compact') {
    const label = stepText ? `${stepText} · ${agentDisplay}` : `Agent: ${agentDisplay}`;
    const tooltip = [
      indicator.taskTitle ? `Task: ${indicator.taskTitle}` : null,
      `Active Agent: ${agentDisplay}${indicator.model ? ` (${indicator.model})` : ''}`,
      stepText ? `Step ${indicator.step} of ${indicator.totalSteps} (${indicator.stageName})` : indicator.stageName,
      `Elapsed: ${fmtMs(indicator.elapsedMs)}`,
      'Click to focus the running task on the board.',
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <Tooltip title={tooltip}>
        <Chip
          data-testid='topbar-active-agent'
          icon={<Box sx={{ ...LIVE_AGENT_PULSE_SX, ml: '6px !important' }} />}
          label={label}
          color='primary'
          size='small'
          onClick={onClick}
          sx={{
            minWidth: 0,
            maxWidth: { md: 190, lg: 240, xl: 280 },
            cursor: onClick ? 'pointer' : 'default',
            fontWeight: 700,
            '& .MuiChip-label': {
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }}
        />
      </Tooltip>
    );
  }

  if (variant === 'banner') {
    const label = indicator.model
      ? `Active Agent: ${agentDisplay} · ${indicator.model}`
      : `Active Agent: ${agentDisplay}`;

    return (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }}>
        <Chip
          data-testid='banner-active-agent'
          size='small'
          icon={<Box sx={{ ...LIVE_AGENT_PULSE_SX, ml: '6px !important' }} />}
          label={label}
          onClick={onClick}
          sx={{
            height: 24,
            maxWidth: '100%',
            fontWeight: 700,
            fontSize: '0.74rem',
            color: '#eef2ff',
            backgroundColor: 'rgba(129,140,248,0.2)',
            border: '1px solid rgba(129,140,248,0.48)',
            cursor: onClick ? 'pointer' : 'default',
            '& .MuiChip-label': {
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
            '&:hover': { backgroundColor: 'rgba(129,140,248,0.3)' },
          }}
        />
        <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
          {indicator.stageName}
          {indicator.totalSteps > 0 ? ` · Step ${indicator.step} of ${indicator.totalSteps}` : ''}
        </Typography>
        <Chip
          data-testid='banner-elapsed-timer'
          size='small'
          variant='outlined'
          label={fmtMs(indicator.elapsedMs)}
          sx={{
            height: 22,
            flexShrink: 0,
            fontFamily: 'monospace',
            fontSize: '0.7rem',
            color: '#a5b4fc',
            borderColor: 'rgba(129,140,248,0.32)',
          }}
        />
      </Box>
    );
  }

  // variant === 'card'
  return (
    <Box
      data-testid='card-active-agent'
      role='button'
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          onClick?.(e);
        }
      }}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.75,
        px: 1,
        py: 0.6,
        minWidth: 0,
        overflow: 'hidden',
        borderRadius: '8px',
        backgroundColor: 'rgba(129,140,248,0.16)',
        border: '1px solid rgba(129,140,248,0.38)',
        cursor: onClick ? 'pointer' : 'default',
        '&:hover': { backgroundColor: 'rgba(129,140,248,0.24)' },
      }}
    >
      <Box sx={LIVE_AGENT_PULSE_SX} />
      <Typography variant='caption' sx={{ fontWeight: 800, color: '#c7d2fe', letterSpacing: '0.03em', flexShrink: 0 }}>
        RUNNING
      </Typography>
      <Typography variant='caption' sx={{ color: 'rgba(199,210,254,0.65)', flexShrink: 0 }}>
        &middot;
      </Typography>
      <SmartToyRoundedIcon sx={{ fontSize: 14, color: '#a5b4fc', flexShrink: 0 }} />
      <Typography variant='caption' sx={{ fontWeight: 700, color: '#f8fafc', minWidth: 0, flexGrow: 1 }} noWrap>
        {agentDisplay}
      </Typography>
      <Typography variant='caption' sx={{ fontFamily: 'monospace', color: '#a5b4fc', fontSize: '0.68rem', flexShrink: 0 }}>
        {fmtMs(indicator.elapsedMs)}
      </Typography>
    </Box>
  );
};
