import React, { useState } from 'react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import Popover from '@mui/material/Popover';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import {
  useSlmTelemetry,
  type SlmDispatchRecord,
  type SlmEngine,
  type SlmLane,
  type SlmModelState,
  type SlmModelTelemetry,
} from '../hooks/useSlmTelemetry.js';
import { fmtMs } from './StatusBits.js';

const LANE_SHORT: Record<SlmLane, string> = {
  decision: 'decision',
  agent: 'agent',
  background: 'bg',
};

const STATE_STYLE: Record<SlmModelState, { color: string; border: string; bg: string; label: string }> = {
  stopped: {
    color: '#94a3b8',
    border: 'rgba(148, 163, 184, 0.28)',
    bg: 'rgba(15, 23, 42, 0.45)',
    label: 'Stopped',
  },
  idle: {
    color: '#34d399',
    border: 'rgba(52, 211, 153, 0.32)',
    bg: 'rgba(16, 185, 129, 0.08)',
    label: 'Ready',
  },
  running: {
    color: '#a78bfa',
    border: 'rgba(139, 92, 246, 0.5)',
    bg: 'rgba(139, 92, 246, 0.14)',
    label: 'Active',
  },
  degraded: {
    color: '#fbbf24',
    border: 'rgba(245, 158, 11, 0.5)',
    bg: 'rgba(245, 158, 11, 0.12)',
    label: 'Degraded',
  },
};

function statusLabelFor(info: SlmModelTelemetry): string {
  if (info.state === 'idle') return info.loadedInVram ? 'Ready · Warm' : 'Ready · Standby';
  if (info.state === 'stopped') return info.reachable === false ? 'Unreachable' : 'Stopped';
  return STATE_STYLE[info.state].label;
}

const StateDot: React.FC<{ state: SlmModelState }> = ({ state }) => {
  const style = STATE_STYLE[state];
  if (state === 'stopped') {
    return (
      <Box
        component='span'
        sx={{
          width: 8,
          height: 8,
          borderRadius: '50%',
          border: `1.5px solid ${style.color}`,
          flexShrink: 0,
        }}
      />
    );
  }
  return (
    <Box
      component='span'
      sx={{
        width: 8,
        height: 8,
        borderRadius: '50%',
        backgroundColor: style.color,
        flexShrink: 0,
        ...(state === 'running' && {
          animation: 'slmBreathe 2.4s ease-in-out infinite',
          '@keyframes slmBreathe': {
            '0%, 100%': { opacity: 1 },
            '50%': { opacity: 0.4 },
          },
          '@media (prefers-reduced-motion: reduce)': {
            animation: 'none',
            opacity: 1,
          },
        }),
      }}
    />
  );
};

const ModelCapsule: React.FC<{
  prefix: 'P' | 'S';
  info: SlmModelTelemetry;
  warRoom: boolean;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
}> = ({ prefix, info, warRoom, onClick }) => {
  const style = STATE_STYLE[info.state];
  const laneTag = info.state === 'running' && info.activeLanes[0] ? LANE_SHORT[info.activeLanes[0]] : null;
  const warmTag = info.state === 'idle' && info.loadedInVram ? 'warm' : null;
  const shortModel = info.model.length > 22 ? `${info.model.slice(0, 20)}…` : info.model;
  const roleHint = prefix === 'P' ? 'Primary (pipeline / chat)' : 'Secondary (classify / tools / bg)';
  const tooltipTitle = `${roleHint} — ${statusLabelFor(info)} · inflight ${info.inflight}/${info.slots}`;

  return (
    <Tooltip title={tooltipTitle}>
      <Box
        component='button'
        type='button'
        data-testid={`slm-pill-${info.id}`}
        data-slm-state={info.state}
        data-slm-vram={info.loadedInVram ? 'warm' : 'standby'}
        onClick={onClick}
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 0.75,
          px: 1.1,
          py: 0.4,
          borderRadius: '999px',
          border: '1px solid',
          borderColor: style.border,
          backgroundColor: style.bg,
          color: '#e2e8f0',
          cursor: 'pointer',
          fontFamily: 'inherit',
          fontSize: '0.73rem',
          lineHeight: 1.2,
          transition: 'border-color 0.2s ease, background-color 0.2s ease',
          '&:hover': { borderColor: style.color },
        }}
      >
        <StateDot state={info.state} />
        <Typography component='span' variant='caption' sx={{ fontWeight: 800, color: style.color, fontSize: '0.72rem' }}>
          {prefix}
        </Typography>
        <Typography component='span' variant='caption' sx={{ color: 'rgba(148,163,184,0.65)', fontSize: '0.72rem' }}>
          &middot;
        </Typography>
        <Typography component='span' variant='caption' sx={{ fontFamily: 'monospace', fontWeight: 600, fontSize: '0.72rem', color: '#f8fafc' }} noWrap>
          {shortModel}
        </Typography>
        {laneTag && (
          <Box
            component='span'
            sx={{
              px: 0.6,
              py: 0.1,
              borderRadius: '6px',
              backgroundColor: 'rgba(139, 92, 246, 0.25)',
              color: '#ddd6fe',
              fontSize: '0.64rem',
              fontWeight: 700,
            }}
          >
            {laneTag}
          </Box>
        )}
        {warmTag && (
          <Box
            component='span'
            sx={{
              px: 0.55,
              py: 0.08,
              borderRadius: '6px',
              backgroundColor: 'rgba(16, 185, 129, 0.16)',
              color: '#a7f3d0',
              fontSize: '0.62rem',
              fontWeight: 700,
            }}
          >
            {warmTag}
          </Box>
        )}
        {info.state === 'degraded' && info.lastError && (
          <Box
            component='span'
            sx={{
              px: 0.6,
              py: 0.1,
              borderRadius: '6px',
              backgroundColor: 'rgba(245, 158, 11, 0.22)',
              color: '#fde68a',
              fontSize: '0.64rem',
              fontWeight: 700,
            }}
          >
            {info.lastError}
          </Box>
        )}
        {warRoom && info.queueDepth > 0 && (
          <Typography component='span' variant='caption' sx={{ fontFamily: 'monospace', fontSize: '0.66rem', color: '#94a3b8' }}>
            q:{info.queueDepth}
          </Typography>
        )}
      </Box>
    </Tooltip>
  );
};

