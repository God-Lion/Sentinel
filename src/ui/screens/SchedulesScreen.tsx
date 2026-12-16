import React, { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Collapse from '@mui/material/Collapse';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import EditRoundedIcon from '@mui/icons-material/EditRounded';
import EventRepeatRoundedIcon from '@mui/icons-material/EventRepeatRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import HistoryRoundedIcon from '@mui/icons-material/HistoryRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import type { ScheduleView } from '../../core/scheduler/scheduler.js';
import { hasLiveFiring, useScheduleStore } from '../hooks/useScheduleStore.js';
import { useNow } from '../hooks/useNow.js';
import { outcomeLabel, relativeTime } from '../data/schedules.js';
import { errorMessage } from '../services/apiClient.js';
import { ScheduleBridge } from '../services/scheduleApi.js';
import { ScheduleDialog } from '../components/ScheduleDialog.js';

/** How often the list is refreshed: faster while a firing is running or waiting, since its outcome arrives on its own. */
const REFRESH_LIVE_MS = 4000;
const REFRESH_IDLE_MS = 20000;

const StatusChip: React.FC<{ status: ScheduleView['lastStatus'] }> = ({ status }) => {
  const { label, color } = outcomeLabel(status);
  return <Chip size='small' label={label} color={color} variant={color === 'default' ? 'outlined' : 'filled'} sx={{ fontWeight: 700, borderRadius: '6px' }} />;
};

/** The approval decision on a firing that stopped at the gate. */
const DecisionDialog: React.FC<{ target: { schedule: ScheduleView; initiativeId: string } | null; onClose: () => void }> = ({ target, onClose }) => {
  const [justification, setJustification] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setJustification('');
    setError(null);
    setBusy(false);
  }, [target]);

  const decide = async (decision: 'APPROVED' | 'REJECTED') => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await ScheduleBridge.decide(target.initiativeId, decision, justification);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open={Boolean(target)} onClose={busy ? undefined : onClose} fullWidth maxWidth='sm'>
      <DialogTitle>Approval decision</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <DialogContentText>
          <b>{String(target?.schedule.initiative.title ?? target?.schedule.name ?? '')}</b> is waiting for sign-off before the team changes anything. Approving lets this run
          do the work the schedule describes.
        </DialogContentText>
        <Typography variant='body2' color='text.secondary' sx={{ whiteSpace: 'pre-wrap' }}>
          {String(target?.schedule.initiative.description ?? '')}
        </Typography>
        <TextField size='small' label='Reason (optional)' value={justification} onChange={(e) => setJustification(e.target.value)} />
        {error && <Alert severity='error'>{error}</Alert>}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} color='inherit' disabled={busy}>
          Later
        </Button>
        <Button color='error' disabled={busy} onClick={() => void decide('REJECTED')}>
          Reject
        </Button>
        <Button variant='contained' disabled={busy} onClick={() => void decide('APPROVED')}>
          Approve
        </Button>
      </DialogActions>
    </Dialog>
  );
};

const History: React.FC<{ schedule: ScheduleView; onDecide: (initiativeId: string) => void }> = ({ schedule, onDecide }) => {
  const history = schedule.history;
  if (!history) return <CircularProgress size={18} aria-label='Loading history' />;
  if (history.length === 0) return <Typography variant='caption' color='text.secondary'>Nothing has fired yet.</Typography>;
  return (
    <Box component='ul' sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      {history.map((run) => (
        <Box component='li' key={`${run.startedAt}-${run.initiativeId}`} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Typography variant='caption' color='text.secondary' sx={{ minWidth: 150 }}>
            {new Date(run.startedAt).toLocaleString()}
          </Typography>
          <StatusChip status={run.status} />
          {run.status === 'suspended' && run.initiativeId && (
            <Button size='small' color='warning' onClick={() => onDecide(run.initiativeId!)}>
              Decide
            </Button>
          )}
          {run.detail && (
            <Typography variant='caption' color='text.secondary' sx={{ flex: 1, minWidth: 180 }}>
              {run.detail}
            </Typography>
          )}
        </Box>
      ))}
    </Box>
  );
};

