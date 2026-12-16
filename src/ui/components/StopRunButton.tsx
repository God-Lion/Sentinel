import React, { useState } from 'react';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Typography from '@mui/material/Typography';
import StopCircleRoundedIcon from '@mui/icons-material/StopCircleRounded';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';

/**
 * Stops a task that is running. Stopping throws away the run's work so far (its file changes are reverted), so it asks first.
 * The button stays disabled from the click until the card leaves "running", so a second click cannot stack a second stop.
 */
export const StopRunButton: React.FC<{ taskId: string; title: string }> = ({ taskId, title }) => {
  const cancelTask = useTaskBoardStore((s) => s.cancelTask);
  const running = useTaskBoardStore((s) => s.tasks.find((t) => t.id === taskId)?.status === 'running');
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);

  const stop = async () => {
    setAsking(false);
    setStopping(true);
    try {
      await cancelTask(taskId);
    } finally {
      setStopping(false);
    }
  };

  if (!running) return null;
  return (
    <>
      <Button size='small' color='error' startIcon={<StopCircleRoundedIcon />} disabled={stopping} onClick={() => setAsking(true)} sx={{ py: 0.25 }}>
        {stopping ? 'Stopping...' : 'Stop'}
      </Button>
      <Dialog open={asking} onClose={() => setAsking(false)} fullWidth maxWidth='xs' aria-labelledby={`stop-${taskId}`}>
        <DialogTitle id={`stop-${taskId}`}>Stop this task?</DialogTitle>
        <DialogContent>
          <Typography variant='body2' sx={{ mb: 1 }}>
            "{title}" stops where it is. Any files the team has changed so far are reverted, and the task goes back to the backlog so you can edit it or run it again.
          </Typography>
          <Typography variant='caption' color='text.secondary'>
            What the team already worked out (documents saved to the artifact store) is kept.
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setAsking(false)}>Keep running</Button>
          <Button color='error' variant='contained' onClick={() => void stop()} autoFocus>
            Stop task
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
};
