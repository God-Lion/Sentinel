import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Button, Chip, LinearProgress, Stack, Typography } from '@mui/material';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import PauseRoundedIcon from '@mui/icons-material/PauseRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import TimelineRoundedIcon from '@mui/icons-material/TimelineRounded';
import type { OtlpTracePayload, RunTrace, TraceDiagnostic, TraceSpanKind } from '../../core/telemetry/trace_store.js';
import { ApiError, apiJson, errorMessage } from '../services/apiClient.js';
import {
  downloadTraceCsv,
  downloadTraceJson,
  downloadTraceMarkdown,
  downloadTraceSvg,
} from '../services/traceExport.js';

const KIND_COLOR: Record<TraceSpanKind, string> = {
  run: '#64748b',
  routing: '#a855f7',
  stage: '#38bdf8',
  agent: '#22c55e',
  tool: '#f59e0b',
  approval: '#ec4899',
  queue: '#fb923c',
  voice: '#06b6d4',
};

const QUEUE_WAIT_COLOR = '#fb923c';

function spanTiming(span: RunTrace['spans'][number]) {
  const dur = Math.max(1, span.durationMs ?? ((span.endMs ?? Date.now()) - span.startMs));
  const rawQueue = span.queueWaitMs ?? (typeof span.attributes?.queueWaitMs === 'number' ? span.attributes.queueWaitMs : 0);
  const queueWaitMs = Math.max(0, rawQueue);
  const rawCompute = span.computeMs ?? (typeof span.attributes?.computeMs === 'number' ? span.attributes.computeMs : undefined);
  const computeMs = rawCompute !== undefined ? Math.max(0, rawCompute) : span.kind === 'queue' ? 0 : Math.max(0, dur - queueWaitMs);
  return { dur, queueWaitMs, computeMs };
}

const fmtUsd = (n: number) => `$${n.toFixed(n < 0.01 && n > 0 ? 4 : 3)}`;

