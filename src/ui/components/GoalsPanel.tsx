import React, { useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import FlagRoundedIcon from '@mui/icons-material/FlagRounded';
import PauseRoundedIcon from '@mui/icons-material/PauseRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import type { BoardGoal, GoalStatus } from '../../core/board/types.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';

const money = (usd: number): string => `$${usd.toFixed(2)}`;

const STATUS: Record<GoalStatus, { label: string; color: 'success' | 'default' | 'warning' | 'info' }> = {
  active: { label: 'Working', color: 'success' },
  paused: { label: 'Paused', color: 'default' },
  blocked: { label: 'Needs you', color: 'warning' },
  complete: { label: 'Complete', color: 'info' },
};

const NewGoalDialog: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const addGoal = useTaskBoardStore((s) => s.addGoal);
  const [objective, setObjective] = useState('');
  const [criteria, setCriteria] = useState('');
  const [budget, setBudget] = useState('5');
  const [rounds, setRounds] = useState('10');
  const [autoQueue, setAutoQueue] = useState(false);
  const [highImpact, setHighImpact] = useState(false);
  const [saving, setSaving] = useState(false);

  const budgetValue = Number(budget);
  const roundsValue = Number(rounds);
  const valid = objective.trim().length > 0 && Number.isFinite(budgetValue) && budgetValue > 0 && Number.isInteger(roundsValue) && roundsValue >= 1 && roundsValue <= 100;

  const save = async () => {
    setSaving(true);
    const id = await addGoal({ objective: objective.trim(), successCriteria: criteria.trim(), budgetUsd: budgetValue, maxRounds: roundsValue, autoQueue, highImpact });
    setSaving(false);
    if (!id) return;
    setObjective('');
    setCriteria('');
    onClose();
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>New goal</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '8px !important' }}>
        <Typography variant='body2' color='text.secondary'>
          A goal is something you want achieved, not a single task. When nothing else is ready to run and Autopilot is on, a planner reads where the goal stands and adds the next tasks toward it, until the
          success criteria are met, the budget is spent, or it needs you.
        </Typography>
        <TextField label='What should be achieved?' value={objective} onChange={(e) => setObjective(e.target.value)} multiline minRows={2} autoFocus required />
        <TextField
          label='How will we know it is done?'
          helperText='What the planner measures progress against. The clearer it is, the better it stops.'
          value={criteria}
          onChange={(e) => setCriteria(e.target.value)}
          multiline
          minRows={2}
        />
        <Box sx={{ display: 'flex', gap: 2 }}>
          <TextField label='Budget ($)' helperText='Planner and tasks together' type='number' value={budget} onChange={(e) => setBudget(e.target.value)} slotProps={{ htmlInput: { min: 0.1, step: 0.5 } }} fullWidth />
          <TextField label='Planning rounds' helperText='At most this many' type='number' value={rounds} onChange={(e) => setRounds(e.target.value)} slotProps={{ htmlInput: { min: 1, max: 100 } }} fullWidth />
        </Box>
        <FormControlLabel
          control={<Switch checked={autoQueue} onChange={(e) => setAutoQueue(e.target.checked)} />}
          label='Start planned tasks without asking me'
        />
        <Typography variant='caption' color='text.secondary' sx={{ mt: -1.5 }}>
          Off: what the planner adds waits in the Backlog until you move it to To Do. On: it goes to To Do and Autopilot runs it.
        </Typography>
        <FormControlLabel control={<Switch checked={highImpact} onChange={(e) => setHighImpact(e.target.checked)} />} label='Work for this goal needs human sign-off before changes' />
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button color='inherit' onClick={onClose}>
          Cancel
        </Button>
        <Button variant='contained' disabled={!valid || saving} onClick={() => void save()}>
          Create goal
        </Button>
      </DialogActions>
    </Dialog>
  );
};

