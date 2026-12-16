import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Collapse from '@mui/material/Collapse';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import AutoFixHighRoundedIcon from '@mui/icons-material/AutoFixHighRounded';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import { useImprovementStore, type ImprovementFilter, type ProposalDetail, type ProposalSummary } from '../hooks/useImprovementStore.js';
import { useNow } from '../hooks/useNow.js';
import { canServe, useProfileStore } from '../hooks/useProfileStore.js';
import { DECISION_TEXT, REFLECT_KINDS, classifyDiffLine, describeRuns, levelLabel, reflectTarget, statusLabel, trend, type ReflectKind, type RunOutcome } from '../data/improvements.js';
import { relativeTime } from '../data/schedules.js';
import { errorMessage } from '../services/apiClient.js';
import { ImprovementBridge, type Decision } from '../services/improvementApi.js';
import type { ShadowReplayReport } from '../../core/improvement/shadow_eval.js';

const REFRESH_MS = 20000;

const StatusChip: React.FC<{ status: ProposalSummary['status'] }> = ({ status }) => {
  const { label, color } = statusLabel(status);
  return <Chip size='small' label={label} color={color} variant={color === 'default' ? 'outlined' : 'filled'} sx={{ fontWeight: 700, borderRadius: '6px' }} />;
};

/** The change as a unified diff: what was added and removed, with the context around it. */
const DiffView: React.FC<{ diff: string }> = ({ diff }) => (
  <Box
    component='pre'
    aria-label='Proposed change'
    sx={{ m: 0, p: 1.5, borderRadius: '8px', border: '1px solid', borderColor: 'divider', overflow: 'auto', maxHeight: 420, fontSize: '0.78rem', lineHeight: 1.5, fontFamily: 'monospace' }}
  >
    {diff.split('\n').map((line, i) => {
      const kind = classifyDiffLine(line);
      return (
        <Box
          component='div'
          key={i}
          sx={{
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            color: kind === 'add' ? 'success.main' : kind === 'remove' ? 'error.main' : kind === 'hunk' ? 'info.main' : 'text.secondary',
            fontWeight: kind === 'add' || kind === 'remove' ? 600 : 400,
          }}
        >
          {line || ' '}
        </Box>
      );
    })}
  </Box>
);

const EffectView: React.FC<{ detail: ProposalDetail }> = ({ detail }) => {
  const { effect } = detail;
  if (!effect) return null;
  const verdict = trend(effect.before, effect.after);
  return (
    <Alert severity={verdict === 'worse' ? 'warning' : verdict === 'better' ? 'success' : 'info'} icon={false} sx={{ py: 0.5 }}>
      <Typography variant='body2' sx={{ fontWeight: 700 }}>
        Runs of this team around the time it was applied
      </Typography>
      <Typography variant='body2'>Before: {describeRuns(effect.before)}</Typography>
      <Typography variant='body2'>After: {describeRuns(effect.after)}</Typography>
      <Typography variant='caption' color='text.secondary'>
        These cover the whole team and a few runs; they are a hint to look at, not proof the prompt did it.
      </Typography>
    </Alert>
  );
};

