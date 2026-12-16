import React from 'react';
import Box from '@mui/material/Box';
import Tooltip from '@mui/material/Tooltip';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';

const COLOR = {
  idle: 'rgba(148,163,184,0.25)',
  running: '#818cf8',
  completed: '#10b981',
  failed: '#f43f5e',
  paused: '#f59e0b',
  skipped: 'rgba(148,163,184,0.5)',
} as const;

/**
 * One segment per pipeline step, coloured by status. Each segment opens the inspector for its
 * step, so it doubles as navigation into "what is happening".
 */
export const PipelineStepper: React.FC<{ height?: number }> = ({ height = 8 }) => {
  const dagNodes = useAgentPipelineStore((s) => s.dagNodes);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);

  return (
    <Box sx={{ display: 'flex', gap: 0.5, width: '100%' }} onClick={(e) => e.stopPropagation()}>
      {dagNodes.map((n) => (
        <Tooltip key={n.id} title={`${n.id}. ${n.name}: ${n.status}`} arrow>
          <Box
            component='button'
            type='button'
            aria-label={`Step ${n.id}: ${n.name}, ${n.status}. Open details`}
            onClick={() => openInspector({ kind: 'step', id: n.id })}
            sx={{
              flex: 1,
              height,
              p: 0,
              border: 0,
              borderRadius: 4,
              cursor: 'pointer',
              backgroundColor: COLOR[n.status],
              opacity: n.status === 'idle' ? 1 : 0.95,
              transition: 'transform 0.15s ease, background-color 0.3s ease',
              '&:hover': { transform: 'scaleY(1.6)' },
              ...(n.status === 'running' && {
                animation: 'stepPulse 1.4s ease-in-out infinite',
                '@keyframes stepPulse': { '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.45 } },
              }),
            }}
          />
        </Tooltip>
      ))}
    </Box>
  );
};