const GoalRow: React.FC<{ goal: BoardGoal }> = ({ goal }) => {
  const updateGoal = useTaskBoardStore((s) => s.updateGoal);
  const removeGoal = useTaskBoardStore((s) => s.removeGoal);
  const planGoal = useTaskBoardStore((s) => s.planGoal);
  const [planning, setPlanning] = useState(false);
  const status = STATUS[goal.status];
  const used = goal.budgetUsd > 0 ? Math.min(100, (goal.spentUsd / goal.budgetUsd) * 100) : 0;
  const note = goal.status === 'blocked' || goal.status === 'complete' ? goal.statusNote : goal.progress;

  const planNow = async () => {
    setPlanning(true);
    await planGoal(goal.id);
    setPlanning(false);
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, py: 1.25, borderTop: 1, borderColor: 'divider' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Typography sx={{ fontWeight: 700, flexGrow: 1, minWidth: 160 }}>{goal.title}</Typography>
        <Chip size='small' label={status.label} color={status.color} variant={goal.status === 'paused' ? 'outlined' : 'filled'} />
        <Tooltip title={goal.status === 'active' ? 'Pause: nothing more is planned or started for it' : 'Resume'}>
          <span>
            <IconButton size='small' aria-label={goal.status === 'active' ? 'Pause goal' : 'Resume goal'} onClick={() => void updateGoal(goal.id, { status: goal.status === 'active' ? 'paused' : 'active' })}>
              {goal.status === 'active' ? <PauseRoundedIcon /> : <PlayArrowRoundedIcon />}
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title={goal.open > 0 ? 'Its tasks are still on the board' : 'Ask the planner for the next step now'}>
          <span>
            <Button size='small' variant='outlined' disabled={goal.status !== 'active' || goal.open > 0 || planning} onClick={() => void planNow()} startIcon={planning ? <CircularProgress size={14} /> : undefined}>
              Plan next step
            </Button>
          </span>
        </Tooltip>
        <Tooltip title='Delete the goal. What was waiting in To Do for it goes back to the Backlog.'>
          <IconButton size='small' aria-label='Delete goal' onClick={() => void removeGoal(goal.id)}>
            <DeleteOutlineRoundedIcon />
          </IconButton>
        </Tooltip>
      </Box>
      <Typography variant='body2' color='text.secondary'>
        {goal.objective}
      </Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <Box sx={{ width: 160 }}>
          <LinearProgress variant='determinate' value={used} color={used >= 100 ? 'warning' : 'primary'} aria-label='Budget used' />
        </Box>
        <Typography variant='caption' color='text.secondary'>
          {money(goal.spentUsd)} of {money(goal.budgetUsd)} · round {goal.rounds} of {goal.maxRounds} · {goal.open} open, {goal.done} done{goal.failed > 0 ? `, ${goal.failed} failed` : ''}
          {goal.autoQueue ? ' · starts its own tasks' : ' · tasks wait for you'}
        </Typography>
      </Box>
      {note && (
        <Typography variant='caption' color={goal.status === 'blocked' ? 'warning.main' : 'text.secondary'}>
          {note}
        </Typography>
      )}
    </Box>
  );
};

/** The goals set for the active profile: what each is, what it has cost, and whether it is working, waiting for you, or done. */
export const GoalsPanel: React.FC = () => {
  const goals = useTaskBoardStore((s) => s.goals);
  const autopilotOn = useTaskBoardStore((s) => s.autopilot?.enabled ?? false);
  const [creating, setCreating] = useState(false);

  return (
    <Paper elevation={0} sx={{ p: 1.5, px: 2.5, borderRadius: '16px' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <FlagRoundedIcon color={goals.some((g) => g.status === 'active') ? 'primary' : 'disabled'} />
        <Typography sx={{ fontWeight: 700, flexGrow: 1 }}>Goals</Typography>
        <Button size='small' startIcon={<AddRoundedIcon />} onClick={() => setCreating(true)}>
          New goal
        </Button>
      </Box>
      {goals.length === 0 ? (
        <Typography variant='caption' color='text.secondary'>
          Set a goal and, when nothing else is ready to run, the team plans and works toward it on its own.
        </Typography>
      ) : (
        <>
          {!autopilotOn && goals.some((g) => g.status === 'active') && (
            <Alert severity='info' sx={{ mt: 1 }}>
              Autopilot is off, so goals are only planned when you press Plan next step.
            </Alert>
          )}
          {goals.map((goal) => (
            <GoalRow key={goal.id} goal={goal} />
          ))}
        </>
      )}
      <NewGoalDialog open={creating} onClose={() => setCreating(false)} />
    </Paper>
  );
};