export const RunTraceWaterfall: React.FC<{ initiativeId: string }> = ({ initiativeId }) => {
  const [trace, setTrace] = useState<RunTrace | null>(null);
  const [diagnostic, setDiagnostic] = useState<TraceDiagnostic | null>(null);
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const fetchTrace = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await apiJson<{ trace: RunTrace; diagnostic?: TraceDiagnostic }>(
        `/observability/traces/${encodeURIComponent(initiativeId)}`,
        undefined,
        'GET'
      );
      if (controller.signal.aborted) return;
      setTrace(res.trace);
      setDiagnostic(res.diagnostic ?? null);
      setMissing(false);
      setLoadError(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 404) {
        setMissing(true);
        setLoadError(null);
      } else {
        setLoadError(errorMessage(err));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [initiativeId]);

  useEffect(() => {
    setTrace(null);
    setDiagnostic(null);
    setSelectedSpanId(null);
    setMissing(false);
    setLoadError(null);
    setExportError(null);
    setLoading(true);
    void fetchTrace();
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchTrace]);

  const hasRunning = Boolean(trace?.spans.some((s) => s.status === 'running'));

  useEffect(() => {
    // Stop polling immediately on 404/error or when paused/completed so a stale drawer never hammers a restarted server
    if (!hasRunning || paused || missing || loadError) return;
    const timer = setInterval(() => void fetchTrace(), 2_500);
    return () => clearInterval(timer);
  }, [hasRunning, paused, missing, loadError, fetchTrace]);

  if (loading && !trace) {
    return (
      <Box sx={{ mt: 2, p: 1.5, borderRadius: 2, border: '1px solid', borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 1 }}>
          <TimelineRoundedIcon fontSize='small' color='primary' />
          <Typography variant='caption' sx={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 700 }} color='text.secondary'>
            Execution Trace Waterfall
          </Typography>
        </Box>
        <LinearProgress sx={{ height: 2 }} />
      </Box>
    );
  }

  if (missing || loadError || !trace) {
    return (
      <Box sx={{ mt: 2, p: 1.5, borderRadius: 2, border: '1px dashed', borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <TimelineRoundedIcon fontSize='small' color='disabled' />
            <Typography variant='caption' sx={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 700 }} color='text.secondary'>
              Execution Trace Waterfall
            </Typography>
          </Box>
          <Button
            size='small'
            variant='text'
            startIcon={<RefreshRoundedIcon fontSize='small' />}
            onClick={() => {
              setLoading(true);
              void fetchTrace();
            }}
          >
            Retry
          </Button>
        </Box>
        <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mt: 0.5 }}>
          {loadError
            ? `Could not load trace for ${initiativeId}: ${loadError}`
            : `No in-memory trace found for ${initiativeId}. Traces are stored in server memory and cleared on restart, or have not started recording yet.`}
        </Typography>
      </Box>
    );
  }

  const selectedSpan = selectedSpanId ? trace.spans.find((s) => s.spanId === selectedSpanId) : undefined;

  const startBase = trace.startedAt;
  const totalDuration = Math.max(1, trace.durationMs ?? (Date.now() - startBase));
  const timings = trace.spans.map((span) => ({ span, ...spanTiming(span) }));
  const totalQueueWaitMs = timings.reduce((sum, t) => sum + (t.span.kind === 'queue' ? t.queueWaitMs : 0), 0);
  const totalComputeMs = timings.reduce(
    (sum, t) => sum + (t.span.kind === 'run' || t.span.kind === 'queue' ? 0 : t.computeMs),
    0
  );

  const downloadOtlp = async () => {
    setExportError(null);
    try {
      const payload = await apiJson<OtlpTracePayload>(`/observability/traces/${encodeURIComponent(initiativeId)}/otlp`, undefined, 'GET');
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `trace-${initiativeId}.otlp.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(`OTLP export failed: ${errorMessage(err)}`);
    }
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
        <Stack direction='row' spacing={0.5} useFlexGap flexWrap='wrap'>
          {hasRunning && (
            <Button
              size='small'
              variant='outlined'
              startIcon={paused ? <PlayArrowRoundedIcon /> : <PauseRoundedIcon />}
              onClick={() => setPaused((p) => !p)}
            >
              {paused ? 'Resume' : 'Pause'}
            </Button>
          )}
          <Button size='small' variant='outlined' onClick={() => downloadTraceJson(trace, diagnostic)}>
            JSON
          </Button>
          <Button size='small' variant='outlined' onClick={() => downloadTraceCsv(trace)}>
            CSV
          </Button>
          <Button size='small' variant='outlined' onClick={() => downloadTraceSvg(trace, diagnostic)}>
            SVG
          </Button>
          <Button size='small' variant='outlined' onClick={() => downloadTraceMarkdown(trace, diagnostic)}>
            MD
          </Button>
          <Button size='small' variant='outlined' startIcon={<DownloadRoundedIcon />} onClick={() => void downloadOtlp()}>
            OTLP
          </Button>
        </Stack>
      </Box>

      {exportError && (
        <Typography variant='caption' color='error.main' sx={{ display: 'block', mb: 1 }}>
          {exportError}
        </Typography>
      )}

      {(trace.cost || totalQueueWaitMs > 0 || totalComputeMs > 0) && (
        <Stack direction='row' spacing={0.75} useFlexGap flexWrap='wrap' sx={{ mb: 1.25 }}>
          {trace.cost && (
            <Chip size='small' label={`Actual ${fmtUsd(trace.cost.actualUsd)}`} color='primary' variant='outlined' />
          )}
          {trace.cost && trace.cost.slmSavingsUsd > 0 && (
            <Chip size='small' color='success' variant='outlined' label={`SLM Saved ${fmtUsd(trace.cost.slmSavingsUsd)}`} />
          )}
          {trace.cost && trace.cost.cachedSavingsUsd > 0 && (
            <Chip size='small' color='info' variant='outlined' label={`Cache Saved ${fmtUsd(trace.cost.cachedSavingsUsd)}`} />
          )}
          {totalQueueWaitMs > 0 && (
            <Chip size='small' variant='outlined' sx={{ borderColor: QUEUE_WAIT_COLOR, color: QUEUE_WAIT_COLOR }} label={`Queue Wait ${totalQueueWaitMs}ms`} />
          )}
          {totalComputeMs > 0 && (
            <Chip size='small' variant='outlined' color='success' label={`Compute ${totalComputeMs}ms`} />
          )}
          {diagnostic && diagnostic.unexplainedMs >= 250 && (
            <Chip
              size='small'
              color='warning'
              variant='outlined'
              title='Wall-clock time not covered by instrumented spans (event loop, retrieval, or WS hop)'
              label={`Gap ${diagnostic.unexplainedMs}ms`}
            />
          )}
          {diagnostic && diagnostic.signature !== 'ok' && (
            <Chip
              size='small'
              color='warning'
              variant='outlined'
              title={diagnostic.reason}
              label={`Signal: ${diagnostic.signature}`}
            />
          )}
          <Chip size='small' variant='outlined' label={`${(totalDuration / 1000).toFixed(2)}s`} />
        </Stack>
      )}

      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        {timings.slice(0, 30).map(({ span, dur, queueWaitMs, computeMs }) => {
          const offsetPct = Math.max(0, Math.min(98, ((span.startMs - startBase) / totalDuration) * 100));
          const spanTotalMs = span.kind !== 'queue' && queueWaitMs > 0 ? queueWaitMs + computeMs : dur;
          const totalWidthPct = Math.max(2, Math.min(100 - offsetPct, (spanTotalMs / totalDuration) * 100));
          const queuePctOfBar = span.kind !== 'queue' && queueWaitMs > 0 ? Math.min(100, (queueWaitMs / Math.max(1, spanTotalMs)) * 100) : 0;
          const computeWidthPct = Math.max(0, 100 - queuePctOfBar);
          const timingLabel =
            span.kind === 'queue'
              ? `wait ${queueWaitMs || dur}ms`
              : queueWaitMs > 0
                ? `${spanTotalMs}ms (q:${queueWaitMs}ms / c:${computeMs}ms)`
                : `${dur}ms`;
          const isSelected = selectedSpanId === span.spanId;
          return (
            <Box
              key={span.spanId}
              role='button'
              tabIndex={0}
              onClick={() => setSelectedSpanId((prev) => (prev === span.spanId ? null : span.spanId))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setSelectedSpanId((prev) => (prev === span.spanId ? null : span.spanId));
                }
              }}
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: 0.25,
                p: 0.5,
                borderRadius: 1,
                cursor: 'pointer',
                bgcolor: isSelected ? 'action.selected' : 'transparent',
                transition: 'background-color 120ms ease',
                '&:hover': { bgcolor: isSelected ? 'action.selected' : 'action.hover' },
              }}
            >
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1 }}>
                <Typography variant='caption' noWrap sx={{ fontFamily: 'monospace' }}>
                  [{span.kind}] {span.name}
                </Typography>
                <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace', flexShrink: 0 }}>
                  {timingLabel}
                </Typography>
              </Box>
              <Box sx={{ position: 'relative', height: 6, borderRadius: 1, bgcolor: 'action.hover', overflow: 'hidden' }}>
                <Box
                  sx={{
                    position: 'absolute',
                    left: `${offsetPct}%`,
                    width: `${totalWidthPct}%`,
                    top: 0,
                    bottom: 0,
                    borderRadius: 1,
                    display: 'flex',
                    overflow: 'hidden',
                    transition: 'width 180ms ease, left 180ms ease',
                    ...(span.status === 'running' && !paused
                      ? {
                          '@media (prefers-reduced-motion: no-preference)': {
                            animation: 'tracePulse 1.2s ease-in-out infinite',
                          },
                          '@keyframes tracePulse': {
                            '0%, 100%': { opacity: 1 },
                            '50%': { opacity: 0.55 },
                          },
                        }
                      : {}),
                  }}
                >
                  {queuePctOfBar > 0 && (
                    <Box
                      sx={{
                        width: `${queuePctOfBar}%`,
                        height: '100%',
                        bgcolor: QUEUE_WAIT_COLOR,
                        opacity: 0.85,
                      }}
                    />
                  )}
                  <Box
                    sx={{
                      width: queuePctOfBar > 0 ? `${computeWidthPct}%` : '100%',
                      height: '100%',
                      bgcolor: span.status === 'failed' ? 'error.main' : KIND_COLOR[span.kind],
                    }}
                  />
                </Box>
              </Box>
            </Box>
          );
        })}
        {hasRunning && !paused && <LinearProgress sx={{ mt: 0.5, height: 2 }} />}
      </Box>

      {selectedSpan && (
        <Box sx={{ mt: 1.25, p: 1, borderRadius: 1.5, bgcolor: 'action.hover', border: '1px solid', borderColor: 'divider' }}>
          <Typography variant='caption' sx={{ fontFamily: 'monospace', fontWeight: 700, display: 'block', mb: 0.5 }}>
            {selectedSpan.name} ({selectedSpan.kind} · {selectedSpan.status})
          </Typography>
          <Stack direction='row' spacing={1} useFlexGap flexWrap='wrap'>
            <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
              duration: {selectedSpan.durationMs ?? 0}ms
            </Typography>
            {selectedSpan.queueWaitMs !== undefined && (
              <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
                queueWait: {selectedSpan.queueWaitMs}ms
              </Typography>
            )}
            {selectedSpan.computeMs !== undefined && (
              <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
                compute: {selectedSpan.computeMs}ms
              </Typography>
            )}
            {Object.entries(selectedSpan.attributes ?? {}).map(([k, v]) => (
              <Typography key={k} variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
                {k}: {String(v)}
              </Typography>
            ))}
          </Stack>
        </Box>
      )}
    </Box>
  );
};
