import React, { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import { TrustApi, type DeviceGrantView, type GrantView, type NewGrant, type TrustProposal, type TrustState } from '../services/trustApi.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';

const POLL_MS = 15_000;
const EMPTY_DEVICE_FORM = { patterns: '', maxActionsPerDay: '20', days: '7' };
const EMPTY_FORM = { profile: '', keywords: '', maxRisk: 'low' as 'low' | 'medium', dailyBudgetUsd: '2', maxRunUsd: '1', maxRunsPerDay: '5', days: '7' };

const usd = (n: number): string => `$${n.toFixed(n >= 10 || Number.isInteger(n) ? 0 : 2)}`;
const riskColor = (risk: string): 'default' | 'warning' | 'error' => (risk === 'high' ? 'error' : risk === 'medium' ? 'warning' : 'default');

/**
 * Earned trust: what waits for a decision, the standing permissions the owner has given and how much of each is left today, what
 * Seraph suggests from a good track record, and the form to give one. Seraph only suggests; a permission exists when it is saved here.
 * Only a small button shows until there is something to decide, suggest or review.
 */
export const TrustPanel: React.FC = () => {
  const revision = useTaskBoardStore((s) => s.revision);
  const refreshBoard = useTaskBoardStore((s) => s.refresh);
  const [state, setState] = useState<TrustState | null>(null);
  const [open, setOpen] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [deviceForm, setDeviceForm] = useState(EMPTY_DEVICE_FORM);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    TrustApi.state().then(setState, () => setState(null));
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [load, revision]);

  const act = useCallback(
    async (work: () => Promise<unknown>, said?: (result: any) => string | undefined) => {
      setError(null);
      setNotice(null);
      try {
        const result = await work();
        setNotice(said?.(result) ?? null);
        load();
        await refreshBoard(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [load, refreshBoard]
  );

  if (!state?.enabled) return null;
  const { grants, pending, proposals, deviceGrants, home } = state;
  const active = grants.filter((g) => g.active);
  const waiting = pending.gates.length + (pending.budget ? 1 : 0);
  if (!open && waiting === 0 && proposals.length === 0 && grants.length === 0) {
    return (
      <Box>
        <Button size='small' startIcon={<VerifiedUserRoundedIcon />} onClick={() => setOpen(true)} sx={{ textTransform: 'none' }}>
          Standing permissions
        </Button>
      </Box>
    );
  }

  const fill = (p: TrustProposal) => {
    setForm({ profile: p.profile, keywords: '', maxRisk: p.maxRisk, dailyBudgetUsd: String(p.suggestedDailyUsd), maxRunUsd: String(p.suggestedMaxRunUsd), maxRunsPerDay: '5', days: String(p.suggestedDays) });
    setOpen(true);
  };

  const submit = () => {
    const grant: NewGrant = {
      profile: form.profile.trim(),
      keywords: form.keywords
        .split(',')
        .map((w) => w.trim())
        .filter(Boolean),
      maxRisk: form.maxRisk,
      dailyBudgetUsd: Number(form.dailyBudgetUsd),
      maxRunUsd: Number(form.maxRunUsd),
      maxRunsPerDay: Number(form.maxRunsPerDay),
      days: Number(form.days),
    };
    void act(
      () => TrustApi.grant(grant).then((g) => (setForm(EMPTY_FORM), g)),
      (g: GrantView) => `Permission ${g.id} is in force until ${new Date(g.expiresAt).toLocaleDateString()}.`
    );
  };

  const submitDevice = () =>
    void act(
      () =>
        TrustApi.deviceGrant({
          patterns: deviceForm.patterns
            .split(',')
            .map((w) => w.trim())
            .filter(Boolean),
          maxActionsPerDay: Number(deviceForm.maxActionsPerDay),
          days: Number(deviceForm.days),
        }).then((g) => (setDeviceForm(EMPTY_DEVICE_FORM), g)),
      (g: DeviceGrantView) => `Device permission ${g.id} is in force until ${new Date(g.expiresAt).toLocaleDateString()}.`
    );

  const deviceRow = (g: DeviceGrantView) => (
    <Box key={g.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', opacity: g.active ? 1 : 0.55 }}>
      <Chip size='small' label={g.id} />
      <Typography variant='body2' sx={{ flexGrow: 1, minWidth: 0 }}>
        {g.patterns.join(', ')}: {g.actionsLeft} of {g.maxActionsPerDay} actions left today, {g.revokedAt ? 'revoked' : g.active ? `until ${new Date(g.expiresAt).toLocaleDateString()}` : 'expired'}
      </Typography>
      {g.active && (
        <Button size='small' color='warning' onClick={() => void act(() => TrustApi.revokeDevice(g.id), () => `Device permission ${g.id} was taken back.`)}>
          Revoke
        </Button>
      )}
    </Box>
  );

  const grantRow = (g: GrantView) => (
    <Box key={g.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', opacity: g.active ? 1 : 0.55 }}>
      <Chip size='small' label={g.id} />
      <Typography variant='body2' sx={{ flexGrow: 1, minWidth: 0 }}>
        <strong>{g.profile}</strong>
        {g.keywords.length > 0 && ` (${g.keywords.join(', ')})`}: up to {g.maxRisk} risk, {usd(g.remainingUsd)} of {usd(g.dailyBudgetUsd)} left today ({g.runsToday}/{g.maxRunsPerDay} runs, at most {usd(g.maxRunUsd)} each),{' '}
        {g.revokedAt ? 'revoked' : g.active ? `until ${new Date(g.expiresAt).toLocaleDateString()}` : 'expired'}
      </Typography>
      {g.active && (
        <Button size='small' color='warning' onClick={() => void act(() => TrustApi.revoke(g.id), () => `Permission ${g.id} was taken back.`)}>
          Revoke
        </Button>
      )}
    </Box>
  );

  return (
    <Paper elevation={0} sx={{ p: 1.5, px: 2.5, borderRadius: '16px' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <VerifiedUserRoundedIcon color={active.length > 0 ? 'primary' : 'disabled'} />
        <Typography sx={{ fontWeight: 700, flexGrow: 1 }}>
          Standing permissions
          <Typography component='span' variant='body2' color='text.secondary' sx={{ ml: 1 }}>
            {active.length} in force{waiting > 0 ? `, ${waiting} waiting for you` : ''}
          </Typography>
        </Typography>
        <Button size='small' onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide' : 'Open'}
        </Button>
      </Box>

      {error && (
        <Alert severity='error' onClose={() => setError(null)} sx={{ mt: 1 }}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert severity='success' onClose={() => setNotice(null)} sx={{ mt: 1 }}>
          {notice}
        </Alert>
      )}

      {(pending.gates.length > 0 || pending.budget) && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mt: 1.5 }}>
          {pending.gates.map((gate) => (
            <Box key={gate.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <Chip size='small' color={riskColor(gate.risk)} label={`${gate.risk} risk`} />
              <Typography variant='body2' sx={{ flexGrow: 1, minWidth: 0 }} title={gate.reasons.join('; ')}>
                {gate.title}{' '}
                <Typography component='span' variant='caption' color='text.secondary'>
                  ({gate.app}{gate.kind === 'delegation' ? ', delegated' : gate.kind === 'action' ? ', house' : ''})
                </Typography>
              </Typography>
              <Button size='small' variant='contained' onClick={() => void act(() => TrustApi.decide('APPROVED', gate.id), (r) => r.message)}>
                Approve
              </Button>
              <Button size='small' color='error' onClick={() => void act(() => TrustApi.decide('REJECTED', gate.id), (r) => r.message)}>
                Reject
              </Button>
            </Box>
          ))}
          {pending.budget && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <Chip size='small' color='warning' label='budget' />
              <Typography variant='body2' sx={{ flexGrow: 1 }}>
                The budget for today is used up and work is waiting.
              </Typography>
              <Button size='small' variant='contained' onClick={() => void act(() => TrustApi.extend(), (r) => r.message)}>
                Add {usd(pending.budget.amountUsd)}
              </Button>
              <Button size='small' onClick={() => void act(() => TrustApi.declineBudget(), (r) => r.message)}>
                Leave it
              </Button>
            </Box>
          )}
        </Box>
      )}

      {proposals.map((p) => (
        <Alert
          key={p.profile}
          severity='info'
          variant='outlined'
          sx={{ mt: 1.5, borderRadius: 2 }}
          action={
            <Button size='small' onClick={() => fill(p)}>
              Set up
            </Button>
          }
        >
          {p.line}
        </Alert>
      ))}

      <Collapse in={open} unmountOnExit>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mt: 1.5 }}>
          {grants.length === 0 && (
            <Typography variant='body2' color='text.secondary'>
              None yet. A permission lets one profile run a kind of work without asking while the risk is low, within a daily allowance, until a date you choose. Work rated high risk always asks.
            </Typography>
          )}
          {grants.map(grantRow)}

          {home.connected && (
            <>
              <Typography variant='subtitle2' sx={{ mt: 1 }}>
                The house
              </Typography>
              {home.policyProblem && <Alert severity='warning'>actuation.yaml has a problem, so the built-in policy is in force: {home.policyProblem}</Alert>}
              <Typography variant='body2' color='text.secondary'>
                Lights and media go ahead. Thermostats, plugs and blinds ask unless a permission covers them. Locks, garage doors, alarms and cameras always ask, and nothing you give here changes that.
              </Typography>
              {deviceGrants.map(deviceRow)}
              <Box sx={{ display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' } }}>
                <TextField size='small' label='Devices' value={deviceForm.patterns} onChange={(e) => setDeviceForm({ ...deviceForm, patterns: e.target.value })} helperText='entity ids, * allowed: climate.living_room, switch.office_*' />
                <TextField size='small' label='Actions per day' value={deviceForm.maxActionsPerDay} onChange={(e) => setDeviceForm({ ...deviceForm, maxActionsPerDay: e.target.value })} />
                <TextField size='small' label='For how many days' value={deviceForm.days} onChange={(e) => setDeviceForm({ ...deviceForm, days: e.target.value })} />
              </Box>
              <Box>
                <Button variant='contained' size='small' disabled={!deviceForm.patterns.trim()} onClick={submitDevice}>
                  Give permission for these devices
                </Button>
              </Box>
            </>
          )}

          <Typography variant='subtitle2' sx={{ mt: 1 }}>
            Give a permission
          </Typography>
          <Box sx={{ display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' } }}>
            <TextField size='small' label='Profile' value={form.profile} onChange={(e) => setForm({ ...form, profile: e.target.value })} />
            <TextField size='small' label='Only for work about (optional)' value={form.keywords} onChange={(e) => setForm({ ...form, keywords: e.target.value })} helperText='comma separated words' />
            <TextField size='small' select label='Up to risk' value={form.maxRisk} onChange={(e) => setForm({ ...form, maxRisk: e.target.value as 'low' | 'medium' })}>
              <MenuItem value='low'>low</MenuItem>
              <MenuItem value='medium'>medium</MenuItem>
            </TextField>
            <TextField
              size='small'
              label='Allowance per day ($)'
              value={form.dailyBudgetUsd}
              onChange={(e) => setForm({ ...form, dailyBudgetUsd: e.target.value })}
              helperText={state.limits ? `at most ${usd(state.limits.maxDailyUsd)}` : undefined}
            />
            <TextField
              size='small'
              label='Most per run ($)'
              value={form.maxRunUsd}
              onChange={(e) => setForm({ ...form, maxRunUsd: e.target.value })}
              helperText='a run is stopped when it costs this much'
            />
            <TextField size='small' label='Runs per day' value={form.maxRunsPerDay} onChange={(e) => setForm({ ...form, maxRunsPerDay: e.target.value })} />
            <TextField
              size='small'
              label='For how many days'
              value={form.days}
              onChange={(e) => setForm({ ...form, days: e.target.value })}
              helperText={state.limits ? `at most ${state.limits.maxDays}` : undefined}
            />
          </Box>
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button variant='contained' size='small' disabled={!form.profile.trim()} onClick={submit}>
              Give permission
            </Button>
            <Button size='small' onClick={() => setShowAudit((v) => !v)}>
              {showAudit ? 'Hide the record' : 'Show the record'}
            </Button>
          </Box>

          <Collapse in={showAudit} unmountOnExit>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
              {state.audit.map((e) => (
                <Typography key={e.id} variant='caption' color='text.secondary'>
                  {new Date(e.at).toLocaleString()} · {e.kind} · {e.via} · {e.subject} · {e.detail}
                </Typography>
              ))}
            </Box>
          </Collapse>
        </Box>
      </Collapse>
    </Paper>
  );
};
