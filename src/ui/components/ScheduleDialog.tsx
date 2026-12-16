import React, { useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import type { ScheduleView } from '../../core/scheduler/scheduler.js';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { defaultScheduleForm, formFromSpec, optionsFromForm, sameSpec, specFromForm, templateFromTask, type ScheduleForm } from '../data/schedules.js';
import { errorMessage } from '../services/apiClient.js';
import { ScheduleBridge } from '../services/scheduleApi.js';
import { ScheduleFields } from './ScheduleFields.js';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Edit this schedule instead of making a new one. */
  schedule?: ScheduleView | null;
  serverZone?: string;
}

/** Makes or edits a schedule: what to run, and when. */
export const ScheduleDialog: React.FC<Props> = ({ open, onClose, schedule, serverZone }) => {
  const editing = Boolean(schedule);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [title, setTitle] = useState('');
  const [targetDirectory, setTargetDirectory] = useState('src');
  const [highImpact, setHighImpact] = useState(false);
  const [form, setForm] = useState<ScheduleForm>(() => defaultScheduleForm());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset the form each time the dialog opens
  useEffect(() => {
    if (!open) return;
    const initiative = schedule?.initiative ?? {};
    setName(schedule?.name ?? '');
    setPrompt(String(initiative.description ?? ''));
    setTitle(String(initiative.title ?? ''));
    setTargetDirectory(String(initiative.targetDirectory ?? 'src'));
    setHighImpact(Boolean(initiative.isHighImpact));
    setForm(
      schedule
        ? { ...formFromSpec(schedule.schedule), overlap: schedule.overlap, catchUp: schedule.catchUp, maxRuns: schedule.maxRuns === null ? '' : String(schedule.maxRuns) }
        : defaultScheduleForm()
    );
    setError(null);
    setBusy(false);
  }, [open, schedule]);

  const canSave = name.trim().length > 0 && prompt.trim().length > 0 && !busy;

  const save = async () => {
    const spec = specFromForm(form);
    const options = optionsFromForm(form);
    if (!spec.ok) return setError(spec.error);
    if (!options.ok) return setError(options.error);
    setBusy(true);
    setError(null);
    try {
      if (schedule) {
        // Keep whatever else the template carries (budget, references...) and change what the form edits
        const initiative = { ...schedule.initiative, title: title.trim() || schedule.initiative.title, description: prompt.trim(), targetDirectory: targetDirectory.trim() || 'src', isHighImpact: highImpact };
        // Sending an unchanged schedule would restart its timetable from now
        await ScheduleBridge.update(schedule.id, {
          name: name.trim(),
          ...(!sameSpec(spec.value, schedule.schedule) && { schedule: spec.value }),
          initiative,
          ...options.value,
        });
      } else {
        const initiative = templateFromTask({
          prompt,
          title,
          targetDirectory,
          highImpact,
          workspaceRoot: useAgentPipelineStore.getState().connectedProjectFolder || undefined,
        });
        await ScheduleBridge.create({ name: name.trim(), schedule: spec.value, initiative, ...options.value });
      }
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth='sm'>
      <DialogTitle>{editing ? 'Edit schedule' : 'New schedule'}</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '8px !important' }}>
        <TextField fullWidth size='small' autoFocus required label='Name' placeholder='e.g. Nightly dependency check' value={name} onChange={(e) => setName(e.target.value)} />
        <TextField
          fullWidth
          multiline
          minRows={3}
          maxRows={8}
          required
          label='What should the AI team do each time?'
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <TextField fullWidth size='small' label='Task title' placeholder='Optional. Defaults to the first line of the description' value={title} onChange={(e) => setTitle(e.target.value)} />
        <TextField
          fullWidth
          size='small'
          label='Target directory'
          value={targetDirectory}
          onChange={(e) => setTargetDirectory(e.target.value)}
          sx={{ '& input': { fontFamily: 'monospace' } }}
        />
        <FormControlLabel
          control={<Switch checked={highImpact} onChange={(e) => setHighImpact(e.target.checked)} color='warning' />}
          label='Require human approval before changes are made (every run waits for you)'
        />
        <ScheduleFields value={form} onChange={(patch) => setForm((f) => ({ ...f, ...patch }))} serverZone={serverZone} />
        {error && <Alert severity='error'>{error}</Alert>}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} color='inherit' disabled={busy}>
          Cancel
        </Button>
        <Button variant='contained' disabled={!canSave} onClick={() => void save()}>
          {editing ? 'Save changes' : 'Create schedule'}
        </Button>
      </DialogActions>
    </Dialog>
  );
};