/**
 * Tiny 3-node micro-router between P and S:
 * A single soft dot glides left (→ P) or right (→ S) ONLY when a WS dispatch event arrives,
 * then settles back to quiet idle after ~650 ms.
 */
const MicroRouterTrack: React.FC<{ pulse: SlmDispatchRecord | null }> = ({ pulse }) => {
  const toPrimary = pulse?.target === 'primary';
  const toSecondary = pulse?.target === 'secondary';
  const laneText = pulse ? LANE_SHORT[pulse.lane] : '';

  return (
    <Tooltip title={pulse ? `Dispatch: ${laneText} → ${pulse.target}${pulse.fallbackFrom ? ` (fallback from ${pulse.fallbackFrom})` : ''}` : 'Local SLM dispatcher (idle)'}>
      <Box
        data-testid='slm-micro-router'
        data-pulse-target={pulse?.target ?? 'idle'}
        sx={{
          position: 'relative',
          width: 44,
          height: 16,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        {/* Quiet rail */}
        <Box sx={{ width: '100%', height: 2, borderRadius: 2, backgroundColor: 'rgba(148, 163, 184, 0.25)' }} />
        {/* Center router node */}
        <Box
          sx={{
            position: 'absolute',
            width: 5,
            height: 5,
            borderRadius: '50%',
            backgroundColor: pulse ? '#a78bfa' : 'rgba(148, 163, 184, 0.5)',
            transition: 'background-color 0.2s ease',
          }}
        />
        {/* Single traveling pulse dot on active WS dispatch */}
        {pulse && (
          <Box
            key={pulse.id}
            sx={{
              position: 'absolute',
              width: 6,
              height: 6,
              borderRadius: '50%',
              backgroundColor: pulse.fallbackFrom ? '#fbbf24' : '#a78bfa',
              animation: `${toPrimary ? 'slmTravelLeft' : toSecondary ? 'slmTravelRight' : 'none'} 600ms ease-out forwards`,
              '@keyframes slmTravelLeft': {
                '0%': { transform: 'translateX(0)', opacity: 1 },
                '100%': { transform: 'translateX(-18px)', opacity: 0 },
              },
              '@keyframes slmTravelRight': {
                '0%': { transform: 'translateX(0)', opacity: 1 },
                '100%': { transform: 'translateX(18px)', opacity: 0 },
              },
              '@media (prefers-reduced-motion: reduce)': {
                animation: 'none',
                opacity: 0.9,
              },
            }}
          />
        )}
      </Box>
    </Tooltip>
  );
};

export interface ModelDispatcherStripProps {
  density?: 'calm' | 'war-room';
}

export const ModelDispatcherStrip: React.FC<ModelDispatcherStripProps> = ({ density = 'calm' }) => {
  const { models, recentDispatches, activePulse, wsState } = useSlmTelemetry();
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const warRoom = density === 'war-room';
  const lastFallback = [...recentDispatches].reverse().find((d) => d.fallbackFrom);

  const openPopover = (e: React.MouseEvent<HTMLElement>) => setAnchorEl(e.currentTarget);
  const closePopover = () => setAnchorEl(null);

  const renderDetailRow = (label: string, role: string, m: SlmModelTelemetry) => (
    <Box key={m.id} sx={{ py: 0.75 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <StateDot state={m.state} />
          <Typography variant='caption' sx={{ fontWeight: 800 }}>
            {label}: {m.model}
          </Typography>
        </Box>
        <Chip label={statusLabelFor(m)} size='small' sx={{ height: 18, fontSize: '0.66rem' }} />
      </Box>
      <Typography variant='caption' color='text.secondary' sx={{ display: 'block', fontSize: '0.67rem', mt: 0.15 }}>
        {role}
      </Typography>
      <Typography variant='caption' color='text.secondary' sx={{ display: 'block', fontFamily: 'monospace', fontSize: '0.68rem', mt: 0.25 }}>
        {m.baseUrl || 'local'} &middot; inflight {m.inflight}/{m.slots} &middot; queued {m.queueDepth}
        {m.loadedInVram !== undefined ? (m.loadedInVram ? ' · VRAM warm' : ' · cold') : ''}
        {m.lastLatencyMs !== undefined ? ` · last ${fmtMs(m.lastLatencyMs)}` : ''}
      </Typography>
      {m.lastError && (
        <Typography variant='caption' sx={{ color: 'warning.light', display: 'block', fontSize: '0.68rem' }}>
          Last error: {m.lastError}
        </Typography>
      )}
    </Box>
  );

  return (
    <Box
      data-testid='model-dispatcher-strip'
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.75,
        flexWrap: 'wrap',
        maxWidth: '100%',
      }}
    >
      <ModelCapsule prefix='P' info={models.primary} warRoom={warRoom} onClick={openPopover} />
      <MicroRouterTrack pulse={activePulse} />
      <ModelCapsule prefix='S' info={models.secondary} warRoom={warRoom} onClick={openPopover} />

      {warRoom && lastFallback && (
        <Chip
          data-testid='slm-fallback-chip'
          size='small'
          variant='outlined'
          color='warning'
          label={`Fallback ${lastFallback.fallbackFrom === 'primary' ? 'P → S' : 'S → P'}`}
          sx={{ height: 22, fontSize: '0.68rem' }}
        />
      )}

      {wsState === 'reconnecting' && (
        <Chip
          data-testid='slm-ws-reconnecting'
          size='small'
          variant='outlined'
          label='WS reconnecting'
          sx={{ height: 20, fontSize: '0.66rem', color: 'text.secondary', borderColor: 'rgba(148,163,184,0.3)' }}
        />
      )}

      <Popover
        open={Boolean(anchorEl)}
        anchorEl={anchorEl}
        onClose={closePopover}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        transformOrigin={{ vertical: 'top', horizontal: 'left' }}
        slotProps={{
          paper: {
            sx: {
              p: 1.75,
              width: 340,
              maxWidth: '92vw',
              borderRadius: '14px',
              backgroundColor: '#0b1220',
              border: '1px solid rgba(148,163,184,0.2)',
            },
          },
        }}
      >
        <Typography variant='subtitle2' sx={{ fontWeight: 800, mb: 0.5 }}>
          Local SLM Dispatcher
        </Typography>
        <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
          Live link: {wsState === 'connected' ? 'WebSocket (/api/presence/ws)' : wsState === 'reconnecting' ? 'Reconnecting…' : 'HTTP snapshot'}
        </Typography>
        <Divider />
        {renderDetailRow('Primary (P)', 'Heavy pipeline · agent turns & deep chat', models.primary)}
        <Divider />
        {renderDetailRow('Secondary (S)', 'Fast helper · classify, tools, voice & grooming', models.secondary)}
        {recentDispatches.length > 0 && (
          <>
            <Divider sx={{ my: 0.75 }} />
            <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 700, display: 'block', mb: 0.5 }}>
              Recent dispatches
            </Typography>
            {recentDispatches.slice(-4).reverse().map((d) => (
              <Typography key={d.id} variant='caption' color='text.secondary' sx={{ display: 'block', fontFamily: 'monospace', fontSize: '0.68rem' }}>
                {LANE_SHORT[d.lane]} → {d.target === 'primary' ? 'P' : 'S'}
                {d.fallbackFrom ? ` (fallback from ${d.fallbackFrom === 'primary' ? 'P' : 'S'})` : ''}
              </Typography>
            ))}
          </>
        )}
      </Popover>
    </Box>
  );
};