const DecisionDialog: React.FC<{ target: { proposal: ProposalSummary; decision: Decision } | null; onClose: () => void }> = ({ target, onClose }) => {
  const [note, setNote] = useState('');
  const [autoRestart, setAutoRestart] = useState(true);
  const [skipQualityGate, setSkipQualityGate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setNote('');
    setError(null);
    setBusy(false);
    setAutoRestart(target?.proposal.level ? target.proposal.level >= 3 : true);
    setSkipQualityGate(false);
  }, [target]);

  const text = target ? DECISION_TEXT[target.decision] : null;
  const decide = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await ImprovementBridge.decide(target.proposal.id, target.decision, note, { autoRestart, skipQualityGate });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open={Boolean(target)} onClose={busy ? undefined : onClose} fullWidth maxWidth='sm'>
      <DialogTitle>{text?.title}</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <DialogContentText>
          <b>{target?.proposal.target}</b> of <b>{target?.proposal.profile}</b>. {text?.detail}
        </DialogContentText>
        {target?.decision === 'approve' && target.proposal.large && (
          <Alert severity='warning'>This change touches {target.proposal.changedLines} lines. Read the whole diff before approving.</Alert>
        )}
        {target?.decision === 'apply' && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, bgcolor: 'background.default', p: 1.5, borderRadius: '8px', border: '1px solid', borderColor: 'divider' }}>
            <FormControlLabel
              control={<Checkbox checked={autoRestart} onChange={(e) => setAutoRestart(e.target.checked)} size='small' />}
              label={<Typography variant='body2'>Auto-restart server if required (recommended for server routes / engine changes)</Typography>}
            />
            <FormControlLabel
              control={<Checkbox checked={skipQualityGate} onChange={(e) => setSkipQualityGate(e.target.checked)} size='small' />}
              label={<Typography variant='body2'>Skip Quality Gate verification (fast test mode)</Typography>}
            />
          </Box>
        )}
        <TextField size='small' label='Note (optional)' value={note} onChange={(e) => setNote(e.target.value)} />
        {error && <Alert severity='error'>{error}</Alert>}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button color='inherit' onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant='contained' color={target?.decision === 'approve' || target?.decision === 'applied' || target?.decision === 'apply' ? 'primary' : 'error'} disabled={busy} onClick={() => void decide()}>
          {text?.confirm}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

