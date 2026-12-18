import React, { useEffect, useState } from 'react';
import { Box, Chip, Tooltip } from '@mui/material';
import SpeedRoundedIcon from '@mui/icons-material/SpeedRounded';
import BuildCircleRoundedIcon from '@mui/icons-material/BuildCircleRounded';
import VerifiedRoundedIcon from '@mui/icons-material/VerifiedRounded';
import CategoryRoundedIcon from '@mui/icons-material/CategoryRounded';
import { apiFetch } from '../services/apiClient.js';

interface ArchetypeRow {
  archetype: string;
  runs: number;
  passRatePct: number;
  firstPassRatePct: number;
  retryRatePct: number;
  avgAttempts: number;
  medianDurationMs: number | null;
  p95DurationMs: number | null;
}

interface RunScorecardPayload {
  scorecard?: {
    window: number;
    qualityGate: {
      passRatePct: number | null;
      firstPassRatePct: number | null;
      passed: number;
      evaluated: number;
    };
    toolEfficiency: {
      totalCalls: number;
      failedCalls: number;
      repeatedCalls: number;
      wastedRatioPct: number | null;
    };
    promptEfficiency: {
      medianAgentMs: number | null;
      p95AgentMs: number | null;
      cachedNodes: number;
      totalNodes: number;
      cacheHitPct: number | null;
    };
    byArchetype?: ArchetypeRow[];
  };
}

function fmtMs(ms: number | null): string {
  if (ms === null) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

export const RunScorecardStrip: React.FC<{ density?: 'calm' | 'war-room' }> = ({ density = 'calm' }) => {
  const [data, setData] = useState<RunScorecardPayload['scorecard'] | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await apiFetch('/api/observability/scorecard?window=20');
        if (!res.ok) return;
        const json = (await res.json()) as RunScorecardPayload;
        if (active && json.scorecard) setData(json.scorecard);
      } catch {
        // Best-effort telemetry strip
      }
    };
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  if (!data) return null;

  const { qualityGate, toolEfficiency, promptEfficiency, byArchetype = [] } = data;
  const gateLabel =
    qualityGate.firstPassRatePct !== null
      ? `1st-Pass Gate: ${qualityGate.firstPassRatePct}% (${qualityGate.passed}/${qualityGate.evaluated})`
      : '1st-Pass Gate: —';
  const toolLabel =
    toolEfficiency.wastedRatioPct !== null
      ? `Tool Waste: ${toolEfficiency.wastedRatioPct}% (${toolEfficiency.failedCalls}f/${toolEfficiency.repeatedCalls}r)`
      : 'Tool Waste: —';
  const evalLabel = `Agent p50: ${fmtMs(promptEfficiency.medianAgentMs)}${promptEfficiency.cacheHitPct !== null ? ` · Cache ${promptEfficiency.cacheHitPct}%` : ''}`;

  const archetypeTooltip = byArchetype
    .map(
      (a) =>
        `${a.archetype} (${a.runs}x): p50 ${fmtMs(a.medianDurationMs)}, p95 ${fmtMs(a.p95DurationMs)}, retry ${a.retryRatePct}% (avg ${a.avgAttempts}x), pass ${a.passRatePct}%`
    )
    .join(' | ');

  return (
    <Box
      data-testid='run-scorecard-strip'
      sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75 }}
    >
      <Tooltip title={`Rolling ${data.window}-run QualityGate pass rate (excludes env/policy blocks)`}>
        <Chip
          size='small'
          variant='outlined'
          icon={<VerifiedRoundedIcon sx={{ fontSize: 14 }} />}
          color={qualityGate.firstPassRatePct !== null && qualityGate.firstPassRatePct >= 75 ? 'success' : qualityGate.firstPassRatePct !== null && qualityGate.firstPassRatePct < 50 ? 'warning' : 'default'}
          label={gateLabel}
          sx={{ fontWeight: 600, fontSize: '0.7rem' }}
        />
      </Tooltip>
      <Tooltip title={`Failed (${toolEfficiency.failedCalls}) + repeated (${toolEfficiency.repeatedCalls}) out of ${toolEfficiency.totalCalls} tool calls`}>
        <Chip
          size='small'
          variant='outlined'
          icon={<BuildCircleRoundedIcon sx={{ fontSize: 14 }} />}
          color={toolEfficiency.wastedRatioPct !== null && toolEfficiency.wastedRatioPct <= 10 ? 'success' : toolEfficiency.wastedRatioPct !== null && toolEfficiency.wastedRatioPct >= 25 ? 'warning' : 'default'}
          label={toolLabel}
          sx={{ fontWeight: 600, fontSize: '0.7rem' }}
        />
      </Tooltip>
      <Tooltip title={`Agent median ${fmtMs(promptEfficiency.medianAgentMs)}, p95 ${fmtMs(promptEfficiency.p95AgentMs)}; ${promptEfficiency.cachedNodes}/${promptEfficiency.totalNodes} cached nodes`}>
        <Chip
          size='small'
          variant='outlined'
          icon={<SpeedRoundedIcon sx={{ fontSize: 14 }} />}
          label={evalLabel}
          sx={{ fontWeight: 600, fontSize: '0.7rem' }}
        />
      </Tooltip>
      {byArchetype.length > 0 && density === 'calm' && (
        <Tooltip title={archetypeTooltip}>
          <Chip
            data-testid='archetype-telemetry-summary'
            size='small'
            variant='outlined'
            icon={<CategoryRoundedIcon sx={{ fontSize: 14 }} />}
            label={`${byArchetype[0]!.archetype}: ${fmtMs(byArchetype[0]!.medianDurationMs)} · ${byArchetype[0]!.retryRatePct}% retry`}
            sx={{ fontWeight: 600, fontSize: '0.7rem' }}
          />
        </Tooltip>
      )}
      {density === 'war-room' &&
        byArchetype.slice(0, 4).map((a) => (
          <Tooltip
            key={a.archetype}
            title={`${a.archetype} (${a.runs} runs): p50 ${fmtMs(a.medianDurationMs)}, p95 ${fmtMs(a.p95DurationMs)}, retry ${a.retryRatePct}% (avg ${a.avgAttempts} attempts), 1st-pass ${a.firstPassRatePct}%`}
          >
            <Chip
              data-testid={`archetype-chip-${a.archetype}`}
              size='small'
              variant='outlined'
              icon={<CategoryRoundedIcon sx={{ fontSize: 14 }} />}
              color={a.retryRatePct >= 50 ? 'warning' : 'default'}
              label={`${a.archetype} (${a.runs}): ${fmtMs(a.medianDurationMs)} · ${a.retryRatePct}% retry`}
              sx={{ fontWeight: 600, fontSize: '0.7rem' }}
            />
          </Tooltip>
        ))}
    </Box>
  );
};
