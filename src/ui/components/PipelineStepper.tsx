import React from 'react';
import Box from '@mui/material/Box';
import Tooltip from '@mui/material/Tooltip';
import { useAgentPipelineStore, type DagNodeState } from '../hooks/useAgentPipelineStore.js';

export type StepVisualStatus = 'idle' | 'running' | 'completed' | 'failed' | 'paused' | 'skipped';

const COLOR: Record<StepVisualStatus, string> = {
  idle: 'rgba(148,163,184,0.18)',
  running: '#8b5cf6',
  completed: '#10b981',
  failed: '#ef4444',
  paused: '#f59e0b',
  skipped: 'rgba(148,163,184,0.45)',
};

const STATE_LABEL: Record<StepVisualStatus, string> = {
  idle: 'pending',
  running: 'running',
  completed: 'done',
  failed: 'failed',
  paused: 'awaiting approval',
  skipped: 'skipped',
};

/**
 * Resolves the visual state of each step segment.
 * When a run is active (`isRunning`) but no DAG node has received a live `started` event yet
 * (e.g. after reload or during a slow initial local-SLM turn), `activeStep` (1-based) ensures
 * the current segment still blinks as active and earlier segments show as done.
 */
export function resolveStepVisualStatus(
  node: Pick<DagNodeState, 'status'>,
  stepNum: number,
  opts: { isRunning?: boolean; activeStep?: number; hasExplicitRunning?: boolean }
): StepVisualStatus {
  if (node.status === 'failed') return 'failed';
  if (node.status === 'paused') return 'paused';
  if (node.status === 'completed') return 'completed';
  if (node.status === 'skipped') return 'skipped';
  if (node.status === 'running') return 'running';

  if (opts.isRunning && !opts.hasExplicitRunning && opts.activeStep !== undefined) {
    const normalizedStep = Math.max(1, opts.activeStep);
    if (stepNum < normalizedStep) return 'completed';
    if (stepNum === normalizedStep) return 'running';
  }
  return 'idle';
}

export interface PipelineStepperProps {
  height?: number;
  /** Whether the parent task/pipeline is currently running. */
  isRunning?: boolean;
  /** 1-based current step fallback when `dagNodes` have not yet received a live `running` status. */
  activeStep?: number;
}

/**
 * One segment per pipeline step, coloured and animated by status.
 * - Done: solid emerald (`#10b981`)
 * - Active/Running: bright violet (`#8b5cf6`) with blinking/pulsing glow and `aria-current="step"`
 * - Failed: solid rose/red (`#ef4444`)
 * - Pending: muted slate (`rgba(148,163,184,0.18)`)
 * Each segment has a descriptive tooltip and opens the inspector for its step on click.
 */
export const PipelineStepper: React.FC<PipelineStepperProps> = ({ height = 8, isRunning, activeStep }) => {
  const dagNodes = useAgentPipelineStore((s) => s.dagNodes);
  const executionState = useAgentPipelineStore((s) => s.executionState);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);

  const running = isRunning ?? executionState === 'running';
  const hasExplicitRunning = dagNodes.some((n) => n.status === 'running');
  const total = dagNodes.length;

  return (
    <Box
      role='list'
      aria-label='Pipeline steps'
      sx={{ display: 'flex', alignItems: 'center', gap: 0.75, width: '100%' }}
      onClick={(e) => e.stopPropagation()}
    >
      {dagNodes.map((n, idx) => {
        const stepNum = idx + 1;
        const visualStatus = resolveStepVisualStatus(n, stepNum, {
          isRunning: running,
          activeStep: activeStep ?? 1,
          hasExplicitRunning,
        });
        const isActive = visualStatus === 'running';
        const stateText = STATE_LABEL[visualStatus];
        const tipText = `Step ${stepNum}/${total}: ${n.name} (${stateText})${n.outputSummary ? ` — ${n.outputSummary}` : ''}`;

        return (
          <Tooltip key={n.id} title={tipText} arrow>
            <Box
              component='button'
              type='button'
              role='listitem'
              data-testid={`pipeline-step-${stepNum}`}
              data-step-status={visualStatus}
              aria-current={isActive ? 'step' : undefined}
              aria-label={`${tipText}. Open details`}
              title={tipText}
              onClick={() => openInspector({ kind: 'step', id: n.id })}
              sx={{
                flex: 1,
                minWidth: 8,
                height,
                p: 0,
                border: isActive ? '1px solid rgba(196, 181, 253, 0.75)' : 0,
                borderRadius: '999px',
                cursor: 'pointer',
                backgroundColor: COLOR[visualStatus],
                transition: 'transform 0.15s ease, background-color 0.2s ease, box-shadow 0.2s ease',
                '&:hover': { transform: 'scaleY(1.6)' },
                ...(isActive && {
                  animation: 'stepBlink 1.1s ease-in-out infinite',
                  '@keyframes stepBlink': {
                    '0%, 100%': {
                      opacity: 1,
                      boxShadow: '0 0 0 0 rgba(139, 92, 246, 0.75)',
                    },
                    '50%': {
                      opacity: 0.35,
                      boxShadow: '0 0 10px 2px rgba(139, 92, 246, 0.45)',
                    },
                  },
                  '@media (prefers-reduced-motion: reduce)': {
                    animation: 'none',
                    opacity: 1,
                    outline: '2px solid #c4b5fd',
                    outlineOffset: '1px',
                  },
                }),
              }}
            />
          </Tooltip>
        );
      })}
    </Box>
  );
};