/** Asks the improver to review one of the profiles; whatever it proposes then shows in the list. */
const ReflectDialog: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const overview = useProfileStore((s) => s.overview);
  const [kind, setKind] = useState<ReflectKind>('prompt');
  const [profile, setProfile] = useState('');
  const [name, setName] = useState('');
  const [targets, setTargets] = useState<{ agents: string[]; workflows: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<RunOutcome | null>(null);

  const isGlobalTarget = kind === 'tools' || kind === 'server_route' || kind === 'engine_upgrade';

  // Prompts and routing change a profile, so only the user's own can be chosen; a tool or server route is learned from any profile's runs
  const choices = useMemo(
    () => (overview?.profiles ?? []).filter((p) => p.id !== 'improver' && (isGlobalTarget || !p.builtin) && canServe(p)),
    [overview, kind, isGlobalTarget]
  );
  const names = kind === 'routing' ? targets?.workflows : targets?.agents;

  useEffect(() => {
    if (!open) return;
    setError(null);
    setOutcome(null);
  }, [open]);

  useEffect(() => {
    if (!choices.some((p) => p.id === profile)) setProfile(choices[0]?.id ?? '');
  }, [choices, profile]);

  useEffect(() => {
    setName('');
    setTargets(null);
    if (!open || !profile || isGlobalTarget) return;
    let current = true;
    ImprovementBridge.targets(profile).then(
      (found) => current && setTargets(found),
      (err) => current && setError(errorMessage(err))
    );
    return () => {
      current = false;
    };
  }, [open, profile, kind, isGlobalTarget]);

  const ready = Boolean(profile) && (kind === 'tools' || Boolean(name));
  const run = async () => {
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      setOutcome(await ImprovementBridge.reflect(reflectTarget(kind, profile, name)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth='sm'>
      <DialogTitle>Ask for an improvement</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <DialogContentText>
          The improver reads how a profile&apos;s recent runs went and proposes an improvement (prompt, routing, engine tool, server route, or engine logic). Nothing is changed until you approve or apply it.
        </DialogContentText>
        <TextField select size='small' label='What to improve' value={kind} onChange={(e) => setKind(e.target.value as ReflectKind)} disabled={busy} helperText={REFLECT_KINDS.find((k) => k.value === kind)?.detail}>
          {REFLECT_KINDS.map((k) => (
            <MenuItem key={k.value} value={k.value}>
              {k.label}
            </MenuItem>
          ))}
        </TextField>
        {choices.length === 0 ? (
          <Alert severity='info'>There is no profile of your own yet. Make an editable copy of a built-in one in Profiles, use it for a few tasks, then come back.</Alert>
        ) : (
          <TextField select size='small' label='Context Profile' value={profile} onChange={(e) => setProfile(e.target.value)} disabled={busy} helperText='Profile whose telemetry and run lessons inform the proposal'>
            {choices.map((p) => (
              <MenuItem key={p.id} value={p.id}>
                {p.name}
              </MenuItem>
            ))}
          </TextField>
        )}
        {(kind === 'prompt' || kind === 'routing') && choices.length > 0 && (
          <TextField
            select
            size='small'
            label={kind === 'routing' ? 'Workflow' : 'Agent'}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={busy || !names}
            helperText={!names && !error ? 'Loading…' : undefined}
          >
            {(names ?? []).map((n) => (
              <MenuItem key={n} value={n}>
                {n}
              </MenuItem>
            ))}
          </TextField>
        )}
        {kind === 'server_route' && (
          <TextField
            size='small'
            label='Route Name or Path'
            placeholder='e.g. audit_reports, telemetry_sync, custom_hook'
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={busy}
            helperText='Will propose a modular server route under src/core/server/routes/<name>.ts'
          />
        )}
        {kind === 'engine_upgrade' && (
          <TextField
            size='small'
            label='Engine Subsystem Path'
            placeholder='e.g. runtime/change_policy, pipelines/engine, server/index'
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={busy}
            helperText='Will propose architectural improvements for src/core/<path>'
          />
        )}
        {busy && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <CircularProgress size={18} aria-label='Asking the improver' />
            <Typography variant='body2'>The improver is reflecting on the runs. This can take a minute.</Typography>
          </Box>
        )}
        {error && <Alert severity='error'>{error}</Alert>}
        {outcome && <Alert severity={outcome.ok ? 'success' : 'error'}>{outcome.ok ? outcome.summary : outcome.message}</Alert>}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button color='inherit' onClick={onClose} disabled={busy}>
          {outcome ? 'Close' : 'Cancel'}
        </Button>
        <Button variant='contained' disabled={busy || !ready} onClick={() => void run()}>
          Ask the improver
        </Button>
      </DialogActions>
    </Dialog>
  );
};

const ProposalCard: React.FC<{ proposal: ProposalSummary; now: number; onDecide: (decision: Decision) => void }> = ({ proposal, now, onDecide }) => {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shadowReport, setShadowReport] = useState<ShadowReplayReport | null>(null);
  const [shadowBusy, setShadowBusy] = useState(false);
  const detail = useImprovementStore((s) => s.details[proposal.id]);

  const runShadow = async () => {
    setShadowBusy(true);
    setError(null);
    try {
      setShadowReport(await ImprovementBridge.shadowEval(proposal.id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setShadowBusy(false);
    }
  };

  const download = async () => {
    setError(null);
    try {
      const { name, text } = await ImprovementBridge.patch(proposal.id);
      const url = URL.createObjectURL(new Blob([text], { type: 'text/x-diff' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  // An open card reads the diff and, once applied, the effect; both are read again when the proposal changes
  useEffect(() => {
    if (!open) return;
    setError(null);
    ImprovementBridge.open(proposal.id).catch((err) => setError(errorMessage(err)));
  }, [open, proposal.id, proposal.status]);

  return (
    <Paper elevation={0} sx={{ p: 2.5, borderRadius: '16px', display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, flexWrap: 'wrap' }}>
        <Box sx={{ flex: 1, minWidth: 240 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Typography variant='h6' component='h2'>
              {proposal.target}
            </Typography>
            <Chip size='small' label={proposal.profile} variant='outlined' sx={{ borderRadius: '6px' }} />
            <Chip size='small' label={levelLabel(proposal.level)} color={proposal.level === 4 ? 'info' : proposal.level === 3 ? 'secondary' : 'default'} variant='outlined' sx={{ borderRadius: '6px' }} />
            <StatusChip status={proposal.status} />
            {proposal.large && <Chip size='small' color='warning' variant='outlined' label={`${proposal.changedLines} lines changed`} sx={{ borderRadius: '6px' }} />}
          </Box>
          <Typography variant='caption' color='text.secondary'>
            Proposed {relativeTime(new Date(proposal.createdAt).toISOString(), now)}
            {proposal.decidedBy && proposal.decidedAt ? ` · decided by ${proposal.decidedBy} ${relativeTime(new Date(proposal.decidedAt).toISOString(), now)}` : ''}
          </Typography>
          <Typography variant='body2' sx={{ mt: 0.75 }}>
            {proposal.rationale}
          </Typography>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          {proposal.level === 3 && proposal.status !== 'invalid' && (
            <Button size='small' variant='outlined' startIcon={<DownloadRoundedIcon />} onClick={() => void download()}>
              Download patch
            </Button>
          )}
          {proposal.status === 'pending' && (
            <>
              <Button size='small' variant='outlined' disabled={shadowBusy} onClick={() => void runShadow()}>
                {shadowBusy ? 'Replaying…' : 'Shadow A/B'}
              </Button>
              <Button size='small' color='inherit' onClick={() => onDecide('reject')}>
                {proposal.level === 3 || proposal.level === 4 ? 'Dismiss' : 'Reject'}
              </Button>
              {proposal.level === 1 || proposal.level === 2 ? (
                <>
                  <Button size='small' variant='outlined' onClick={() => onDecide('approve')}>
                    Approve
                  </Button>
                  <Button size='small' variant='contained' startIcon={<AutoFixHighRoundedIcon />} onClick={() => onDecide('apply')}>
                    Apply & Verify
                  </Button>
                </>
              ) : (
                <>
                  {proposal.level === 3 && (
                    <Button size='small' variant='outlined' onClick={() => onDecide('applied')}>
                      Mark as applied
                    </Button>
                  )}
                  <Button size='small' variant='contained' color='primary' startIcon={<AutoFixHighRoundedIcon />} onClick={() => onDecide('apply')}>
                    Apply Proposal
                  </Button>
                </>
              )}
            </>
          )}
          {proposal.status === 'applied' && proposal.level !== 3 && (
            <Button size='small' color='warning' variant='outlined' onClick={() => onDecide('rollback')}>
              Roll back
            </Button>
          )}
        </Box>
      </Box>

      {proposal.note && (
        <Typography variant='caption' color='text.secondary'>
          Note: {proposal.note}
        </Typography>
      )}
      {shadowReport && (
        <Alert
          severity={shadowReport.recommendation === 'promote' ? 'success' : shadowReport.recommendation === 'hold' ? 'warning' : 'info'}
          sx={{ py: 0.5 }}
        >
          <strong>Shadow A/B ({shadowReport.recommendation}):</strong> {shadowReport.summary}
        </Alert>
      )}
      {proposal.findings.length > 0 && (
        <Alert severity={proposal.status === 'invalid' ? 'error' : 'info'} sx={{ py: 0 }}>
          <Box component='ul' sx={{ m: 0, pl: 2 }}>
            {proposal.findings.map((finding, i) => (
              <li key={i}>{finding}</li>
            ))}
          </Box>
        </Alert>
      )}

      <Button
        size='small'
        color='inherit'
        endIcon={<ExpandMoreRoundedIcon sx={{ transform: open ? 'rotate(180deg)' : 'none' }} />}
        onClick={() => setOpen((v) => !v)}
        sx={{ alignSelf: 'flex-start' }}
      >
        {open ? 'Hide the change' : 'Review the change'}
      </Button>
      <Collapse in={open} unmountOnExit>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          {error && <Alert severity='error'>{error}</Alert>}
          {!detail && !error && <CircularProgress size={18} aria-label='Loading the change' />}
          {detail && (
            <>
              <Typography variant='caption' color='text.secondary'>
                +{detail.added} −{detail.removed} lines against the file as it is now
              </Typography>
              {detail.diff ? <DiffView diff={detail.diff} /> : <Typography variant='body2'>The file now is the same as the proposal.</Typography>}
              <EffectView detail={detail} />
            </>
          )}
        </Box>
      </Collapse>
    </Paper>
  );
};

const FILTERS: Array<{ value: ImprovementFilter; label: string }> = [
  { value: 'pending', label: 'Waiting' },
  { value: 'applied', label: 'Applied' },
  { value: 'all', label: 'All' },
];

export const ImprovementsScreen: React.FC = () => {
  const proposals = useImprovementStore((s) => s.proposals);
  const status = useImprovementStore((s) => s.status);
  const error = useImprovementStore((s) => s.error);
  const filter = useImprovementStore((s) => s.filter);
  const now = useNow(true, 30_000);
  const [deciding, setDeciding] = useState<{ proposal: ProposalSummary; decision: Decision } | null>(null);
  const [asking, setAsking] = useState(false);
  const [reloadingImprover, setReloadingImprover] = useState(false);
  const [reloadNotice, setReloadNotice] = useState<string | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);

  const refresh = useCallback(() => void ImprovementBridge.load(filter), [filter]);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  return (
    <Box sx={{ py: { xs: 1, md: 2 }, display: 'flex', flexDirection: 'column', gap: 3 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
            <AutoFixHighRoundedIcon sx={{ fontSize: 34, color: 'primary.main' }} />
            <Typography variant='h4' component='h1' sx={{ fontSize: { xs: '1.6rem', md: '2.1rem' } }}>
              Improvements
            </Typography>
            <Chip label={`${proposals.length} shown`} color='primary' size='small' sx={{ fontWeight: 700, borderRadius: '6px' }} />
          </Box>
          <Typography color='text.secondary' sx={{ mt: 0.5 }}>
            Changes the agents propose to their own prompts, workflows, engine tools, and server routes. Nothing here changes code until you approve or apply it.
          </Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
          <ToggleButtonGroup size='small' exclusive value={filter} onChange={(_, value: ImprovementFilter | null) => value && useImprovementStore.getState().setFilter(value)} aria-label='Show proposals'>
            {FILTERS.map(({ value, label }) => (
              <ToggleButton key={value} value={value}>
                {label}
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
          <Button
            variant='outlined'
            color='secondary'
            startIcon={reloadingImprover ? <CircularProgress size={16} color='inherit' /> : <SyncRoundedIcon />}
            disabled={reloadingImprover || status === 'off'}
            onClick={async () => {
              setReloadingImprover(true);
              setReloadNotice(null);
              setReloadError(null);
              try {
                const res = await ImprovementBridge.reloadImprover();
                setReloadNotice(`Improver profile hot-reloaded from disk into memory (${res.changed ? 'fingerprint updated' : 'no disk changes'}).`);
              } catch (err) {
                setReloadError(errorMessage(err));
              } finally {
                setReloadingImprover(false);
              }
            }}
          >
            {reloadingImprover ? 'Reloading…' : 'Hot Reload Improver'}
          </Button>
          <Button variant='contained' startIcon={<AutoFixHighRoundedIcon />} disabled={status === 'off'} onClick={() => setAsking(true)}>
            Ask for an improvement
          </Button>
        </Box>
      </Box>

      {reloadNotice && (
        <Alert severity='success' onClose={() => setReloadNotice(null)}>
          {reloadNotice}
        </Alert>
      )}
      {reloadError && (
        <Alert severity='error' onClose={() => setReloadError(null)}>
          {reloadError}
        </Alert>
      )}

      {status === 'off' && <Alert severity='info'>Self-improvement is turned off on this server. Start it with PIPELINE_SELF_IMPROVEMENT=1 to use it.</Alert>}
      {status === 'error' && <Alert severity='error'>{error}</Alert>}
      {status === 'ready' && error && <Alert severity='warning'>The list could not be refreshed: {error}</Alert>}

      {(status === 'idle' || status === 'loading') && (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
          <CircularProgress size={28} aria-label='Loading proposals' />
        </Box>
      )}

      {status === 'ready' && proposals.length === 0 && (
        <Paper elevation={0} sx={{ p: 4, borderRadius: '16px', textAlign: 'center' }}>
          <Typography variant='h6'>{filter === 'pending' ? 'Nothing is waiting for review' : 'No proposals here'}</Typography>
          <Typography color='text.secondary' sx={{ mt: 0.5 }}>
            Use “Ask for an improvement” to have the improver review one of your own profiles from how its recent runs went, or schedule it to do so, and its proposals appear here. A profile needs a few runs before there is anything to learn from.
          </Typography>
        </Paper>
      )}

      {proposals.map((proposal) => (
        <ProposalCard key={proposal.id} proposal={proposal} now={now} onDecide={(decision) => setDeciding({ proposal, decision })} />
      ))}

      <DecisionDialog target={deciding} onClose={() => setDeciding(null)} />
      <ReflectDialog open={asking} onClose={() => setAsking(false)} />
    </Box>
  );
};

export default ImprovementsScreen;