const ScheduleCard: React.FC<{
  schedule: ScheduleView;
  now: number;
  onEdit: () => void;
  onDelete: () => void;
  onDecide: (initiativeId: string) => void;
}> = ({ schedule, now, onEdit, onDelete, onDecide }) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // Open history stays current as firings end
  useEffect(() => {
    if (open) void ScheduleBridge.get(schedule.id).catch(() => {});
  }, [open, schedule.id, schedule.lastStatus, schedule.runCount]);

  const waiting = schedule.lastStatus === 'suspended' && schedule.lastInitiativeId;

  return (
    <Paper elevation={0} sx={{ p: 2.5, borderRadius: '16px', display: 'flex', flexDirection: 'column', gap: 1.5, opacity: schedule.enabled ? 1 : 0.75 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, flexWrap: 'wrap' }}>
        <Box sx={{ flex: 1, minWidth: 240 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Typography variant='h6' component='h2'>
              {schedule.name}
            </Typography>
            <Chip size='small' label={schedule.app} variant='outlined' sx={{ borderRadius: '6px' }} />
            {!schedule.enabled && <Chip size='small' label={schedule.nextRunAt === null && schedule.runCount > 0 ? 'Finished' : 'Paused'} sx={{ borderRadius: '6px' }} />}
          </Box>
          <Typography variant='body2' color='text.secondary'>
            {schedule.when}
            {schedule.maxRuns !== null && ` · stops after ${schedule.maxRuns} run${schedule.maxRuns === 1 ? '' : 's'} (${schedule.runCount} so far)`}
          </Typography>
          <Typography variant='body2' sx={{ mt: 0.5 }}>
            {String(schedule.initiative.title ?? '')}
          </Typography>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Tooltip title={schedule.enabled ? 'Pause this schedule' : 'Resume this schedule'}>
            <Switch
              checked={schedule.enabled}
              disabled={busy}
              onChange={(e) => void act(() => ScheduleBridge.update(schedule.id, { enabled: e.target.checked }))}
              slotProps={{ input: { 'aria-label': `${schedule.enabled ? 'Pause' : 'Resume'} ${schedule.name}` } }}
            />
          </Tooltip>
          <Tooltip title='Run it now, without changing its timetable'>
            <span>
              <IconButton aria-label={`Run ${schedule.name} now`} disabled={busy} onClick={() => void act(() => ScheduleBridge.runNow(schedule.id))}>
                <PlayArrowRoundedIcon />
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title='Edit'>
            <IconButton aria-label={`Edit ${schedule.name}`} onClick={onEdit}>
              <EditRoundedIcon />
            </IconButton>
          </Tooltip>
          <Tooltip title='Delete'>
            <IconButton aria-label={`Delete ${schedule.name}`} onClick={onDelete}>
              <DeleteOutlineRoundedIcon />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      <Box sx={{ display: 'flex', gap: 3, flexWrap: 'wrap', alignItems: 'center' }}>
        <Box>
          <Typography variant='caption' color='text.secondary' sx={{ display: 'block' }}>
            Next run
          </Typography>
          {schedule.nextRunAt ? (
            <Tooltip title={[schedule.nextRunAt, ...schedule.upcoming].map((t) => new Date(t).toLocaleString()).join('\n')} slotProps={{ tooltip: { sx: { whiteSpace: 'pre-line' } } }}>
              <Typography variant='body2' sx={{ fontWeight: 700 }}>
                {relativeTime(schedule.nextRunAt, now)} · {new Date(schedule.nextRunAt).toLocaleString()}
              </Typography>
            </Tooltip>
          ) : (
            <Typography variant='body2' color='text.secondary'>
              none
            </Typography>
          )}
        </Box>
        <Box>
          <Typography variant='caption' color='text.secondary' sx={{ display: 'block' }}>
            Last run
          </Typography>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <StatusChip status={schedule.lastStatus} />
            {schedule.lastRunAt && (
              <Typography variant='caption' color='text.secondary'>
                {relativeTime(schedule.lastRunAt, now)}
              </Typography>
            )}
            {waiting && (
              <Button size='small' color='warning' variant='outlined' onClick={() => onDecide(schedule.lastInitiativeId!)}>
                Decide
              </Button>
            )}
          </Box>
        </Box>
        <Button size='small' color='inherit' startIcon={<HistoryRoundedIcon />} endIcon={<ExpandMoreRoundedIcon sx={{ transform: open ? 'rotate(180deg)' : 'none' }} />} onClick={() => setOpen((v) => !v)} sx={{ ml: 'auto' }}>
          History
        </Button>
      </Box>

      {schedule.lastError && schedule.lastStatus !== 'completed' && (
        <Alert severity={schedule.enabled ? 'warning' : 'error'} sx={{ py: 0 }}>
          {schedule.lastError}
        </Alert>
      )}
      {!schedule.enabled && schedule.failures > 0 && (
        <Typography variant='caption' color='error.main'>
          Switched off after {schedule.failures} failed runs in a row. Resume it once the cause is fixed.
        </Typography>
      )}
      {error && <Alert severity='error'>{error}</Alert>}

      <Collapse in={open} unmountOnExit>
        <History schedule={schedule} onDecide={onDecide} />
      </Collapse>
    </Paper>
  );
};

export const SchedulesScreen: React.FC = () => {
  const schedules = useScheduleStore((s) => s.schedules);
  const status = useScheduleStore((s) => s.status);
  const error = useScheduleStore((s) => s.error);
  const active = useScheduleStore((s) => s.active);
  const serverZone = useScheduleStore((s) => s.serverZone);
  const live = hasLiveFiring(schedules);
  const now = useNow(true, 30_000);

  const [editing, setEditing] = useState<ScheduleView | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ScheduleView | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<{ schedule: ScheduleView; initiativeId: string } | null>(null);

  const refresh = useCallback(() => void ScheduleBridge.load(), []);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, live ? REFRESH_LIVE_MS : REFRESH_IDLE_MS);
    return () => clearInterval(timer);
  }, [refresh, live]);

  const confirmDelete = async () => {
    if (!deleting) return;
    try {
      await ScheduleBridge.remove(deleting.id);
      setDeleting(null);
      setDeleteError(null);
    } catch (err) {
      setDeleteError(errorMessage(err));
    }
  };

  return (
    <Box sx={{ py: { xs: 1, md: 2 }, display: 'flex', flexDirection: 'column', gap: 3 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
            <EventRepeatRoundedIcon sx={{ fontSize: 34, color: 'primary.main' }} />
            <Typography variant='h4' component='h1' sx={{ fontSize: { xs: '1.6rem', md: '2.1rem' } }}>
              Schedules
            </Typography>
            <Chip label={`${schedules.length} schedule${schedules.length === 1 ? '' : 's'}`} color='primary' size='small' sx={{ fontWeight: 700, borderRadius: '6px' }} />
          </Box>
          <Typography color='text.secondary' sx={{ mt: 0.5 }}>
            Tasks that run once at a set time, or again and again. Each run goes through the same pipeline as a task you add by hand: the approval checkpoint, the change policy and the quality gate all still apply.
          </Typography>
        </Box>
        <Button variant='contained' startIcon={<AddRoundedIcon />} disabled={status === 'off'} onClick={() => setCreating(true)}>
          New schedule
        </Button>
      </Box>

      {status === 'off' && <Alert severity='info'>Scheduling is turned off on this server. Remove PIPELINE_SCHEDULE_DB=off from its settings to use it.</Alert>}
      {status === 'error' && <Alert severity='error'>{error}</Alert>}
      {status === 'ready' && error && <Alert severity='warning'>The list could not be refreshed: {error}</Alert>}
      {status === 'ready' && !active && (
        <Alert severity='warning'>Another server using the same schedule file is the one firing schedules. This one stands by and takes over if that server stops.</Alert>
      )}

      {(status === 'idle' || status === 'loading') && (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
          <CircularProgress size={28} aria-label='Loading schedules' />
        </Box>
      )}

      {status === 'ready' && schedules.length === 0 && (
        <Paper elevation={0} sx={{ p: 4, borderRadius: '16px', textAlign: 'center' }}>
          <Typography variant='h6'>Nothing is scheduled yet</Typography>
          <Typography color='text.secondary' sx={{ mt: 0.5, mb: 2 }}>
            Create a schedule here, or turn on "Run on a schedule" when you add a task to the board.
          </Typography>
          <Button variant='contained' startIcon={<AddRoundedIcon />} onClick={() => setCreating(true)}>
            New schedule
          </Button>
        </Paper>
      )}

      {schedules.map((schedule) => (
        <ScheduleCard
          key={schedule.id}
          schedule={schedule}
          now={now}
          onEdit={() => setEditing(schedule)}
          onDelete={() => setDeleting(schedule)}
          onDecide={(initiativeId) => setDeciding({ schedule, initiativeId })}
        />
      ))}

      <ScheduleDialog open={creating || editing !== null} schedule={editing} serverZone={serverZone} onClose={() => (setCreating(false), setEditing(null))} />
      <DecisionDialog target={deciding} onClose={() => setDeciding(null)} />

      <Dialog open={deleting !== null} onClose={() => (setDeleting(null), setDeleteError(null))}>
        <DialogTitle>Delete this schedule?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            <b>{deleting?.name}</b> and its history will be removed. A run that is already going is not stopped.
          </DialogContentText>
          {deleteError && <Alert severity='error' sx={{ mt: 2 }}>{deleteError}</Alert>}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button color='inherit' onClick={() => (setDeleting(null), setDeleteError(null))}>
            Keep it
          </Button>
          <Button color='error' variant='contained' onClick={() => void confirmDelete()}>
            Delete
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};

export default SchedulesScreen;
