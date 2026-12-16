import React, { useEffect, useState } from 'react';
import { Box, Button, Chip, LinearProgress, Stack, Typography } from '@mui/material';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import TimelineRoundedIcon from '@mui/icons-material/TimelineRounded';
import type { OtlpTracePayload, RunTrace, TraceSpanKind } from '../../core/telemetry/trace_store.js';
import { ApiError, apiJson } from '../services/apiClient.js';

const KIND_COLOR: Record<TraceSpanKind, string> = {
  run: '#64748b',
  routing: '#a855f7',
  stage: '#38bdf8',
  agent: '#22c55e',
  tool: '#f59e0b',
  approval: '#ec4899',
};

const fmtUsd = (n: number) => `$${n.toFixed(n < 0.01 && n > 0 ? 4 : 3)}`;

export const RunTraceWaterfall: React.FC<{ initiativeId: string }> = ({ initiativeId }) => {
  const [trace, setTrace] = useState<RunTrace | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setTrace(null);
    setMissing(false);
    apiJson<{ trace: RunTrace }>(`/observability/traces/${encodeURIComponent(initiativeId)}`, undefined, 'GET')
      .then((res) => {
        if (!cancelled) setTrace(res.trace);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) setMissing(true);
      });
    return () => {
      cancelled = true;
    };
  }, [initiativeId]);

  if (missing || !trace) return null;

  const startBase = trace.startedAt;
  const totalDuration = Math.max(1, trace.durationMs ?? (Date.now() - startBase));

  const downloadOtlp = async () => {
    const payload = await apiJson<OtlpTracePayload>(`/observability/traces/${encodeURIComponent(initiativeId)}/otlp`, undefined, 'GET');
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `trace-${initiativeId}.otlp.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Box sx={{ mt: 2, p: 1.5, borderRadius: 2, border: '1px solid', borderColor: 'divider' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, mb: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <TimelineRoundedIcon fontSize='small' color='primary' />
          <Typography variant='caption' sx={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 700 }} color='text.secondary'>
            Execution Trace Waterfall ({trace.spans.length} spans)
          </Typography>
        </Box>
        <Button size='small' variant='outlined' startIcon={<DownloadRoundedIcon />} onClick={() => void downloadOtlp()}>
          OTLP JSON
        </Button>
      </Box>

      {trace.cost && (
        <Stack direction='row' spacing={0.75} useFlexGap flexWrap='wrap' sx={{ mb: 1.25 }}>
          <Chip size='small' label={`Actual ${fmtUsd(trace.cost.actualUsd)}`} color='primary' variant='outlined' />
          {trace.cost.slmSavingsUsd > 0 && (
            <Chip size='small' color='success' variant='outlined' label={`SLM Saved ${fmtUsd(trace.cost.slmSavingsUsd)}`} />
          )}
          {trace.cost.cachedSavingsUsd > 0 && (
            <Chip size='small' color='info' variant='outlined' label={`Cache Saved ${fmtUsd(trace.cost.cachedSavingsUsd)}`} />
          )}
          <Chip size='small' variant='outlined' label={`${(totalDuration / 1000).toFixed(2)}s`} />
        </Stack>
      )}

      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        {trace.spans.slice(0, 30).map((span) => {
          const offsetPct = Math.max(0, Math.min(98, ((span.startMs - startBase) / totalDuration) * 100));
          const dur = Math.max(1, span.durationMs ?? ((span.endMs ?? Date.now()) - span.startMs));
          const widthPct = Math.max(2, Math.min(100 - offsetPct, (dur / totalDuration) * 100));
          return (
            <Box key={span.spanId} sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1 }}>
                <Typography variant='caption' noWrap sx={{ fontFamily: 'monospace' }}>
                  [{span.kind}] {span.name}
                </Typography>
                <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace', flexShrink: 0 }}>
                  {dur}ms
                </Typography>
              </Box>
              <Box sx={{ position: 'relative', height: 6, borderRadius: 1, bgcolor: 'action.hover', overflow: 'hidden' }}>
                <Box
                  sx={{
                    position: 'absolute',
                    left: `${offsetPct}%`,
                    width: `${widthPct}%`,
                    top: 0,
                    bottom: 0,
                    borderRadius: 1,
                    bgcolor: span.status === 'failed' ? 'error.main' : KIND_COLOR[span.kind],
                  }}
                />
              </Box>
            </Box>
          );
        })}
        {trace.spans.some((s) => s.status === 'running') && <LinearProgress sx={{ mt: 0.5, height: 2 }} />}
      </Box>
    </Box>
  );
};
