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
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import Popover from '@mui/material/Popover';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AutoModeRoundedIcon from '@mui/icons-material/AutoModeRounded';
import SettingsRoundedIcon from '@mui/icons-material/SettingsRounded';
import type { BoardSettings } from '../../core/board/types.js';
import { usePreferenceStore } from '../hooks/usePreferenceStore.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';

const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** The numeric limits, with what each means in a person's words. */
const LIMITS: Array<{ key: keyof BoardSettings; label: string; hint: string; step?: number }> = [
  { key: 'dailyBudgetUsd', label: 'Daily budget ($)', hint: 'Everything the board spends in a day: Autopilot stops for the day when it is used.', step: 0.5 },
  { key: 'treeBudgetUsd', label: 'Budget per line of work ($)', hint: 'A task and everything derived from it. Beyond it, no more is derived or started.', step: 0.5 },
  { key: 'maxDepth', label: 'Follow-up levels', hint: 'How many levels of follow-up tasks may come from one task you made.' },
  { key: 'maxTasksPerRun', label: 'Tasks one run may add', hint: 'What agents and the planner may add after a single run.' },
  { key: 'maxOpenAgentTasks', label: 'Open tasks made by agents', hint: 'Agents stop adding tasks while this many are still open.' },
  { key: 'maxPendingApprovals', label: 'Approvals that may wait', hint: 'Autopilot waits while this many runs are waiting for your decision.' },
  { key: 'maxAutoRetries', label: 'Retries after provider trouble', hint: 'When the model provider fails a run (rate limit, outage), Autopilot puts the task back and tries again this many times.' },
  { key: 'approvalReminderMinutes', label: 'Approval reminder (minutes)', hint: 'How often you are reminded of a run waiting for human approval. 0: never.' },
  { key: 'approvalExpiryHours', label: 'Discard a waiting approval after (hours)', hint: 'A run nobody decided within this long is discarded (nothing was applied) so the work behind it can go on. 0: never.' },
  { key: 'runDeadlineMinutes', label: 'Longest an unattended run may take (minutes)', hint: 'A run Autopilot started that is still going after this long is stopped, its changes rolled back, and the task fails. 0: no limit.' },
  { key: 'maxConcurrentTasks', label: 'Max concurrent tasks (1-8)', hint: 'Run up to this many tasks in parallel across isolated git worktrees. Non-git workspaces still run one at a time.' },
  { key: 'envRetryMinutes', label: 'Retry blocked-by-env tasks every (minutes)', hint: 'How often Autopilot re-probes tasks waiting on a missing database, service, or CLI.' },
  { key: 'usdPerMillionTokens', label: 'Price per million tokens ($)', hint: 'Turns tokens into dollars for the budgets. The app counts tokens, not money.', step: 0.1 },
];

/** What a person may add to today's budget with one press. */
const EXTENSIONS_USD = [5, 10, 25];

/**
 * Today's budget: what is spent against what is allowed, and what to do when it is used up: add to it for today only, or start
 * counting from nothing. Each acts at once (not on Save), because it answers a stalled Autopilot, not a setting to review.
 */
