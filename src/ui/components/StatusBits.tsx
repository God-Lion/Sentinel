import React from 'react';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import ErrorRoundedIcon from '@mui/icons-material/ErrorRounded';
import PauseCircleFilledRoundedIcon from '@mui/icons-material/PauseCircleFilledRounded';
import RadioButtonUncheckedRoundedIcon from '@mui/icons-material/RadioButtonUncheckedRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';

import FastForwardRoundedIcon from '@mui/icons-material/FastForwardRounded';

export type ActivityStatus = 'idle' | 'queued' | 'running' | 'completed' | 'failed' | 'paused' | 'skipped';

export const spin = { animation: 'spin 1.5s linear infinite', '@keyframes spin': { to: { transform: 'rotate(360deg)' } } };

export const STATUS_META: Record<ActivityStatus, { label: string; color: 'default' | 'primary' | 'success' | 'error' | 'warning' | 'info' }> = {
  idle: { label: 'Not started', color: 'default' },
  queued: { label: 'Queued', color: 'info' },
  running: { label: 'Working', color: 'primary' },
  completed: { label: 'Done', color: 'success' },
  failed: { label: 'Failed', color: 'error' },
  paused: { label: 'Waiting for you', color: 'warning' },
  skipped: { label: 'Bypassed', color: 'default' },
};

export const StatusIcon: React.FC<{ status: ActivityStatus; size?: number }> = ({ status, size = 20 }) => {
  switch (status) {
    case 'completed':
      return <CheckCircleRoundedIcon sx={{ fontSize: size, color: 'success.main' }} />;
    case 'running':
      return <SyncRoundedIcon sx={{ fontSize: size, color: 'primary.light', ...spin }} />;
    case 'paused':
      return <PauseCircleFilledRoundedIcon sx={{ fontSize: size, color: 'warning.main' }} />;
    case 'failed':
      return <ErrorRoundedIcon sx={{ fontSize: size, color: 'error.main' }} />;
    case 'skipped':
      return <FastForwardRoundedIcon sx={{ fontSize: size, color: 'text.disabled' }} />;
    default:
      return <RadioButtonUncheckedRoundedIcon sx={{ fontSize: size, color: 'text.disabled' }} />;
  }
};

/** 4200 -> "4.2 s", 75000 -> "1m 15s". */
export function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export const fmtClock = (epochMs: number) => new Date(epochMs).toLocaleTimeString();
