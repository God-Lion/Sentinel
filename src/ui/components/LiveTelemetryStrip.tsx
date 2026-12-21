/**
 * Live animated Pipeline / Lane Flow & VRAM/KV-Cache Residency strip for Mission Control.
 * Consumes `useLiveTelemetryStream()` (WebSocket + `/api/observability/snapshot` ring buffer).
 */
import React from 'react';
import { Box, Chip, IconButton, Paper, Slider, Stack, Typography } from '@mui/material';
import PauseRoundedIcon from '@mui/icons-material/PauseRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import MemoryRoundedIcon from '@mui/icons-material/MemoryRounded';
import { useLiveTelemetryStream } from '../hooks/useLiveTelemetryStream.js';

const PRESSURE_COLOR = {
  normal: '#22c55e',
  elevated: '#f59e0b',
  high: '#ef4444',
} as const;

export const LiveTelemetryStrip: React.FC<{ density?: 'calm' | 'war-room' }> = ({ density = 'calm' }) => {
  const { snapshot, frames, activeFrame, wsState, paused, setPaused, cursor, setCursor, reducedMotion } =
    useLiveTelemetryStream();

  if (!snapshot && !activeFrame) return null;

  const vram = snapshot?.vram;
  const totalVramMb = activeFrame?.totalVramMb ?? vram?.totalVramMb ?? 0;
  const budgetMb = activeFrame?.budgetMb ?? vram?.budgetMb;
  const pressure = activeFrame?.pressure ?? vram?.pressure ?? 'normal';
  const vramPct = budgetMb && budgetMb > 0 ? Math.min(100, (totalVramMb / budgetMb) * 100) : 0;
  const primaryActive = (activeFrame?.primaryInflight ?? 0) > 0;
  const secondaryActive = (activeFrame?.secondaryInflight ?? 0) > 0;
  const queueDepth = activeFrame?.totalQueueDepth ?? 0;
  const latestDiag = snapshot?.diagnostics?.find((d) => d.signature !== 'ok');
  const animate = !reducedMotion && !paused;

  const edgeStyle = (active: boolean) => ({
    stroke: active ? '#38bdf8' : '#94a3b8',
    strokeWidth: active ? 2.5 : 1.5,
    strokeDasharray: active ? '6 4' : 'none',
    transition: animate ? 'stroke 180ms ease, stroke-width 180ms ease' : 'none',
    ...(active && animate
      ? {
          '@keyframes flowDash': {
            to: { strokeDashoffset: -20 },
          },
          animation: 'flowDash 0.9s linear infinite',
        }
      : {}),
  });

  return (
    <Paper
      variant='outlined'
      sx={{
        p: density === 'calm' ? 1.5 : 2,
        mb: 2,
        borderRadius: 2,
      }}
    >
      <Stack direction='row' alignItems='center' justifyContent='space-between' flexWrap='wrap' gap={1} sx={{ mb: 1.25 }}>
        <Stack direction='row' alignItems='center' spacing={0.75}>
          <MemoryRoundedIcon fontSize='small' color='primary' />
          <Typography variant='caption' sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }} color='text.secondary'>
            Live Pipeline Flow &amp; VRAM Residency
          </Typography>
          <Chip
            size='small'
            variant='outlined'
            color={wsState === 'connected' ? 'success' : wsState === 'reconnecting' ? 'warning' : 'default'}
            label={wsState === 'connected' ? 'WS live' : wsState === 'reconnecting' ? 'Reconnecting' : 'Polling'}
          />
          {snapshot?.kvCacheType && <Chip size='small' variant='outlined' label={`KV ${snapshot.kvCacheType}`} />}
          <Chip
            size='small'
            variant='outlined'
            sx={{ borderColor: PRESSURE_COLOR[pressure], color: PRESSURE_COLOR[pressure] }}
            label={pressure}
          />
          {latestDiag && (
            <Chip size='small' color='warning' variant='outlined' title={latestDiag.reason} label={`Signal: ${latestDiag.signature}`} />
          )}
        </Stack>

        <Stack direction='row' alignItems='center' spacing={1}>
          {frames.length > 1 && (
            <Box sx={{ width: 96, display: 'flex', alignItems: 'center' }}>
              <Slider
                size='small'
                min={0}
                max={frames.length - 1}
                value={cursor ?? frames.length - 1}
                onChange={(_e, val) => {
                  const idx = Array.isArray(val) ? val[0]! : val;
                  setPaused(true);
                  setCursor(idx);
                }}
                aria-label='Scrub telemetry history'
              />
            </Box>
          )}
          <IconButton
            size='small'
            onClick={() => setPaused(!paused)}
            aria-label={paused ? 'Resume live telemetry' : 'Pause live telemetry'}
          >
            {paused ? <PlayArrowRoundedIcon fontSize='small' /> : <PauseRoundedIcon fontSize='small' />}
          </IconButton>
        </Stack>
      </Stack>

      {/* Live SVG Pipeline / Lane Flow */}
      <Box sx={{ width: '100%', overflowX: 'auto', mb: 1.25 }}>
        <Box
          component='svg'
          viewBox='0 0 640 58'
          sx={{ width: '100%', maxWidth: 640, height: 58, display: 'block' }}
        >
          {[
            { x: 6, label: 'Voice STT', active: false },
            { x: 132, label: 'Classify', active: secondaryActive },
            { x: 258, label: `Lanes (q:${queueDepth})`, active: queueDepth > 0 || primaryActive || secondaryActive },
            { x: 388, label: 'Ollama / LLM', active: primaryActive || secondaryActive },
            { x: 520, label: 'TTS', active: false },
          ].map((node, i, arr) => (
            <g key={node.label}>
              <rect
                x={node.x}
                y={12}
                width={108}
                height={34}
                rx={8}
                fill='none'
                stroke={node.active ? '#38bdf8' : '#64748b'}
                strokeWidth={node.active ? 2 : 1}
              />
              <text
                x={node.x + 54}
                y={33}
                textAnchor='middle'
                fontSize={11}
                fontFamily='monospace'
                fill='currentColor'
              >
                {node.label}
              </text>
              {i < arr.length - 1 && (
                <Box
                  component='line'
                  x1={node.x + 108}
                  y1={29}
                  x2={arr[i + 1]!.x}
                  y2={29}
                  sx={edgeStyle(node.active || arr[i + 1]!.active)}
                />
              )}
            </g>
          ))}
        </Box>
      </Box>

      {/* VRAM Residency Bar */}
      <Box>
        <Stack direction='row' justifyContent='space-between' alignItems='center' sx={{ mb: 0.4 }}>
          <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
            VRAM: {totalVramMb} MiB{budgetMb ? ` / ${budgetMb} MiB (${vramPct.toFixed(0)}%)` : ''}
            {vram?.partialOffload ? ' · PARTIAL OFFLOAD' : ''}
          </Typography>
          <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
            Models: {vram?.models?.length ?? 0} · In-flight P:{activeFrame?.primaryInflight ?? 0} S:{activeFrame?.secondaryInflight ?? 0}
          </Typography>
        </Stack>
        <Box sx={{ height: 6, borderRadius: 1, bgcolor: 'action.hover', overflow: 'hidden' }}>
          <Box
            sx={{
              height: '100%',
              width: `${budgetMb ? vramPct : totalVramMb > 0 ? 100 : 0}%`,
              bgcolor: vram?.partialOffload ? 'error.main' : PRESSURE_COLOR[pressure],
              transition: animate ? 'width 220ms ease, background-color 220ms ease' : 'none',
            }}
          />
        </Box>
      </Box>
    </Paper>
  );
};
