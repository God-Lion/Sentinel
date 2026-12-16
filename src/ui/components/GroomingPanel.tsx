import React, { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import CleaningServicesRoundedIcon from '@mui/icons-material/CleaningServicesRounded';
import type { TriageFlag } from '../../core/board/types.js';
import { BoardApi } from '../services/boardApi.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';

/**
 * Backlog ideas the board suggests putting away (untouched for a month and serving no goal, or a repeat of an older idea), and the
 * ones already put away. Nothing is archived without a click here, and an archived idea is kept and can be restored.
 */
export const GroomingPanel: React.FC = () => {
  const revision = useTaskBoardStore((s) => s.revision);
  const tasks = useTaskBoardStore((s) => s.tasks);
  const refresh = useTaskBoardStore((s) => s.refresh);
  const [flags, setFlags] = useState<TriageFlag[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const archived = tasks.filter((t) => t.status === 'archived');

  // The board's revision changes whenever a task does, which is when the suggestions may change
  useEffect(() => {
    let live = true;
    BoardApi.triage().then(
      (next) => live && setFlags(next),
      () => live && setFlags([])
    );
    return () => {
      live = false;
    };
  }, [revision]);

  const act = useCallback(
    async (work: () => Promise<unknown>) => {
      setError(null);
      try {
        await work();
        await refresh(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [refresh]
  );

  if (flags.length === 0 && archived.length === 0) return null;

  return (
    <Paper elevation={0} sx={{ p: 1.5, px: 2.5, borderRadius: '16px' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <CleaningServicesRoundedIcon color={flags.length > 0 ? 'primary' : 'disabled'} />
        <Typography sx={{ fontWeight: 700, flexGrow: 1 }}>Backlog grooming</Typography>
        {archived.length > 0 && (
          <Button size='small' onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? 'Hide' : 'Show'} archived ({archived.length})
          </Button>
        )}
      </Box>
      {error && (
        <Alert severity='error' sx={{ mt: 1 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      {flags.length > 0 && (
        <Typography variant='caption' color='text.secondary'>
          Suggestions only: nothing is archived until you press Archive, and an archived idea can be restored.
        </Typography>
      )}
      {flags.map((flag) => (
        <Box key={flag.taskId} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', py: 1, borderTop: 1, borderColor: 'divider' }}>
          <Box sx={{ flexGrow: 1, minWidth: 220 }}>
            <Typography sx={{ fontWeight: 600 }}>{flag.title}</Typography>
            <Typography variant='body2' color='text.secondary'>
              {flag.reason}
            </Typography>
          </Box>
          <Chip size='small' variant='outlined' label={flag.kind === 'stale' ? 'Stale' : 'Repeat'} />
          <Button size='small' variant='outlined' onClick={() => void act(() => BoardApi.archive(flag.taskId, flag.reason))}>
            Archive
          </Button>
          <Button size='small' color='inherit' onClick={() => void act(() => BoardApi.dismissTriage(flag.taskId))}>
            Keep
          </Button>
        </Box>
      ))}
      <Collapse in={showArchived} unmountOnExit>
        {archived.map((task) => (
          <Box key={task.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', py: 1, borderTop: 1, borderColor: 'divider' }}>
            <Box sx={{ flexGrow: 1, minWidth: 220 }}>
              <Typography sx={{ fontWeight: 600 }}>{task.title}</Typography>
              {task.note && (
                <Typography variant='caption' color='text.secondary'>
                  {task.note}
                </Typography>
              )}
            </Box>
            <Button size='small' variant='outlined' onClick={() => void act(() => BoardApi.restore(task.id))}>
              Restore
            </Button>
          </Box>
        ))}
      </Collapse>
    </Paper>
  );
};
