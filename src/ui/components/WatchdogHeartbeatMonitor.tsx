import React, { useEffect, useState } from 'react';
import {
  Box,
  Chip,
  FormControlLabel,
  LinearProgress,
  Paper,
  Stack,
  Switch,
  Tooltip,
  Typography,
  alpha,
  keyframes,
  useTheme,
} from '@mui/material';
import MonitorHeartRoundedIcon from '@mui/icons-material/MonitorHeartRounded';
import LoopRoundedIcon from '@mui/icons-material/LoopRounded';
import LockRoundedIcon from '@mui/icons-material/LockRounded';
import LockOpenRoundedIcon from '@mui/icons-material/LockOpenRounded';
import HourglassTopRoundedIcon from '@mui/icons-material/HourglassTopRounded';
import AutorenewRoundedIcon from '@mui/icons-material/AutorenewRounded';
import type {
  ServerLeaseTelemetry,
  WatchdogHealthTelemetry,
} from '../services/daemonApi.js';

const scrollWave = keyframes`
  from { transform: translateX(0); }
  to { transform: translateX(-240px); }
`;

const beaconRipple = keyframes`
  0% { transform: scale(0.92); opacity: 0.75; }
  70% { transform: scale(1.65); opacity: 0; }
  100% { transform: scale(1.65); opacity: 0; }
`;

const spinSlow = keyframes`
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
`;

const stallPulse = keyframes`
  0%, 100% { opacity: 0.45; }
  50% { opacity: 1; }
`;

