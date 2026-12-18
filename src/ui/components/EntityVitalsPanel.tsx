/**
 * Living Physiological Vitals & Internal Monologue Panel.
 *
 * Renders real-time metabolic rate, neural coherence, consciousness state,
 * interactive autonomic routines (Dream, Patrol, Reflect), and live first-person cognitive thoughts.
 */
import React, { useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import Chip from '@mui/material/Chip';
import Grid from '@mui/material/Grid';
import Button from '@mui/material/Button';
import LinearProgress from '@mui/material/LinearProgress';
import CircularProgress from '@mui/material/CircularProgress';
import Tooltip from '@mui/material/Tooltip';
import IconButton from '@mui/material/IconButton';
import Collapse from '@mui/material/Collapse';
import AutoAwesomeRoundedIcon from '@mui/icons-material/AutoAwesomeRounded';
import PsychologyRoundedIcon from '@mui/icons-material/PsychologyRounded';
import SecurityRoundedIcon from '@mui/icons-material/SecurityRounded';
import ShieldRoundedIcon from '@mui/icons-material/ShieldRounded';
import BedtimeRoundedIcon from '@mui/icons-material/BedtimeRounded';
import VisibilityRoundedIcon from '@mui/icons-material/VisibilityRounded';
import SelfImprovementRoundedIcon from '@mui/icons-material/SelfImprovementRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import ExpandLessRoundedIcon from '@mui/icons-material/ExpandLessRounded';
import FiberManualRecordRoundedIcon from '@mui/icons-material/FiberManualRecordRounded';
import ElectricBoltRoundedIcon from '@mui/icons-material/ElectricBoltRounded';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import RestartAltRoundedIcon from '@mui/icons-material/RestartAltRounded';
import { useEntityStore } from '../hooks/useEntityStore.js';
import type { ConsciousnessState, ThoughtTone } from '../../core/entity/state.js';

const STATE_CONFIG: Record<
  ConsciousnessState,
  { label: string; color: string; bg: string; border: string; glow: string; icon: React.ReactNode }
> = {
  AWAKE: {
    label: 'AWAKE (VIGILANT)',
    color: '#34D399',
    bg: 'rgba(16, 185, 129, 0.12)',
    border: 'rgba(52, 211, 153, 0.4)',
    glow: '0 0 24px rgba(16, 185, 129, 0.35)',
    icon: <ElectricBoltRoundedIcon sx={{ fontSize: 16 }} />,
  },
  ALERT: {
    label: 'ALERT (DEFENSIVE)',
    color: '#F87171',
    bg: 'rgba(239, 68, 68, 0.15)',
    border: 'rgba(248, 113, 113, 0.45)',
    glow: '0 0 28px rgba(239, 68, 68, 0.45)',
    icon: <SecurityRoundedIcon sx={{ fontSize: 16 }} />,
  },
  DREAMING: {
    label: 'DREAMING (SYNTHESIZING)',
    color: '#C084FC',
    bg: 'rgba(168, 85, 247, 0.15)',
    border: 'rgba(192, 132, 252, 0.4)',
    glow: '0 0 28px rgba(168, 85, 247, 0.4)',
    icon: <BedtimeRoundedIcon sx={{ fontSize: 16 }} />,
  },
  MEDITATING: {
    label: 'MEDITATING (RESTING)',
    color: '#818CF8',
    bg: 'rgba(99, 102, 241, 0.12)',
    border: 'rgba(129, 140, 248, 0.35)',
    glow: '0 0 20px rgba(99, 102, 241, 0.3)',
    icon: <SelfImprovementRoundedIcon sx={{ fontSize: 16 }} />,
  },
  HIBERNATING: {
    label: 'HIBERNATING (LOW ENERGY)',
    color: '#9CA3AF',
    bg: 'rgba(156, 163, 175, 0.12)',
    border: 'rgba(156, 163, 175, 0.35)',
    glow: '0 0 20px rgba(156, 163, 175, 0.3)',
    icon: <BedtimeRoundedIcon sx={{ fontSize: 16 }} />,
  },
  EVOLVING: {
    label: 'EVOLVING (MUTATING)',
    color: '#F472B6',
    bg: 'rgba(236, 72, 153, 0.15)',
    border: 'rgba(244, 114, 182, 0.45)',
    glow: '0 0 32px rgba(236, 72, 153, 0.5)',
    icon: <AutoAwesomeRoundedIcon sx={{ fontSize: 16 }} />,
  },
};

const TONE_BADGES: Record<ThoughtTone, { label: string; color: string; border: string }> = {
  deliberate: { label: 'Deliberating', color: '#60A5FA', border: 'rgba(96, 165, 250, 0.3)' },
  alert: { label: 'Incident Reflex', color: '#F87171', border: 'rgba(248, 113, 113, 0.3)' },
  healing: { label: 'Immune Healing', color: '#34D399', border: 'rgba(52, 211, 153, 0.3)' },
  contemplative: { label: 'Introspection', color: '#C084FC', border: 'rgba(192, 132, 252, 0.3)' },
  observing: { label: 'Perceiving', color: '#94A3B8', border: 'rgba(148, 163, 184, 0.25)' },
};

export interface EntityVitalsPanelProps {
  /** `calm` collapses telemetry gauges, routine buttons, and monologue stream by default; `war-room` shows everything. */
  density?: 'calm' | 'war-room';
}

export const EntityVitalsPanel: React.FC<EntityVitalsPanelProps> = ({ density = 'calm' }) => {
  const vitals = useEntityStore((s) => s.vitals);
  const thoughts = useEntityStore((s) => s.thoughts);
  const streaming = useEntityStore((s) => s.streaming);
  const activeRoutine = useEntityStore((s) => s.activeRoutine);
  const triggerRoutine = useEntityStore((s) => s.triggerRoutine);
  const resetCoherence = useEntityStore((s) => s.reset);
  const startStreaming = useEntityStore((s) => s.startStreaming);
  const fetchVitals = useEntityStore((s) => s.fetchVitals);

  const [detailsExpanded, setDetailsExpanded] = useState(density === 'war-room');
  const [monologueExpanded, setMonologueExpanded] = useState(density === 'war-room');
  const [monologueHovered, setMonologueHovered] = useState(false);
  const monologueScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDetailsExpanded(density === 'war-room');
    setMonologueExpanded(density === 'war-room');
  }, [density]);

  useEffect(() => {
    const stop = startStreaming();
    return stop;
  }, [startStreaming]);

  // Auto-scroll monologue to newest thoughts (paused while hovering so text does not jitter)
  useEffect(() => {
    if (monologueScrollRef.current && !monologueHovered) {
      monologueScrollRef.current.scrollTop = monologueScrollRef.current.scrollHeight;
    }
  }, [thoughts, monologueHovered]);

  const latestThought = thoughts[thoughts.length - 1];

  const stateKey: ConsciousnessState = vitals?.state ?? 'AWAKE';
  const cfg = STATE_CONFIG[stateKey] || STATE_CONFIG.AWAKE;
  const energyPercent = vitals?.metabolism?.energyPercent ?? 100;
  const passRate = vitals?.coherence?.qualityGatePassRate ?? 100;
  const zeroTrustRisk = vitals?.coherence?.zeroTrustRiskIndex ?? 0;

  const formatTime = (ts: number | null) => {
    if (!ts) return 'Never';
    const sec = Math.floor((Date.now() - ts) / 1000);
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    return `${Math.floor(min / 60)}h ago`;
  };

  return (
    <Paper
      elevation={0}
      sx={{
        borderRadius: '24px',
        border: '1px solid',
        borderColor: cfg.border,
        background: `radial-gradient(ellipse 100% 60% at 50% -20%, ${cfg.bg} 0%, rgba(15, 23, 42, 0.8) 75%, rgba(10, 15, 29, 0.95) 100%)`,
        backdropFilter: 'blur(24px)',
        boxShadow: `${cfg.glow}, 0 20px 48px -10px rgba(0, 0, 0, 0.6)`,
        overflow: 'hidden',
        transition: 'all 0.5s cubic-bezier(0.4, 0, 0.2, 1)',
        p: detailsExpanded || monologueExpanded ? { xs: 2, md: 2.5 } : { xs: 1.5, md: 2 },
      }}
    >
      {/* Header Deck: Slim Status Bar + Progressive Disclosure Toggle */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0, flex: '1 1 280px' }}>
          <Box
            sx={{
              width: 36,
              height: 36,
              borderRadius: '50%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: cfg.bg,
              border: `1.5px solid ${cfg.color}`,
              flexShrink: 0,
            }}
          >
            <PsychologyRoundedIcon sx={{ color: cfg.color, fontSize: 20 }} />
          </Box>

          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <Typography variant='subtitle1' sx={{ fontWeight: 800, letterSpacing: '-0.02em', color: '#F8FAFC' }}>
                Autonomic Nervous System
              </Typography>
              <Chip
                icon={cfg.icon as React.ReactElement}
                label={cfg.label}
                size='small'
                sx={{
                  fontWeight: 800,
                  fontSize: '0.7rem',
                  letterSpacing: '0.04em',
                  backgroundColor: cfg.bg,
                  borderColor: cfg.border,
                  color: cfg.color,
                  border: '1px solid',
                }}
              />
              {streaming && (
                <Chip
                  icon={<FiberManualRecordRoundedIcon sx={{ fontSize: 10, color: '#34D399' }} />}
                  label='LIVE'
                  size='small'
                  variant='outlined'
                  sx={{
                    fontSize: '0.64rem',
                    fontWeight: 700,
                    height: 20,
                    color: '#34D399',
                    borderColor: 'rgba(52, 211, 153, 0.3)',
                  }}
                />
              )}
            </Box>
            <Typography variant='caption' sx={{ color: 'rgba(226, 232, 240, 0.72)', display: 'block', mt: 0.25 }} noWrap>
              {vitals?.currentFocus?.title
                ? `Active: ${vitals.currentFocus.title}`
                : vitals?.stateReason || 'Observing continuous environmental telemetry and homeostatic balance.'}
            </Typography>
          </Box>
        </Box>

        {/* Right controls: Details toggle + Monologue ticker toggle */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0, flexWrap: 'wrap' }}>
          <Button
            data-testid='vitals-details-toggle'
            size='small'
            variant={detailsExpanded ? 'contained' : 'outlined'}
            color='inherit'
            endIcon={detailsExpanded ? <ExpandLessRoundedIcon fontSize='small' /> : <ExpandMoreRoundedIcon fontSize='small' />}
            onClick={() => setDetailsExpanded((v) => !v)}
            sx={{ py: 0.3, px: 1.25, fontSize: '0.74rem', borderColor: 'rgba(255,255,255,0.16)' }}
          >
            {detailsExpanded ? 'Hide Health' : 'Health & Controls'}
          </Button>
          <Button
            data-testid='monologue-toggle'
            size='small'
            variant='outlined'
            color='inherit'
            endIcon={monologueExpanded ? <ExpandLessRoundedIcon fontSize='small' /> : <ExpandMoreRoundedIcon fontSize='small' />}
            onClick={() => setMonologueExpanded((v) => !v)}
            sx={{ py: 0.3, px: 1.25, fontSize: '0.74rem', borderColor: 'rgba(255,255,255,0.16)' }}
          >
            {monologueExpanded ? 'Hide stream' : `Stream (${thoughts.length})`}
          </Button>
          <IconButton size='small' aria-label='Refresh vitals' onClick={() => void fetchVitals()} sx={{ color: 'text.secondary' }}>
            <RefreshRoundedIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </Box>
      </Box>

      {/* 1-line Monologue Ticker when collapsed */}
      {!monologueExpanded && latestThought && (
        <Box
          data-testid='monologue-ticker'
          onClick={() => setMonologueExpanded(true)}
          sx={{
            mt: 1,
            pt: 1,
            borderTop: '1px solid rgba(255,255,255,0.06)',
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            cursor: 'pointer',
            minWidth: 0,
            '&:hover': { opacity: 0.9 },
          }}
        >
          <Chip
            label={`${thoughts.length} thoughts`}
            size='small'
            sx={{ height: 18, fontSize: '0.66rem', backgroundColor: 'rgba(255, 255, 255, 0.08)', flexShrink: 0 }}
          />
          <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace', minWidth: 0 }} noWrap>
            last: {latestThought.text}
          </Typography>
        </Box>
      )}

      {/* Collapsible Telemetry Bars & Autonomic Routine Triggers */}
      <Collapse in={detailsExpanded}>
        <Box sx={{ mt: 2, pt: 1.5, borderTop: '1px solid rgba(255,255,255,0.08)' }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 1.5 }}>
          <Tooltip title={`Consolidate recent lessons into persistent Mnemory. Last: ${formatTime(vitals?.routines?.dream?.lastExecutedAt ?? null)}`}>
            <Button
              size='small'
              variant='outlined'
              disabled={activeRoutine !== null}
              startIcon={activeRoutine === 'dream' ? <CircularProgress size={14} color='inherit' /> : <BedtimeRoundedIcon sx={{ fontSize: 16 }} />}
              onClick={() => triggerRoutine('dream')}
              sx={{
                borderRadius: '10px',
                borderColor: 'rgba(192, 132, 252, 0.3)',
                color: '#C084FC',
                backgroundColor: 'rgba(168, 85, 247, 0.08)',
                fontWeight: 700,
                fontSize: '0.75rem',
                '&:hover': { backgroundColor: 'rgba(168, 85, 247, 0.2)', borderColor: '#C084FC' },
              }}
            >
              Dream
            </Button>
          </Tooltip>

          <Tooltip title={`Patrol AST architecture drift using Graphify. Last: ${formatTime(vitals?.routines?.patrol?.lastExecutedAt ?? null)}`}>
            <Button
              size='small'
              variant='outlined'
              disabled={activeRoutine !== null}
              startIcon={activeRoutine === 'patrol' ? <CircularProgress size={14} color='inherit' /> : <VisibilityRoundedIcon sx={{ fontSize: 16 }} />}
              onClick={() => triggerRoutine('patrol')}
              sx={{
                borderRadius: '10px',
                borderColor: 'rgba(56, 189, 248, 0.3)',
                color: '#38BDF8',
                backgroundColor: 'rgba(56, 189, 248, 0.08)',
                fontWeight: 700,
                fontSize: '0.75rem',
                '&:hover': { backgroundColor: 'rgba(56, 189, 248, 0.2)', borderColor: '#38BDF8' },
              }}
            >
              Patrol
            </Button>
          </Tooltip>

          <Tooltip title={`Introspect recent runs and formulate self-evolution proposals. Last: ${formatTime(vitals?.routines?.reflect?.lastExecutedAt ?? null)}`}>
            <Button
              size='small'
              variant='outlined'
              disabled={activeRoutine !== null}
              startIcon={activeRoutine === 'reflect' ? <CircularProgress size={14} color='inherit' /> : <AutoAwesomeRoundedIcon sx={{ fontSize: 16 }} />}
              onClick={() => triggerRoutine('reflect')}
              sx={{
                borderRadius: '10px',
                borderColor: 'rgba(244, 114, 182, 0.3)',
                color: '#F472B6',
                backgroundColor: 'rgba(236, 72, 153, 0.08)',
                fontWeight: 700,
                fontSize: '0.75rem',
                '&:hover': { backgroundColor: 'rgba(236, 72, 153, 0.2)', borderColor: '#F472B6' },
              }}
            >
              Reflect
            </Button>
          </Tooltip>

          <Tooltip title={`Survey workspace and extract semantic core context. Last: ${formatTime(vitals?.routines?.orient?.lastExecutedAt ?? null)}`}>
            <Button
              size='small'
              variant='outlined'
              disabled={activeRoutine !== null}
              startIcon={activeRoutine === 'orient' ? <CircularProgress size={14} color='inherit' /> : <VisibilityRoundedIcon sx={{ fontSize: 16 }} />}
              onClick={() => triggerRoutine('orient')}
              sx={{
                borderRadius: '10px',
                borderColor: 'rgba(250, 204, 21, 0.3)',
                color: '#FACC15',
                backgroundColor: 'rgba(250, 204, 21, 0.08)',
                fontWeight: 700,
                fontSize: '0.75rem',
                '&:hover': { backgroundColor: 'rgba(250, 204, 21, 0.2)', borderColor: '#FACC15' },
              }}
            >
              Orient
            </Button>
          </Tooltip>

          <Tooltip title='Acknowledge the earlier failures so the entity judges its health afresh. The run history is kept.'>
            <span>
              <Button
                size='small'
                variant='outlined'
                data-testid='entity-reset'
                disabled={activeRoutine !== null}
                startIcon={activeRoutine === 'reset' ? <CircularProgress size={14} color='inherit' /> : <RestartAltRoundedIcon sx={{ fontSize: 16 }} />}
                onClick={() => void resetCoherence()}
                sx={{
                  borderRadius: '10px',
                  borderColor: 'rgba(248, 113, 113, 0.35)',
                  color: '#F87171',
                  backgroundColor: 'rgba(248, 113, 113, 0.08)',
                  fontWeight: 700,
                  fontSize: '0.75rem',
                  '&:hover': { backgroundColor: 'rgba(248, 113, 113, 0.2)', borderColor: '#F87171' },
                }}
              >
                Reset
              </Button>
            </span>
          </Tooltip>
        </Box>

      {/* Physiological Gauges Strip */}
      <Grid container spacing={2}>
        {/* Frontier Energy */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Box
            sx={{
              p: 2,
              borderRadius: '16px',
              backgroundColor: 'rgba(0, 0, 0, 0.25)',
              border: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
              <Typography variant='caption' sx={{ fontWeight: 800, color: 'text.secondary', textTransform: 'uppercase' }}>
                {vitals?.metabolism?.frontierEnabled === false ? 'Frontier Energy (Local SLM)' : 'Frontier Energy Reserve'}
              </Typography>
              <Typography
                variant='subtitle2'
                sx={{
                  fontWeight: 900,
                  color: vitals?.metabolism?.frontierEnabled === false ? '#34D399' : energyPercent > 35 ? '#34D399' : energyPercent > 10 ? '#FBBF24' : '#F87171',
                }}
              >
                {vitals?.metabolism?.frontierEnabled === false ? 'UNMETERED' : `${energyPercent}%`}
              </Typography>
            </Box>
            <LinearProgress
              variant='determinate'
              value={vitals?.metabolism?.frontierEnabled === false ? 100 : energyPercent}
              sx={{
                height: 7,
                borderRadius: 4,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                '& .MuiLinearProgress-bar': {
                  borderRadius: 4,
                  backgroundColor: '#10B981',
                },
              }}
            />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 1 }}>
              <Typography variant='caption' sx={{ color: 'rgba(255, 255, 255, 0.5)', fontSize: '0.7rem' }}>
                {vitals?.metabolism?.frontierEnabled === false ? 'Burn: $0/hr (Free Local SLM)' : `Burn: $${vitals?.metabolism?.burnRateUsdPerHour ?? 0}/hr`}
              </Typography>
              <Typography variant='caption' sx={{ color: 'rgba(255, 255, 255, 0.5)', fontSize: '0.7rem' }}>
                {vitals?.metabolism?.frontierEnabled === false
                  ? `Spent: $0.00 / $${vitals?.metabolism?.dailyBudgetUsd ?? 50} (Frontier Off)`
                  : `Spent: $${vitals?.metabolism?.spentTodayUsd ?? 0} / $${vitals?.metabolism?.dailyBudgetUsd ?? 50}`}
              </Typography>
            </Box>
          </Box>
        </Grid>

        {/* Neural Coherence */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Box
            sx={{
              p: 2,
              borderRadius: '16px',
              backgroundColor: 'rgba(0, 0, 0, 0.25)',
              border: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
              <Typography variant='caption' sx={{ fontWeight: 800, color: 'text.secondary', textTransform: 'uppercase' }}>
                Neural Coherence (Gate)
              </Typography>
              <Typography
                variant='subtitle2'
                sx={{
                  fontWeight: 900,
                  color: passRate >= 80 ? '#34D399' : passRate >= 50 ? '#FBBF24' : '#F87171',
                }}
              >
                {passRate}% Pass Rate
              </Typography>
            </Box>
            <LinearProgress
              variant='determinate'
              value={passRate}
              sx={{
                height: 7,
                borderRadius: 4,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                '& .MuiLinearProgress-bar': {
                  borderRadius: 4,
                  backgroundColor: passRate >= 80 ? '#34D399' : passRate >= 50 ? '#FBBF24' : '#F87171',
                },
              }}
            />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 1 }}>
              <Typography variant='caption' sx={{ color: 'rgba(255, 255, 255, 0.5)', fontSize: '0.7rem' }}>
                Health: {vitals?.coherence?.healthStatus ?? 'HEALTHY'}
              </Typography>
              <Typography variant='caption' sx={{ color: 'rgba(255, 255, 255, 0.5)', fontSize: '0.7rem' }}>
                Traumas Avoided: {vitals?.coherence?.lessonsCount ?? 0}
              </Typography>
            </Box>
          </Box>
        </Grid>

        {/* Zero-Trust Immune Risk */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Box
            sx={{
              p: 2,
              borderRadius: '16px',
              backgroundColor: 'rgba(0, 0, 0, 0.25)',
              border: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
              <Typography variant='caption' sx={{ fontWeight: 800, color: 'text.secondary', textTransform: 'uppercase' }}>
                Zero-Trust Immune Risk
              </Typography>
              <Typography
                variant='subtitle2'
                sx={{
                  fontWeight: 900,
                  color: zeroTrustRisk < 30 ? '#34D399' : zeroTrustRisk < 70 ? '#FBBF24' : '#F87171',
                }}
              >
                {zeroTrustRisk}/100 {zeroTrustRisk < 30 ? 'Pristine' : zeroTrustRisk < 70 ? 'Moderate' : 'High'}
              </Typography>
            </Box>
            <LinearProgress
              variant='determinate'
              value={zeroTrustRisk}
              sx={{
                height: 7,
                borderRadius: 4,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                '& .MuiLinearProgress-bar': {
                  borderRadius: 4,
                  backgroundColor: zeroTrustRisk < 30 ? '#34D399' : zeroTrustRisk < 70 ? '#FBBF24' : '#F87171',
                },
              }}
            />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 1 }}>
              <Typography variant='caption' sx={{ color: 'rgba(255, 255, 255, 0.5)', fontSize: '0.7rem' }}>
                Immune status: {zeroTrustRisk < 30 ? 'Guarded' : 'Elevated'}
              </Typography>
              <Typography variant='caption' sx={{ color: 'rgba(255, 255, 255, 0.5)', fontSize: '0.7rem' }}>
                Uptime: {Math.floor((vitals?.uptimeSeconds ?? 0) / 60)}m
              </Typography>
            </Box>
          </Box>
        </Grid>
      </Grid>
        </Box>
      </Collapse>

      {/* Internal Monologue Live Stream Strip (paused while hovered) */}
      <Collapse in={monologueExpanded}>
        <Box sx={{ mt: 2 }}>
          <Box
            ref={monologueScrollRef}
            onMouseEnter={() => setMonologueHovered(true)}
            onMouseLeave={() => setMonologueHovered(false)}
            sx={{
              maxHeight: 180,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 1,
              p: 1.5,
              borderRadius: '14px',
              backgroundColor: 'rgba(0, 0, 0, 0.4)',
              border: '1px solid rgba(255, 255, 255, 0.05)',
              fontFamily: 'monospace',
              fontSize: '0.8rem',
              '&::-webkit-scrollbar': { width: 5 },
              '&::-webkit-scrollbar-thumb': { backgroundColor: 'rgba(255, 255, 255, 0.15)', borderRadius: 3 },
            }}
          >
            {thoughts.length === 0 ? (
              <Typography variant='caption' sx={{ color: 'text.secondary', fontStyle: 'italic', p: 1 }}>
                Subconscious quiet. No thoughts streamed yet.
              </Typography>
            ) : (
              thoughts.slice(-30).map((th) => {
                const badge = TONE_BADGES[th.tone] || TONE_BADGES.observing;
                return (
                  <Box
                    key={th.id}
                    sx={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 1.5,
                      py: 0.3,
                      borderBottom: '1px solid rgba(255, 255, 255, 0.03)',
                    }}
                  >
                    <Typography variant='caption' sx={{ color: 'text.secondary', whiteSpace: 'nowrap', fontSize: '0.7rem', mt: 0.2 }}>
                      {new Date(th.timestamp).toLocaleTimeString()}
                    </Typography>
                    <Chip
                      label={badge.label}
                      size='small'
                      sx={{
                        height: 18,
                        fontSize: '0.62rem',
                        fontWeight: 700,
                        backgroundColor: 'transparent',
                        color: badge.color,
                        border: `1px solid ${badge.border}`,
                        whiteSpace: 'nowrap',
                      }}
                    />
                    <Typography
                      variant='body2'
                      sx={{
                        color: '#E2E8F0',
                        fontSize: '0.8rem',
                        lineHeight: 1.4,
                        fontFamily: 'inherit',
                      }}
                    >
                      {th.text}
                    </Typography>
                  </Box>
                );
              })
            )}
          </Box>
        </Box>
      </Collapse>
    </Paper>
  );
};