const BudgetControls: React.FC = () => {
  const autopilot = useTaskBoardStore((s) => s.autopilot);
  const extendBudget = useTaskBoardStore((s) => s.extendBudget);
  const resetSpending = useTaskBoardStore((s) => s.resetSpending);
  const [custom, setCustom] = useState('');
  if (!autopilot) return null;
  const amount = Number(custom);
  const customValid = custom.trim() !== '' && Number.isFinite(amount) && amount > 0;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, p: 1.5, border: 1, borderColor: 'divider', borderRadius: 2 }}>
      <Typography variant='body2' sx={{ fontWeight: 700 }}>
        Today: {money(autopilot.spentTodayUsd)} of {money(autopilot.dailyBudgetUsd)}
        {autopilot.budgetExtraUsd > 0 ? ` (includes +${money(autopilot.budgetExtraUsd)} added today)` : ''}
      </Typography>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
        {EXTENSIONS_USD.map((usd) => (
          <Button key={usd} size='small' variant='outlined' onClick={() => void extendBudget(usd)}>
            +{money(usd)}
          </Button>
        ))}
        <TextField
          size='small'
          type='number'
          placeholder='Other'
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          slotProps={{ htmlInput: { min: 0, step: 0.5, 'aria-label': 'Amount to add today' } }}
          sx={{ width: 90 }}
        />
        <Button
          size='small'
          variant='outlined'
          disabled={!customValid}
          onClick={() => {
            void extendBudget(amount);
            setCustom('');
          }}
        >
          Add
        </Button>
      </Box>
      <Typography variant='caption' color='text.secondary'>
        Adding raises today's limit only; tomorrow it is back to the daily budget below.
      </Typography>
      <Box>
        <Button size='small' color='warning' onClick={() => void resetSpending()}>
          Reset today's spending
        </Button>
        <Typography variant='caption' color='text.secondary' sx={{ display: 'block' }}>
          Starts today's count again from $0.00 and drops anything added today. Past runs keep their cost in the history.
        </Typography>
      </Box>
    </Box>
  );
};

