import React, { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  MenuItem,
  Paper,
  TextField,
  Typography,
} from '@mui/material';
import HubRoundedIcon from '@mui/icons-material/HubRounded';
import SendRoundedIcon from '@mui/icons-material/SendRounded';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import { DelegationApi, type DelegationThread } from '../services/delegationApi.js';
import type { StudioAgentProfile } from '../data/studioRoster.js';
import { errorMessage } from '../services/apiClient.js';

interface DelegationPanelProps {
  open: boolean;
  onClose: () => void;
  agents: StudioAgentProfile[];
}

export const DelegationPanel: React.FC<DelegationPanelProps> = ({ open, onClose, agents }) => {
  const [threads, setThreads] = useState<DelegationThread[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Form state
  const [fromAgent, setFromAgent] = useState(agents[0]?.id ?? '');
  const [toAgent, setToAgent] = useState(agents[1]?.id ?? agents[0]?.id ?? '');
  const [task, setTask] = useState('');
  const [dispatching, setDispatching] = useState(false);
  const [dispatchResult, setDispatchResult] = useState<any>(null);

  const fetchThreads = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await DelegationApi.listThreads();
      setThreads(list);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void fetchThreads();
      if (!fromAgent && agents[0]) setFromAgent(agents[0].id);
      if (!toAgent && agents[1]) setToAgent(agents[1].id);
    }
  }, [open, agents]);

  const handleDispatch = async () => {
    if (!fromAgent || !toAgent || !task.trim()) return;
    setDispatching(true);
    setError(null);
    setDispatchResult(null);
    try {
      const res = await DelegationApi.delegate({
        fromAgent,
        toAgent,
        task: task.trim(),
      });
      setDispatchResult(res);
      setTask('');
      await fetchThreads();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDispatching(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth='md'>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <HubRoundedIcon color='primary' />
          <Typography variant='h6' component='span'>
            Peer Agent Delegation & Threaded Routines
          </Typography>
        </Box>
        <Button size='small' startIcon={<RefreshRoundedIcon />} onClick={() => void fetchThreads()} disabled={loading}>
          Refresh
        </Button>
      </DialogTitle>

      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
        <Typography variant='body2' color='text.secondary'>
          Peer delegation allows agents in the active team to communicate directly and delegate sub-tasks autonomously, outside of sequential DAG handoffs.
        </Typography>

        {error && <Alert severity='error'>{error}</Alert>}
        {dispatchResult && (
          <Alert severity={dispatchResult.success ? 'success' : 'warning'}>
            Delegation dispatched successfully! Thread ID: <code>{dispatchResult.threadId ?? 'N/A'}</code>
          </Alert>
        )}

        {/* Dispatch Form */}
        <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
            Dispatch Peer Delegation Task
          </Typography>
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.5 }}>
            <TextField
              select
              size='small'
              label='From Agent (Delegator)'
              value={fromAgent}
              onChange={(e) => setFromAgent(e.target.value)}
              disabled={dispatching}
            >
              {agents.map((a) => (
                <MenuItem key={a.id} value={a.id}>
                  {a.name} ({a.tier})
                </MenuItem>
              ))}
            </TextField>
            <TextField
              select
              size='small'
              label='To Agent (Delegatee)'
              value={toAgent}
              onChange={(e) => setToAgent(e.target.value)}
              disabled={dispatching}
            >
              {agents.map((a) => (
                <MenuItem key={a.id} value={a.id}>
                  {a.name} ({a.tier})
                </MenuItem>
              ))}
            </TextField>
          </Box>
          <TextField
            multiline
            rows={2}
            size='small'
            label='Task Directive / Peer Instruction'
            placeholder='e.g. Audit endpoint error handling and propose resilient retry logic'
            value={task}
            onChange={(e) => setTask(e.target.value)}
            disabled={dispatching}
          />
          <Button
            variant='contained'
            startIcon={dispatching ? <CircularProgress size={16} color='inherit' /> : <SendRoundedIcon />}
            disabled={dispatching || !fromAgent || !toAgent || !task.trim()}
            onClick={() => void handleDispatch()}
            sx={{ alignSelf: 'flex-start' }}
          >
            {dispatching ? 'Delegating…' : 'Dispatch Task'}
          </Button>
        </Paper>

        <Divider />

        {/* Threads List */}
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
              Active Delegation Threads ({threads.length})
            </Typography>
            {loading && <CircularProgress size={18} />}
          </Box>

          {threads.length === 0 && !loading && (
            <Paper elevation={0} sx={{ p: 3, borderRadius: '12px', textAlign: 'center', border: '1px solid', borderColor: 'divider' }}>
              <Typography variant='body2' color='text.secondary'>
                No active delegation threads found on this server. Dispatch a peer task above to create a thread.
              </Typography>
            </Paper>
          )}

          {threads.map((t) => (
            <Paper key={t.id} elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', display: 'flex', flexDirection: 'column', gap: 1 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }}>
                <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                  {t.title}
                </Typography>
                <Box sx={{ display: 'flex', gap: 0.5 }}>
                  <Chip
                    size='small'
                    label={t.status}
                    color={t.status === 'active' ? 'primary' : t.status === 'resolved' ? 'success' : 'warning'}
                  />
                  <Chip size='small' variant='outlined' label={`${t.participants.length} agents`} />
                </Box>
              </Box>
              <Typography variant='caption' color='text.secondary'>
                Participants: {t.participants.join(' ➔ ')} · ID: <code>{t.id}</code>
              </Typography>
              {t.resolution && (
                <Typography variant='body2' sx={{ bgcolor: 'background.default', p: 1, borderRadius: 1 }}>
                  Resolution: {t.resolution}
                </Typography>
              )}
            </Paper>
          ))}
        </Box>
      </DialogContent>

      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
};