function formatAge(ts?: number, now: number = Date.now()): string {
  if (!ts) return '—';
  const sec = Math.max(0, Math.round((now - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s ago`;
}

function formatRemaining(expiresAtMs?: number, now: number = Date.now()): string {
  if (!expiresAtMs) return 'no TTL';
  const ms = expiresAtMs - now;
  if (ms <= 0) return 'expired';
  const sec = Math.ceil(ms / 1000);
  return `${sec}s left`;
}

const CONTROL_ECG_SEGMENT =
  'M0,24 L36,24 L46,24 L54,18 L60,28 L68,6 L76,40 L84,20 L92,24 L132,24 ' +
  'L156,24 L166,24 L174,18 L180,28 L188,6 L196,40 L204,20 L212,24 L240,24';

const PROGRESS_ADVANCE_SEGMENT =
  'M0,30 L28,30 L34,20 L58,20 L64,26 L92,26 L98,12 L126,12 L132,22 L160,22 ' +
  'L168,16 L198,16 L204,28 L240,28';

const PROGRESS_LOOP_SEGMENT =
  'M0,24 L18,10 L36,36 L54,10 L72,36 L90,10 L108,36 L126,10 L144,36 L162,10 ' +
  'L180,36 L198,10 L216,36 L240,24';

const FLAT_SEGMENT = 'M0,24 L240,24';

const DRAIN_SEGMENT =
  'M0,14 L30,14 L45,18 L75,18 L95,24 L135,24 L160,30 L200,32 L240,34';

interface WaveformProps {
  label: string;
  sublabel: string;
  path: string;
  color: string;
  durationSec: number;
  animate: boolean;
  dashed?: boolean;
  pulse?: boolean;
  badgeText: string;
}

const WaveformTrack: React.FC<WaveformProps> = ({
  label,
  sublabel,
  path,
  color,
  durationSec,
  animate,
  dashed,
  pulse,
  badgeText,
}) => {
  const theme = useTheme();
  const isDark = theme.palette.mode === 'dark';

  return (
    <Box
      sx={{
        position: 'relative',
        borderRadius: '10px',
        border: '1px solid',
        borderColor: alpha(color, 0.28),
        bgcolor: isDark ? alpha('#020617', 0.55) : alpha(color, 0.04),
        px: 1.5,
        py: 1,
        overflow: 'hidden',
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Box
            sx={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              bgcolor: color,
              boxShadow: `0 0 8px ${color}`,
              animation: pulse || animate ? `${stallPulse} ${durationSec * 0.6}s ease-in-out infinite` : 'none',
            }}
          />
          <Typography variant='caption' sx={{ fontWeight: 700, letterSpacing: '0.02em' }}>
            {label}
          </Typography>
          <Typography variant='caption' color='text.secondary' sx={{ fontSize: '0.68rem' }}>
            {sublabel}
          </Typography>
        </Box>
        <Chip
          size='small'
          label={badgeText}
          sx={{
            height: 18,
            fontSize: '0.62rem',
            fontWeight: 700,
            color,
            bgcolor: alpha(color, 0.14),
            border: `1px solid ${alpha(color, 0.3)}`,
          }}
        />
      </Box>

      <Box
        sx={{
          width: '100%',
          height: 46,
          overflow: 'hidden',
          position: 'relative',
          maskImage: 'linear-gradient(to right, transparent 0%, black 10%, black 90%, transparent 100%)',
          WebkitMaskImage: 'linear-gradient(to right, transparent 0%, black 10%, black 90%, transparent 100%)',
        }}
      >
        <svg
          width='100%'
          height='46'
          viewBox='0 0 480 46'
          preserveAspectRatio='none'
          aria-label={`${label} waveform`}
        >
          {/* Subtle oscilloscope grid lines */}
          <line x1='0' y1='12' x2='480' y2='12' stroke={alpha(color, 0.1)} strokeWidth='1' />
          <line x1='0' y1='24' x2='480' y2='24' stroke={alpha(color, 0.14)} strokeWidth='1' strokeDasharray='4 6' />
          <line x1='0' y1='36' x2='480' y2='36' stroke={alpha(color, 0.1)} strokeWidth='1' />

          <g
            style={{
              animation: animate ? `${scrollWave} ${durationSec}s linear infinite` : 'none',
            }}
          >
            {/* 3 tiled segments so the -240px loop is seamless */}
            {[0, 240, 480].map((offset) => (
              <g key={offset} transform={`translate(${offset}, 0)`}>
                <path
                  d={path}
                  fill='none'
                  stroke={alpha(color, 0.25)}
                  strokeWidth='6'
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  style={{ animation: pulse ? `${stallPulse} 1.6s ease-in-out infinite` : 'none' }}
                />
                <path
                  d={path}
                  fill='none'
                  stroke={color}
                  strokeWidth='2'
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  strokeDasharray={dashed ? '6 6' : undefined}
                  style={{ animation: pulse ? `${stallPulse} 1.6s ease-in-out infinite` : 'none' }}
                />
              </g>
            ))}
          </g>
        </svg>
      </Box>
    </Box>
  );
};

export interface WatchdogHeartbeatMonitorProps {
  watchdog?: WatchdogHealthTelemetry | null;
  serverLease?: ServerLeaseTelemetry | null;
  onPoll?: () => void;
  pollIntervalMs?: number;
}

export const WatchdogHeartbeatMonitor: React.FC<WatchdogHeartbeatMonitorProps> = ({
  watchdog,
  serverLease,
  onPoll,
  pollIntervalMs = 3000,
}) => {
  const theme = useTheme();
  const [live, setLive] = useState(true);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(clock);
  }, []);

  useEffect(() => {
    if (!live || !onPoll) return;
    const id = window.setInterval(() => {
      onPoll();
    }, pollIntervalMs);
    return () => window.clearInterval(id);
  }, [live, onPoll, pollIntervalMs]);

  const status = watchdog?.status;
  const processAlive = watchdog?.processAlive ?? (watchdog ? true : false);
  const draining = Boolean(watchdog?.draining || status === 'draining' || serverLease?.state === 'draining');
  const loopDetected = Boolean(watchdog?.loopDetected);
  const stalled = Boolean(watchdog?.progressStalled);
  const recovering = status === 'recovering';

  const primaryColor = !watchdog
    ? theme.palette.text.disabled
    : draining
      ? '#8b5cf6'
      : recovering
        ? '#f59e0b'
        : loopDetected || stalled || status === 'degraded'
          ? '#f59e0b'
          : processAlive
            ? '#10b981'
            : '#ef4444';

  const controlColor = draining ? '#8b5cf6' : processAlive ? '#10b981' : '#ef4444';
  const controlPath = draining
    ? DRAIN_SEGMENT
    : processAlive
      ? CONTROL_ECG_SEGMENT
      : FLAT_SEGMENT;

  const progressColor = draining
    ? '#8b5cf6'
    : loopDetected
      ? '#f97316'
      : stalled
        ? '#f59e0b'
        : watchdog
          ? '#06b6d4'
          : theme.palette.text.disabled;

  const progressPath = draining
    ? DRAIN_SEGMENT
    : loopDetected
      ? PROGRESS_LOOP_SEGMENT
      : stalled || !watchdog
        ? FLAT_SEGMENT
        : PROGRESS_ADVANCE_SEGMENT;

  const leaseRenewable = watchdog ? watchdog.canRenewLease ?? (!draining && !recovering && !loopDetected && !stalled) : false;
  const leaseDenyReason = watchdog?.leaseDenyReason
    ?? (draining ? 'draining' : recovering ? 'recovering' : loopDetected ? 'loop_detected' : stalled ? 'progress_stalled' : undefined);

  const ttlProgress =
    serverLease?.ttlMs && serverLease?.expiresAtMs
      ? Math.max(0, Math.min(100, ((serverLease.expiresAtMs - now) / serverLease.ttlMs) * 100))
      : undefined;

  const leaseBadgeColor: 'success' | 'warning' | 'error' | 'secondary' | 'default' = !serverLease?.held
    ? 'default'
    : serverLease.state === 'draining'
      ? 'secondary'
      : serverLease.stale
        ? 'error'
        : serverLease.alive
          ? 'success'
          : 'warning';

  const statusLabel = !watchdog
    ? 'OFFLINE'
    : draining
      ? 'DRAINING'
      : recovering
        ? 'RECOVERING'
        : loopDetected
          ? 'LOOP DETECTED'
          : stalled
            ? 'STALLED'
            : status?.toUpperCase() ?? 'OK';

  return (
    <Paper
      elevation={0}
      sx={{
        p: 2.25,
        borderRadius: '14px',
        border: '1px solid',
        borderColor: alpha(primaryColor, 0.35),
        bgcolor: theme.palette.mode === 'dark' ? alpha('#0f172a', 0.65) : alpha(primaryColor, 0.03),
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      }}
    >
      {/* Header row with animated beacon */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <Box sx={{ position: 'relative', width: 38, height: 38, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {watchdog && (
              <Box
                sx={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  border: `2px solid ${primaryColor}`,
                  animation: `${beaconRipple} ${loopDetected ? 1.1 : draining ? 3.2 : 2.1}s ease-out infinite`,
                }}
              />
            )}
            <Box
              sx={{
                width: 34,
                height: 34,
                borderRadius: '50%',
                bgcolor: alpha(primaryColor, 0.16),
                border: `1.5px solid ${primaryColor}`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: primaryColor,
              }}
            >
              {recovering ? (
                <AutorenewRoundedIcon sx={{ fontSize: 19, animation: `${spinSlow} 1.4s linear infinite` }} />
              ) : loopDetected ? (
                <LoopRoundedIcon sx={{ fontSize: 19, animation: `${spinSlow} 1.8s linear infinite` }} />
              ) : draining ? (
                <HourglassTopRoundedIcon sx={{ fontSize: 19 }} />
              ) : (
                <MonitorHeartRoundedIcon sx={{ fontSize: 19 }} />
              )}
            </Box>
          </Box>

          <Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Two-Plane Watchdog & Lease Monitor
              </Typography>
              <Chip
                size='small'
                label={statusLabel}
                sx={{
                  height: 20,
                  fontSize: '0.64rem',
                  fontWeight: 700,
                  color: primaryColor,
                  bgcolor: alpha(primaryColor, 0.14),
                  border: `1px solid ${alpha(primaryColor, 0.35)}`,
                }}
              />
            </Box>
            <Typography variant='caption' color='text.secondary'>
              Control-plane liveness vs. loop-gated progress proofs &amp; atomic <code>server.lease.json</code> handoff
            </Typography>
          </Box>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
          <Tooltip
            title={
              leaseRenewable
                ? 'Progress is advancing without loops — SQLite/Redis lease renewal may keep the current epoch.'
                : `Lease renewal blocked (${leaseDenyReason ?? 'offline'}) — ownership can rotate to epoch + 1 once TTL expires.`
            }
          >
            <Chip
              size='small'
              icon={leaseRenewable ? <LockOpenRoundedIcon sx={{ fontSize: 14 }} /> : <LockRoundedIcon sx={{ fontSize: 14 }} />}
              label={leaseRenewable ? 'LEASE RENEWABLE' : `RENEWAL BLOCKED${leaseDenyReason ? `: ${leaseDenyReason.toUpperCase()}` : ''}`}
              color={leaseRenewable ? 'success' : 'warning'}
              variant={leaseRenewable ? 'filled' : 'outlined'}
              sx={{ height: 22, fontSize: '0.64rem', fontWeight: 700 }}
            />
          </Tooltip>

          {onPoll && (
            <FormControlLabel
              control={
                <Switch
                  size='small'
                  checked={live}
                  onChange={(e) => setLive(e.target.checked)}
                />
              }
              label={<Typography variant='caption' sx={{ fontWeight: 600 }}>{live ? 'Live (3s)' : 'Paused'}</Typography>}
              sx={{ m: 0 }}
            />
          )}
        </Box>
      </Box>

      {/* Two-Plane Live Animated Waveforms */}
      <Stack spacing={1.25}>
        <WaveformTrack
          label='Control Plane'
          sublabel={watchdog ? `beat ${formatAge(watchdog.lastHeartbeat, now)}` : 'no daemon heartbeat'}
          path={controlPath}
          color={controlColor}
          durationSec={draining ? 5.5 : 3.2}
          animate={Boolean(watchdog && processAlive)}
          dashed={!processAlive}
          pulse={draining}
          badgeText={draining ? 'DRAINING' : processAlive ? 'ALIVE' : 'STOPPED'}
        />

        <WaveformTrack
          label='Progress Plane'
          sublabel={
            watchdog
              ? `seq #${watchdog.progressSeq ?? 0} · ${formatAge(watchdog.lastProgressAt, now)}${watchdog.lastProgressKind ? ` · ${watchdog.lastProgressKind}` : ''}${watchdog.activeToolSpan ? ` (${watchdog.activeToolSpan})` : ''}`
              : 'waiting for progress proofs'
          }
          path={progressPath}
          color={progressColor}
          durationSec={loopDetected ? 1.7 : draining ? 6 : 3.8}
          animate={Boolean(watchdog && !stalled)}
          dashed={stalled && !loopDetected}
          pulse={stalled && !loopDetected}
          badgeText={
            !watchdog
              ? 'IDLE'
              : draining
                ? 'QUIESCING'
                : loopDetected
                  ? 'LOOP FINGERPRINT'
                  : stalled
                    ? 'STALLED'
                    : 'ADVANCING'
          }
        />
      </Stack>

      {/* Bottom telemetry row: watchdog counters + server.lease.json */}
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', md: '1fr 1.2fr' },
          gap: 1.5,
        }}
      >
        <Box
          sx={{
            p: 1.5,
            borderRadius: '10px',
            border: '1px solid',
            borderColor: 'divider',
            bgcolor: 'background.default',
            display: 'flex',
            justifyContent: 'space-around',
            alignItems: 'center',
            gap: 1,
          }}
        >
          <Box sx={{ textAlign: 'center' }}>
            <Typography variant='h6' sx={{ fontWeight: 700, lineHeight: 1.1 }}>
              {watchdog?.progressSeq ?? 0}
            </Typography>
            <Typography variant='caption' color='text.secondary'>
              Progress Seq
            </Typography>
          </Box>
          <Box sx={{ textAlign: 'center' }}>
            <Typography variant='h6' sx={{ fontWeight: 700, lineHeight: 1.1 }}>
              {watchdog?.restarts ?? 0}
            </Typography>
            <Typography variant='caption' color='text.secondary'>
              Restarts
            </Typography>
          </Box>
          <Box sx={{ textAlign: 'center' }}>
            <Typography
              variant='h6'
              sx={{
                fontWeight: 700,
                lineHeight: 1.1,
                color: (watchdog?.consecutiveErrors ?? 0) > 0 ? 'warning.main' : 'text.primary',
              }}
            >
              {watchdog?.consecutiveErrors ?? 0}
            </Typography>
            <Typography variant='caption' color='text.secondary'>
              Errors
            </Typography>
          </Box>
        </Box>

        <Box
          sx={{
            p: 1.5,
            borderRadius: '10px',
            border: '1px solid',
            borderColor: 'divider',
            bgcolor: 'background.default',
            display: 'flex',
            flexDirection: 'column',
            gap: 0.75,
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
            <Typography variant='caption' sx={{ fontWeight: 700 }}>
              <code>server.lease.json</code>
            </Typography>
            <Chip
              size='small'
              label={
                !serverLease?.held
                  ? 'NO LEASE'
                  : serverLease.state === 'draining'
                    ? 'DRAINING'
                    : serverLease.stale
                      ? 'STALE'
                      : 'ACTIVE'
              }
              color={leaseBadgeColor}
              sx={{ height: 18, fontSize: '0.62rem', fontWeight: 700 }}
            />
          </Box>

          {serverLease?.held ? (
            <>
              <Typography variant='caption' color='text.secondary' sx={{ display: 'block' }}>
                PID <b>{serverLease.pid}</b> · Port <b>{serverLease.port}</b> · ID{' '}
                <code>{serverLease.instanceId?.slice(0, 8) ?? '—'}</code>
                {serverLease.expiresAtMs ? ` · ${formatRemaining(serverLease.expiresAtMs, now)}` : ''}
              </Typography>
              {serverLease.state === 'draining' && (
                <Typography variant='caption' sx={{ color: '#8b5cf6', display: 'block' }}>
                  Draining{serverLease.drainReason ? `: ${serverLease.drainReason}` : ''}
                  {serverLease.drainingSince ? ` (since ${new Date(serverLease.drainingSince).toLocaleTimeString()})` : ''}
                </Typography>
              )}
              {ttlProgress !== undefined && (
                <LinearProgress
                  variant='determinate'
                  value={ttlProgress}
                  sx={{
                    height: 5,
                    borderRadius: 3,
                    bgcolor: alpha(primaryColor, 0.14),
                    '& .MuiLinearProgress-bar': { bgcolor: primaryColor },
                  }}
                />
              )}
            </>
          ) : (
            <Typography variant='caption' color='text.secondary'>
              No active server lease file detected.
            </Typography>
          )}
        </Box>
      </Box>
    </Paper>
  );
};
