import React, { useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Slider from '@mui/material/Slider';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import MenuItem from '@mui/material/MenuItem';
import { useTaskBoardStore, type Assignee, type BoardTask } from '../hooks/useTaskBoardStore.js';
import { prettyName } from '../data/pipelineMap.js';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { useScheduleStore } from '../hooks/useScheduleStore.js';
import { defaultScheduleForm, optionsFromForm, specFromForm, templateFromTask, type ScheduleForm } from '../data/schedules.js';
import { errorMessage } from '../services/apiClient.js';
import { ScheduleBridge } from '../services/scheduleApi.js';
import { ArtifactReferencePicker } from './ArtifactReferencePicker.js';
import { ScheduleFields } from './ScheduleFields.js';

const DIRECTORY_SUGGESTIONS = ['src', 'src/ui', 'test', 'app', '.'];

/** The picker's value for nobody, so an empty choice is a choice. */
const UNASSIGNED = '';
const TEAM = 'team';
const AGENT_PREFIX = 'agent:';

const PRIORITIES = [
  { value: 0, label: 'Low' },
  { value: 1, label: 'Normal' },
  { value: 2, label: 'High' },
];

const assigneeKey = (assignee: Assignee | null | undefined): string =>
  !assignee ? UNASSIGNED : assignee.kind === 'team' ? TEAM : `${AGENT_PREFIX}${assignee.agentId}`;

const assigneeFromKey = (key: string): Assignee | null =>
  key === UNASSIGNED ? null : key === TEAM ? { kind: 'team' } : { kind: 'agent', agentId: key.slice(AGENT_PREFIX.length) };

/** Starting values for a new task, e.g. when it is created from a particular column. */
export interface TaskDraft {
  title?: string;
  prompt?: string;
  highImpact?: boolean;
  targetDirectory?: string;
  runNow?: boolean;
  referenceArtifactIds?: string[];
  /** Where the new task is put. A task put in To Do goes to the studio team. */
  status?: 'backlog' | 'todo';
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Edit this task instead of creating a new one. */
  task?: BoardTask | null;
  draft?: TaskDraft;
  /** Another task is running: "run now" is unavailable and the task waits in the backlog. */
  busy: boolean;
}

export const TaskEditorDialog: React.FC<Props> = ({ open, onClose, task, draft, busy }) => {
  const addTask = useTaskBoardStore((s) => s.addTask);
  const updateTask = useTaskBoardStore((s) => s.updateTask);
  const runTask = useTaskBoardStore((s) => s.runTask);

  const editing = Boolean(task);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [targetDirectory, setTargetDirectory] = useState('src');
  const [budgetUsd, setBudgetUsd] = useState(25000);
  const [highImpact, setHighImpact] = useState(false);
  const [runNow, setRunNow] = useState(false);
  const [referenceIds, setReferenceIds] = useState<string[]>([]);
  const [assignee, setAssignee] = useState(UNASSIGNED);
  const [priority, setPriority] = useState(1);
  const agents = useAgentPipelineStore((s) => s.catalog?.agents);
  // Instead of a task for the board, make a schedule that creates the task on a timetable
  const [repeat, setRepeat] = useState(false);
  const [scheduleForm, setScheduleForm] = useState<ScheduleForm>(() => defaultScheduleForm());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const schedulingStatus = useScheduleStore((s) => s.status);
  const serverZone = useScheduleStore((s) => s.serverZone);

  // Reset the form each time the dialog opens
  useEffect(() => {
    if (!open) return;
    setTitle(task ? task.title : draft?.title ?? '');
    setPrompt(task ? task.description : draft?.prompt ?? '');
    setTargetDirectory(task?.targetDirectory ?? draft?.targetDirectory ?? 'src');
    setBudgetUsd(task?.budgetUsd ?? 25000);
    setHighImpact(task?.highImpact ?? draft?.highImpact ?? false);
    setRunNow(!task && Boolean(draft?.runNow));
    setReferenceIds(task?.referenceArtifactIds ?? draft?.referenceArtifactIds ?? []);
    // A task made in the To Do column starts with the team, since To Do means assigned
    setAssignee(assigneeKey(task ? task.assignee : draft?.status === 'todo' ? { kind: 'team' } : null));
    setPriority(task?.priority ?? 1);
    setRepeat(false);
    setScheduleForm(defaultScheduleForm());
    setSaving(false);
    setError(null);
  }, [open, task, draft]);

  // Whether the server schedules at all, and which time zone it is in, are learned when the option is first looked at
  useEffect(() => {
    if (open && repeat && useScheduleStore.getState().status === 'idle') void ScheduleBridge.load();
  }, [open, repeat]);

  const schedulingOff = repeat && schedulingStatus === 'off';
  const canSave = prompt.trim().length > 0 && !saving && !schedulingOff;
  const willRun = runNow && !busy && !editing && !repeat;

  const saveSchedule = async () => {
    const spec = specFromForm(scheduleForm);
    const options = optionsFromForm(scheduleForm);
    if (!spec.ok) return setError(spec.error);
    if (!options.ok) return setError(options.error);
    setSaving(true);
    setError(null);
    try {
      const initiative = templateFromTask({
        prompt,
        title,
        targetDirectory,
        budgetUsd,
        highImpact,
        referenceArtifactIds: referenceIds,
        workspaceRoot: useAgentPipelineStore.getState().connectedProjectFolder || undefined,
        assignee: assigneeFromKey(assignee),
      });
      await ScheduleBridge.create({ name: String(initiative.title), schedule: spec.value, initiative, ...options.value });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };

  const save = () => {
    if (!canSave) return;
    if (repeat && !editing) return void saveSchedule();
    const dir = targetDirectory.trim() || 'src';
    const who = assigneeFromKey(assignee);
    if (task) {
      void updateTask(task.id, { title, description: prompt, targetDirectory: dir, budgetUsd, highImpact, referenceArtifactIds: referenceIds, assignee: who, priority });
    } else {
      void (async () => {
        // Naming someone puts the task in To Do; a column the task was made in decides when nobody is named
        const id = await addTask({
          prompt,
          title,
          targetDirectory: dir,
          budgetUsd,
          highImpact,
          referenceArtifactIds: referenceIds,
          assignee: who,
          priority,
          status: who ? 'todo' : draft?.status === 'todo' ? 'backlog' : draft?.status,
        });
        if (id && willRun) await runTask(id);
      })();
    }
    onClose();
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth='sm'>
      <DialogTitle>{editing ? 'Edit task' : 'New task'}</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '8px !important' }}>
        <TextField
          fullWidth
          size='small'
          label='Title'
          placeholder='Optional. Defaults to the first line of the description'
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <TextField
          fullWidth
          multiline
          minRows={4}
          maxRows={10}
          autoFocus
          required
          label='What should the AI team do?'
          placeholder='e.g. Add rate limiting to the login endpoint and write tests for it'
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              save();
            }
          }}
        />
        <ArtifactReferencePicker value={referenceIds} onChange={setReferenceIds} />
        <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
          <TextField
            select
            size='small'
            label='Assigned to'
            value={assignee}
            onChange={(e) => setAssignee(e.target.value)}
            helperText={
              assignee === UNASSIGNED
                ? 'Nobody yet: it stays in the Backlog.'
                : assignee === TEAM
                  ? 'The whole studio team, step by step.'
                  : 'One agent works on it alone, with its own tools.'
            }
            sx={{ flex: '2 1 240px' }}
          >
            <MenuItem value={UNASSIGNED}>Nobody (Backlog)</MenuItem>
            <MenuItem value={TEAM}>Studio team (full pipeline)</MenuItem>
            {(agents ?? []).map((agent) => (
              <MenuItem key={agent.definition} value={`${AGENT_PREFIX}${agent.definition}`}>
                {prettyName(agent.id)} (one agent)
              </MenuItem>
            ))}
          </TextField>
          <TextField select size='small' label='Priority' value={priority} onChange={(e) => setPriority(Number(e.target.value))} sx={{ flex: '1 1 120px' }}>
            {PRIORITIES.map((p) => (
              <MenuItem key={p.value} value={p.value}>
                {p.label}
              </MenuItem>
            ))}
          </TextField>
        </Box>
        <Box>
          <TextField
            fullWidth
            size='small'
            label='Target directory'
            value={targetDirectory}
            onChange={(e) => setTargetDirectory(e.target.value)}
            sx={{ '& input': { fontFamily: 'monospace' } }}
          />
          <Box sx={{ display: 'flex', gap: 0.5, mt: 0.75, flexWrap: 'wrap' }}>
            {DIRECTORY_SUGGESTIONS.map((dir) => (
              <Chip
                key={dir}
                label={dir === '.' ? './ (root)' : dir}
                size='small'
                onClick={() => setTargetDirectory(dir)}
                color={targetDirectory === dir ? 'primary' : 'default'}
                sx={{ height: 22, fontSize: '0.7rem', fontFamily: 'monospace' }}
              />
            ))}
          </Box>
        </Box>
        <Box>
          <Box sx={{ display: 'flex', justifyContent: 'space-between' }}>
            <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 700 }}>
              Budget cap
            </Typography>
            <Typography variant='caption' sx={{ fontWeight: 800 }}>
              ${budgetUsd.toLocaleString()}
            </Typography>
          </Box>
          <Slider size='small' value={budgetUsd} min={1000} max={50000} step={1000} onChange={(_e, v) => setBudgetUsd(v as number)} />
        </Box>
        <FormControlLabel
          control={<Switch checked={highImpact} onChange={(e) => setHighImpact(e.target.checked)} color='warning' />}
          label='Require human approval before changes are made'
        />
        {!editing && !repeat && (
          <FormControlLabel
            control={<Switch checked={runNow} disabled={busy} onChange={(e) => setRunNow(e.target.checked)} />}
            label={busy ? 'Run immediately (another task is running: this goes to the backlog, press Run on it later)' : 'Run immediately'}
          />
        )}
        {!editing && (
          <FormControlLabel
            control={<Switch checked={repeat} onChange={(e) => setRepeat(e.target.checked)} />}
            label='Run on a schedule (once at a set time, or repeating)'
          />
        )}
        {repeat && !editing && (
          <Box sx={{ pl: { xs: 0, sm: 4 }, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            {schedulingOff ? (
              <Alert severity='info'>Scheduling is turned off on this server, so this task cannot be scheduled.</Alert>
            ) : (
              <>
                <ScheduleFields value={scheduleForm} onChange={(patch) => setScheduleForm((f) => ({ ...f, ...patch }))} serverZone={serverZone} />
                <Typography variant='caption' color='text.secondary'>
                  The runs happen on the server and are followed on the Schedules page; they do not appear on this board.
                </Typography>
              </>
            )}
          </Box>
        )}
        {error && <Alert severity='error'>{error}</Alert>}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} color='inherit'>
          Cancel
        </Button>
        <Button variant='contained' disabled={!canSave} onClick={save}>
          {editing ? 'Save changes' : repeat ? 'Create schedule' : willRun ? 'Add and run' : assignee !== UNASSIGNED ? 'Add to To Do' : 'Add to backlog'}
        </Button>
      </DialogActions>
    </Dialog>
  );
};
