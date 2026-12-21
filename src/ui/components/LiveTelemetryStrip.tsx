/**
 * Live animated Pipeline / Lane Flow & VRAM/KV-Cache Residency strip for Mission Control.
 * Consumes `useLiveTelemetryStream()` (WebSocket + `/api/observability/snapshot` ring buffer).
 */
import React, { useState } from 'react';
import { Box, Button, Chip, Collapse, IconButton, Paper, Slider, Stack, Typography } from '@mui/material';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import PauseRoundedIcon from '@mui/icons-material/PauseRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import MemoryRoundedIcon from '@mui/icons-material/MemoryRounded';
import TimelineRoundedIcon from '@mui/icons-material/TimelineRounded';
import { LIVE_TELEMETRY_RING_SIZE, useLiveTelemetryStream } from '../hooks/useLiveTelemetryStream.js';
import { redactCwe532Secrets } from '../../profiles/shared/log_sanitizer.js';
import { RunTraceWaterfall } from './RunTraceWaterfall.js';

function redactExportValue(value: unknown): unknown {
  if (typeof value === 'string') return redactCwe532Secrets(value);
  if (Array.isArray(value)) return value.map(redactExportValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactExportValue(v);
    }
    return out;
  }
  return value;
}

const PRESSURE_COLOR = {
  normal: '#22c55e',
  elevated: '#f59e0b',
  high: '#ef4444',
} as const;

export const LiveTelemetryStrip: React.FC<{ density?: 'calm' | 'war-room' }> = ({ density = 'calm' }) => {
  const { snapshot, frames, activeFrame, wsState, paused, setPaused, cursor, setCursor, reducedMotion } =
    useLiveTelemetryStream();
  const [showTraces, setShowTraces] = useState(false);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);

  if (!snapshot && !activeFrame) return null;

  const traces = snapshot?.traces ?? [];
  const activeTraceId =
    selectedTraceId && traces.some((t) => t.initiativeId === selectedTraceId)
      ? selectedTraceId
      : (traces[0]?.initiativeId ?? null);

  const exportMonitoringSnapshot = () => {
    const boundedFrames = frames.slice(-LIVE_TELEMETRY_RING_SIZE);
    const payload = redactExportValue({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      wsState,
      snapshot,
      frames: boundedFrames,
    });
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `monitoring-snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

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

        <Stack direction='row' alignItems='center' spacing={1} flexWrap='wrap'>
          <Button
            size='small'
            variant={showTraces ? 'contained' : 'outlined'}
            startIcon={<TimelineRoundedIcon fontSize='small' />}
            onClick={() => setShowTraces((v) => !v)}
            data-testid='toggle-trace-waterfall-btn'
          >
            Traces ({traces.length})
          </Button>
          <Button
            size='small'
            variant='outlined'
            startIcon={<DownloadRoundedIcon fontSize='small' />}
            onClick={exportMonitoringSnapshot}
            data-testid='export-monitoring-btn'
          >
            Export JSON
          </Button>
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

      <Collapse in={showTraces} unmountOnExit>
        <Box sx={{ mt: 1.5, pt: 1.5, borderTop: '1px solid', borderColor: 'divider' }}>
          {traces.length === 0 ? (
            <Typography variant='caption' color='text.secondary'>
              No in-memory execution traces yet. Start a run or voice session to capture spans; traces clear on server restart.
            </Typography>
          ) : (
            <>
              <Stack direction='row' spacing={0.75} useFlexGap flexWrap='wrap' sx={{ mb: 1 }}>
                {traces.slice(0, 12).map((t) => (
                  <Chip
                    key={t.traceId}
                    size='small'
                    clickable
                    color={activeTraceId === t.initiativeId ? 'primary' : 'default'}
                    variant={activeTraceId === t.initiativeId ? 'filled' : 'outlined'}
                    label={`${t.initiativeId} (${t.spans.length})`}
                    onClick={() => setSelectedTraceId(t.initiativeId)}
                  />
                ))}
              </Stack>
              {activeTraceId && <RunTraceWaterfall initiativeId={activeTraceId} />}
            </>
          )}
        </Box>
      </Collapse>
    </Paper>
  );
};
