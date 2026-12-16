import React, { useEffect, useState } from 'react';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import GavelRoundedIcon from '@mui/icons-material/GavelRounded';
import type { BoardTask } from '../../core/board/types.js';
import type { ApprovalDiffFile, ApprovalDiffSnapshot } from '../../core/execution/approval_diff.js';
import { BoardApi } from '../services/boardApi.js';
import { Markdown } from './Markdown.js';

const DEFAULT_JUSTIFICATION = 'Approved following executive risk review.';

interface Props {
  task: BoardTask | null;
  onClose: () => void;
  onDecide: (decision: 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED', justification: string, guidance?: string) => void;
}

const statusColor = (status: ApprovalDiffFile['status']): 'success' | 'error' | 'info' =>
  status === 'added' ? 'success' : status === 'deleted' ? 'error' : 'info';

const DiffLines: React.FC<{ diff: string }> = ({ diff }) => {
  if (!diff) return null;
  return (
    <Box
      component='pre'
      sx={{
        m: 0,
        p: 1.5,
        borderRadius: 1,
        bgcolor: 'rgba(2, 6, 23, 0.85)',
        overflowX: 'auto',
        maxHeight: 320,
        fontFamily: 'monospace',
        fontSize: '0.75rem',
        lineHeight: 1.5,
      }}
    >
      {diff.split('\n').map((line, i) => {
        const isAdd = line.startsWith('+') && !line.startsWith('+++');
        const isDel = line.startsWith('-') && !line.startsWith('---');
        const isHunk = line.startsWith('@@');
        return (
          <Box
            key={i}
            sx={{
              px: 0.75,
              color: isAdd ? 'success.light' : isDel ? 'error.light' : isHunk ? 'info.light' : 'text.secondary',
              bgcolor: isAdd ? 'rgba(16,185,129,0.12)' : isDel ? 'rgba(244,63,94,0.12)' : 'transparent',
            }}
          >
            {line || ' '}
          </Box>
        );
      })}
    </Box>
  );
};

/** Diff-aware approval drawer showing staged file changes alongside Approve, Request Revision, and Reject controls. */
export const ApprovalDiffDrawer: React.FC<Props> = ({ task, onClose, onDecide }) => {
  const [justification, setJustification] = useState(DEFAULT_JUSTIFICATION);
  const [diff, setDiff] = useState<ApprovalDiffSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  useEffect(() => {
    if (!task) return;
    setJustification(DEFAULT_JUSTIFICATION);
    setDiff(null);
    setDiffError(null);
    let active = true;
    setLoading(true);
    void BoardApi.getTaskDiff(task.id)
      .then((snap) => {
        if (active) setDiff(snap);
      })
      .catch((err) => {
        if (active) setDiffError(err instanceof Error ? err.message : 'Could not load staged changes');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [task?.id]);

  const trimmed = justification.trim();
  const canRevise = trimmed.length > 0 && trimmed !== DEFAULT_JUSTIFICATION;

  return (
    <Drawer
      anchor='right'
      open={Boolean(task)}
      onClose={onClose}
      slotProps={{ paper: { sx: { width: { xs: '100%', md: 680 }, p: 3, backgroundColor: '#0b1220', backgroundImage: 'none' } } }}
    >
      {task && (
        <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 2 }}>
          <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
            <GavelRoundedIcon color='warning' sx={{ mt: 0.5 }} />
            <Box sx={{ flexGrow: 1, minWidth: 0 }}>
              <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mb: 0.5 }}>
                <Chip size='small' color='warning' label={task.approverRole ? `${task.approverRole} sign-off` : 'Human approval gate'} />
                {task.highImpact && <Chip size='small' variant='outlined' color='error' label='High impact' />}
                {task.costUsd > 0 && <Chip size='small' variant='outlined' label={`$${task.costUsd.toFixed(2)} spent`} />}
              </Box>
              <Typography variant='h6' sx={{ fontWeight: 700, lineHeight: 1.3 }}>
                {task.title}
              </Typography>
              <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
                {task.id}
              </Typography>
            </Box>
            <IconButton aria-label='Close review drawer' onClick={onClose}>
              <CloseRoundedIcon />
            </IconButton>
          </Box>

          <Divider />

          <Box sx={{ flexGrow: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2, pr: 0.5 }}>
            {task.note && (
              <Box sx={{ p: 1.5, borderRadius: 2, border: '1px solid rgba(255,255,255,0.08)', bgcolor: 'rgba(255,255,255,0.02)' }}>
                <Markdown color='text.secondary'>{task.note}</Markdown>
              </Box>
            )}

            <Box>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1, flexWrap: 'wrap' }}>
                <Typography variant='overline' sx={{ fontWeight: 800, letterSpacing: '0.08em', color: 'primary.light' }}>
                  Staged workspace changes
                </Typography>
                {diff && (
                  <>
                    <Chip size='small' variant='outlined' label={`${diff.files.length} file(s)`} />
                    {diff.totalAdded > 0 && <Chip size='small' color='success' variant='outlined' label={`+${diff.totalAdded}`} />}
                    {diff.totalRemoved > 0 && <Chip size='small' color='error' variant='outlined' label={`-${diff.totalRemoved}`} />}
                    {diff.truncated && <Chip size='small' color='warning' variant='outlined' label='Truncated' />}
                  </>
                )}
              </Box>

              {loading && (
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 2 }}>
                  <CircularProgress size={18} />
                  <Typography variant='body2' color='text.secondary'>
                    Loading staged workspace diff...
                  </Typography>
                </Box>
              )}

              {diffError && <Alert severity='warning'>{diffError}</Alert>}

              {!loading && !diffError && (!diff || diff.files.length === 0) && (
                <Alert severity='info'>
                  {diff?.summary || 'No workspace files have been modified at this checkpoint yet.'}
                </Alert>
              )}

              {diff?.files.map((file, idx) => (
                <Accordion key={file.path} defaultExpanded={idx < 3} disableGutters sx={{ mb: 1, bgcolor: 'rgba(255,255,255,0.02)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px !important', '&:before': { display: 'none' } }}>
                  <AccordionSummary expandIcon={<ExpandMoreRoundedIcon />}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%', pr: 1, minWidth: 0 }}>
                      <Chip size='small' label={file.status} color={statusColor(file.status)} variant='outlined' sx={{ height: 20, fontSize: '0.68rem' }} />
                      <Typography variant='body2' sx={{ fontFamily: 'monospace', flexGrow: 1, minWidth: 0 }} noWrap>
                        {file.path}
                      </Typography>
                      {!file.binary && (
                        <Typography variant='caption' sx={{ fontFamily: 'monospace', flexShrink: 0 }}>
                          <Box component='span' sx={{ color: 'success.light', mr: 0.75 }}>+{file.added}</Box>
                          <Box component='span' sx={{ color: 'error.light' }}>-{file.removed}</Box>
                        </Typography>
                      )}
                    </Box>
                  </AccordionSummary>
                  <AccordionDetails sx={{ pt: 0 }}>
                    <DiffLines diff={file.diff} />
                  </AccordionDetails>
                </Accordion>
              ))}
            </Box>
          </Box>

          <Divider />

          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            <TextField
              fullWidth
              multiline
              minRows={2}
              maxRows={5}
              label='Decision justification or revision guidance'
              helperText='To steer the agents without rejecting, replace the default text with specific revision instructions and click Request Revision.'
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
            />
            <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, flexWrap: 'wrap' }}>
              <Button onClick={onClose} color='inherit' sx={{ mr: 'auto' }}>
                Cancel
              </Button>
              <Button onClick={() => onDecide('REJECTED', justification)} color='error'>
                Reject
              </Button>
              <Button
                variant='outlined'
                color='warning'
                disabled={!canRevise}
                onClick={() => onDecide('REVISION_REQUESTED', trimmed, trimmed)}
              >
                Request revision
              </Button>
              <Button onClick={() => onDecide('APPROVED', justification)} variant='contained' color='success'>
                Approve &amp; run
              </Button>
            </Box>
          </Box>
        </Box>
      )}
    </Drawer>
  );
};