const SettingsPopover: React.FC<{ anchor: HTMLElement | null; onClose: () => void }> = ({ anchor, onClose }) => {
  const settings = useTaskBoardStore((s) => s.settings);
  const saveSettings = useTaskBoardStore((s) => s.saveSettings);
  const resetSettings = useTaskBoardStore((s) => s.resetSettings);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [derive, setDerive] = useState(true);

  const open = Boolean(anchor);
  const loaded = settings !== null;
  // Filled when the popover opens (or the settings first arrive), not on every change to them: extending the budget or the
  // status poll must not wipe what a person has typed
  useEffect(() => {
    if (!open || !settings) return;
    setDraft(Object.fromEntries(LIMITS.map((l) => [l.key, String(settings[l.key])])));
    setDerive(settings.autoDerive);
  }, [open, loaded]);

  const restoreDefaults = async () => {
    await resetSettings();
    // The fields show the defaults the server now holds
    const fresh = useTaskBoardStore.getState().settings;
    if (fresh) {
      setDraft(Object.fromEntries(LIMITS.map((l) => [l.key, String(fresh[l.key])])));
      setDerive(fresh.autoDerive);
    }
  };

  const parsed = LIMITS.map((l) => ({ key: l.key, value: Number(draft[l.key]) }));
  const valid = parsed.every((p) => {
    if (!Number.isFinite(p.value) || p.value < 0) return false;
    if (p.key === 'maxConcurrentTasks') return Number.isInteger(p.value) && p.value >= 1 && p.value <= 8;
    return true;
  });

  const save = async () => {
    const patch: Record<string, number | boolean> = { autoDerive: derive };
    for (const p of parsed) patch[p.key] = p.value;
    await saveSettings(patch as Partial<BoardSettings>);
    onClose();
  };

  return (
    <Popover open={Boolean(anchor)} anchorEl={anchor} onClose={onClose} anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}>
      <Box sx={{ p: 2.5, width: 380, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        <Typography variant='subtitle2' sx={{ fontWeight: 800 }}>
          Limits for work nobody is watching
        </Typography>
        {!settings ? (
          <Typography variant='caption' color='text.secondary'>
            Loading...
          </Typography>
        ) : (
          <>
            <BudgetControls />
            <FormControlLabel
              control={<Switch checked={derive} onChange={(e) => setDerive(e.target.checked)} />}
              label='After a run, have the planner add follow-up tasks'
            />
            {LIMITS.map((l) => (
              <TextField
                key={l.key}
                size='small'
                type='number'
                label={l.label}
                helperText={l.hint}
                value={draft[l.key] ?? ''}
                onChange={(e) => setDraft((d) => ({ ...d, [l.key]: e.target.value }))}
                slotProps={{ htmlInput: { min: l.key === 'maxConcurrentTasks' ? 1 : 0, ...(l.key === 'maxConcurrentTasks' && { max: 8 }), step: l.step ?? 1 } }}
              />
            ))}
            <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
              <Button color='inherit' sx={{ mr: 'auto' }} onClick={() => void restoreDefaults()}>
                Reset to defaults
              </Button>
              <Button color='inherit' onClick={onClose}>
                Cancel
              </Button>
              <Button variant='contained' disabled={!valid} onClick={() => void save()}>
                Save
              </Button>
            </Box>
          </>
        )}
      </Box>
    </Popover>
  );
};

/**
 * Autopilot on the Board: the switch, what today has cost against the limit, what it is doing or why it is waiting, and the
 * limits. It is off by default, and switching it on is explained once.
 */
export const AutopilotBar: React.FC = () => {
  const autopilot = useTaskBoardStore((s) => s.autopilot);
  const settings = useTaskBoardStore((s) => s.settings);
  const saveSettings = useTaskBoardStore((s) => s.saveSettings);
  const extendBudget = useTaskBoardStore((s) => s.extendBudget);
  const resetSpending = useTaskBoardStore((s) => s.resetSpending);
  const loadSettings = useTaskBoardStore((s) => s.loadSettings);
  const openTask = useTaskBoardStore((s) => s.openTask);
  const currentTitle = useTaskBoardStore((s) => s.tasks.find((t) => t.id === s.autopilot?.current)?.title);
  const [confirming, setConfirming] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // Whether the person has read what Autopilot does, so the warning is not repeated every time they switch it on
  const confirmed = usePreferenceStore((s) => s.autopilotConfirmed);
  const confirmAutopilot = usePreferenceStore((s) => s.confirmAutopilot);
  const offlineLocalOnly = usePreferenceStore((s) => s.offline_local_only);
  const setOfflineLocalOnly = usePreferenceStore((s) => s.setOfflineLocalOnly);

  // The limits are read when the bar first shows, and again when it is opened
  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  if (!autopilot) return null;
  const turnOn = (on: boolean) => {
    if (on && !confirmed) return setConfirming(true);
    void saveSettings({ autopilotEnabled: on });
  };
  const over = autopilot.spentTodayUsd >= autopilot.dailyBudgetUsd;

  return (
    <Paper elevation={0} sx={{ p: 1.5, px: 2.5, borderRadius: '16px', borderColor: autopilot.enabled ? 'success.main' : undefined }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <AutoModeRoundedIcon color={autopilot.enabled ? 'success' : 'disabled'} />
        <Tooltip title='When on, the board starts the tasks in To Do by itself, one at a time. A task that needs human approval still stops and waits for you.'>
          <FormControlLabel
            control={<Switch checked={autopilot.enabled} onChange={(e) => turnOn(e.target.checked)} color='success' inputProps={{ 'aria-label': 'Autopilot' }} />}
            label={<Typography sx={{ fontWeight: 700 }}>Autopilot</Typography>}
            sx={{ mr: 0 }}
          />
        </Tooltip>
        <Chip
          size='small'
          variant='outlined'
          color={over ? 'warning' : 'default'}
          label={`${money(autopilot.spentTodayUsd)} / ${money(autopilot.dailyBudgetUsd)} today`}
          sx={{ fontWeight: 600 }}
        />
        <Box sx={{ flexGrow: 1, minWidth: 160 }}>
          {!autopilot.active ? (
            <Typography variant='caption' color='text.secondary'>
              Another server is running Autopilot for this board.
            </Typography>
          ) : autopilot.enabled && autopilot.current ? (
            <Typography variant='caption' color='text.secondary'>
              Working on{' '}
              <Button size='small' sx={{ py: 0, minWidth: 0, textTransform: 'none' }} onClick={() => openTask(autopilot.current)}>
                {currentTitle ?? autopilot.current}
              </Button>
              {(autopilot.activeTasks?.length ?? 0) > 1 ? ` (+${autopilot.activeTasks!.length - 1} parallel)` : ''}
            </Typography>
          ) : autopilot.enabled && autopilot.paused ? (
            <Typography variant='caption' color='text.secondary'>
              Waiting: {autopilot.paused}
            </Typography>
          ) : autopilot.enabled ? (
            <Typography variant='caption' color='text.secondary'>
              On. Nothing in To Do is ready to start.
            </Typography>
          ) : (
            <Typography variant='caption' color='text.secondary'>
              Off. Tasks in To Do wait until you press Run.
            </Typography>
          )}
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1, py: 0.5, borderRadius: 2, bgcolor: 'action.hover' }}>
          <Tooltip title='Bypass all external frontier APIs (Gemini, DeepSeek, Anthropic) and run exclusively on Colibri & Ollama'>
            <FormControlLabel
              control={
                <Switch
                  size='small'
                  checked={offlineLocalOnly}
                  onChange={(e) => setOfflineLocalOnly(e.target.checked)}
                  color='primary'
                  inputProps={{ 'aria-label': 'Local Air-Gap Mode' }}
                />
              }
              label={
                <Typography variant='caption' sx={{ fontWeight: 700 }}>
                  Local Air-Gap
                </Typography>
              }
              sx={{ m: 0 }}
            />
          </Tooltip>
          <Chip
            size='small'
            label={offlineLocalOnly ? 'Air-Gapped / Local Only' : 'Cloud Active'}
            color={offlineLocalOnly ? 'primary' : 'success'}
            variant={offlineLocalOnly ? 'filled' : 'outlined'}
            sx={{ height: 20, fontSize: '0.7rem', fontWeight: 600 }}
          />
        </Box>
        <Tooltip title='Limits'>
          <IconButton aria-label='Autopilot limits' onClick={(e) => setAnchor(e.currentTarget)}>
            <SettingsRoundedIcon />
          </IconButton>
        </Tooltip>
      </Box>
      {autopilot.enabled && over && (
        <Alert
          severity='warning'
          sx={{ mt: 1.5 }}
          action={
            <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
              {EXTENSIONS_USD.slice(0, 2).map((usd) => (
                <Button key={usd} color='inherit' size='small' onClick={() => void extendBudget(usd)}>
                  +{money(usd)} today
                </Button>
              ))}
              <Button color='inherit' size='small' onClick={() => void resetSpending()}>
                Reset today
              </Button>
            </Box>
          }
        >
          Today's budget is used up, so Autopilot is waiting. Add to it for today, or reset today's spending to carry on.
        </Alert>
      )}
      {autopilot.stoppedBecause && (
        <Alert severity='warning' sx={{ mt: 1.5 }}>
          {autopilot.stoppedBecause}
        </Alert>
      )}
      {(autopilot.alerts ?? []).slice(-3).map((alert) => (
        <Alert key={alert.id} severity={alert.severity === 'critical' ? 'error' : alert.severity} sx={{ mt: 1.5 }}>
          <strong>{alert.title}</strong>
          {alert.detail ? ` ${alert.detail}` : ''}
        </Alert>
      ))}

      <SettingsPopover anchor={anchor} onClose={() => setAnchor(null)} />

      <Dialog open={confirming} onClose={() => setConfirming(false)} maxWidth='sm' fullWidth>
        <DialogTitle>Switch on Autopilot?</DialogTitle>
        <DialogContent>
          <Typography variant='body2' sx={{ mb: 1 }}>
            The board will start the tasks in To Do by itself, one at a time, with no one pressing Run. Each is an ordinary run: the same safeguards apply, and a task that needs
            approval stops and waits for you. Autopilot never approves anything.
          </Typography>
          <Typography variant='body2' sx={{ mb: 1 }}>
            What it can spend is limited: {settings ? money(settings.dailyBudgetUsd) : 'a daily budget'} a day, and it switches itself off after three failed runs in a row. After a run,
            a planner may add follow-up tasks to To Do, and Autopilot will pick those up too. When nothing is ready, it also plans work toward any goals you have set. You can change the limits, or
            switch it off, at any time.
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button color='inherit' onClick={() => setConfirming(false)}>
            Cancel
          </Button>
          <Button
            variant='contained'
            color='success'
            onClick={() => {
              confirmAutopilot();
              setConfirming(false);
              void saveSettings({ autopilotEnabled: true });
            }}
          >
            Switch on
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
};
