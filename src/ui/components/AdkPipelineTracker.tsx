import React from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';
import { useNow } from '../hooks/useNow.js';
import { prettyName } from '../data/pipelineMap.js';
import { StatusIcon, STATUS_META, fmtMs, type ActivityStatus } from './StatusBits.js';

/** Live view of the pipeline: one row per step of the workflow's pipeline.yaml. Every step opens the inspector to show what is happening in it. */
export const AdkPipelineTracker: React.FC = () => {
  const dagNodes = useAgentPipelineStore((state) => state.dagNodes);
  const agentRuns = useAgentPipelineStore((state) => state.agentRuns);
  const executionState = useAgentPipelineStore((state) => state.executionState);
  const activeInitiative = useAgentPipelineStore((state) => state.activeInitiative);
  const catalogStatus = useAgentPipelineStore((state) => state.catalogStatus);
  const catalogError = useAgentPipelineStore((state) => state.catalogError);
  const openInspector = useAgentPipelineStore((state) => state.openInspector);
  const openTask = useTaskBoardStore((state) => state.openTask);
  const activeTask = useTaskBoardStore((state) => state.tasks.find((t) => t.id === activeInitiative?.initiativeId));
  const now = useNow(dagNodes.some((n) => n.status === 'running'));

  const completedCount = dagNodes.filter((n) => n.status === 'completed').length;
  const progressPercent = dagNodes.length ? Math.round((completedCount / dagNodes.length) * 100) : 0;

  return (
    <Paper elevation={0} sx={{ p: 3, borderRadius: '16px', border: '1px solid', borderColor: 'divider', backgroundColor: 'background.paper' }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1, mb: 1.5 }}>
        <Box>
          <Typography variant='h6' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            Pipeline
            <Chip
              label={executionState === 'paused_approval' ? 'WAITING FOR YOU' : executionState.toUpperCase()}
              size='small'
              color={executionState === 'completed' ? 'success' : executionState === 'running' ? 'primary' : executionState === 'paused_approval' ? 'warning' : executionState === 'error' ? 'error' : 'default'}
              sx={{ fontWeight: 600, fontSize: '0.7rem' }}
            />
          </Typography>
          <Typography variant='body2' color='text.secondary'>
            Click a step to see what it is doing.
          </Typography>
        </Box>
        <Typography variant='subtitle2' sx={{ fontWeight: 700, color: 'primary.main', whiteSpace: 'nowrap' }}>
          {completedCount}/{dagNodes.length} ({progressPercent}%)
        </Typography>
      </Box>

      {activeInitiative && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5, p: 1, px: 1.5, borderRadius: '10px', backgroundColor: 'rgba(129,140,248,0.08)' }}>
          <Typography variant='caption' sx={{ flexGrow: 1, minWidth: 0 }} noWrap>
            Task: <b>{activeInitiative.title}</b>
          </Typography>
          {activeTask && (
            <Button size='small' onClick={() => openTask(activeTask.id)} sx={{ py: 0, flexShrink: 0 }}>
              Open task
            </Button>
          )}
        </Box>
      )}

      <LinearProgress
        variant='determinate'
        value={progressPercent}
        sx={{ height: 8, borderRadius: 4, mb: 2.5, backgroundColor: 'action.hover', '& .MuiLinearProgress-bar': { borderRadius: 4, transition: 'transform 0.4s ease' } }}
      />

      {dagNodes.length === 0 && (
        <Typography variant='body2' color={catalogStatus === 'error' ? 'error' : 'text.secondary'}>
          {catalogStatus === 'error'
            ? `The pipeline could not be loaded from the backend: ${catalogError ?? 'unknown error'}`
            : 'Loading the steps of the workflow...'}
        </Typography>
      )}

      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.25 }}>
        {dagNodes.map((node) => {
          const status: ActivityStatus = node.status === 'idle' && executionState === 'running' ? 'queued' : node.status;
          const meta = STATUS_META[status];
          const workers = Object.values(agentRuns).filter((r) => r.dagId === node.id && r.status === 'running');
          const elapsed = node.startedAt ? (node.finishedAt ?? now) - node.startedAt : undefined;
          const open = () => openInspector({ kind: 'step', id: node.id });
          return (
            <Box
              key={node.id}
              role='button'
              tabIndex={0}
              aria-label={`Step ${node.id}: ${node.name}, ${meta.label}. Open details`}
              onClick={open}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  open();
                }
              }}
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 1.25,
                p: 1.5,
                borderRadius: '12px',
                border: '1px solid',
                borderColor: node.status === 'running' ? 'primary.main' : node.status === 'paused' ? 'warning.main' : 'divider',
                backgroundColor: node.status === 'running' ? 'rgba(129,140,248,0.08)' : node.status === 'paused' ? 'rgba(245,158,11,0.08)' : 'transparent',
                cursor: 'pointer',
                transition: 'all 0.25s ease',
                '&:hover': { borderColor: 'primary.light', backgroundColor: 'rgba(255,255,255,0.04)' },
              }}
            >
              <StatusIcon status={status} size={22} />
              <Box sx={{ minWidth: 0, flexGrow: 1 }}>
                <Typography variant='subtitle2' sx={{ fontWeight: 600, lineHeight: 1.25 }}>
                  {node.id}. {node.name}
                </Typography>
                <Typography variant='caption' color='text.secondary' sx={{ display: 'block' }} noWrap>
                  {workers.length > 0 ? `${workers.map((w) => prettyName(w.name)).join(', ')} working` : node.outputSummary || meta.label}
                </Typography>
              </Box>
              <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 0.25, flexShrink: 0 }}>
                <Chip label={node.stage} size='small' variant='outlined' sx={{ fontSize: '0.68rem', height: 20 }} />
                {elapsed !== undefined && (
                  <Typography variant='caption' color='text.disabled'>
                    {fmtMs(elapsed)}
                  </Typography>
                )}
              </Box>
              <ChevronRightRoundedIcon sx={{ color: 'text.disabled', fontSize: 18 }} />
            </Box>
          );
        })}
      </Box>
    </Paper>
  );
};
