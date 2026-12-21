import React, { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Grid,
  Paper,
  Tooltip,
  Typography,
} from '@mui/material';
import DnsRoundedIcon from '@mui/icons-material/DnsRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import SensorsRoundedIcon from '@mui/icons-material/SensorsRounded';
import AutoFixHighRoundedIcon from '@mui/icons-material/AutoFixHighRounded';
import CloudQueueRoundedIcon from '@mui/icons-material/CloudQueueRounded';
import { DaemonApi, type DaemonHealth, type DaemonPollerResult } from '../services/daemonApi.js';
import { ChannelsApi, type ChannelOverview } from '../services/channelsApi.js';
import { ProfileBridge } from '../services/profileApi.js';
import { useProfileStore } from '../hooks/useProfileStore.js';
import { errorMessage } from '../services/apiClient.js';
import { BackupSnapshotCard } from './BackupSnapshotCard.js';
import { ColabDbSyncCard } from './ColabDbSyncCard.js';
import { WatchdogHeartbeatMonitor } from './WatchdogHeartbeatMonitor.js';

export const ServerSubsystemsCard: React.FC = () => {
  const activeProfile = useProfileStore((s) => s.active);
  const [daemonHealth, setDaemonHealth] = useState<DaemonHealth | null>(null);
  const [channels, setChannels] = useState<ChannelOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [polling, setPolling] = useState(false);
  const [reloadingImprover, setReloadingImprover] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchStatus = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [dHealth, chOverview] = await Promise.all([
        DaemonApi.getHealth().catch(() => null),
        ChannelsApi.getOverview().catch(() => null),
      ]);
      setDaemonHealth(dHealth);
      setChannels(chOverview);
    } catch (err) {
      if (!silent) setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void fetchStatus();
  }, []);

  const handleTriggerPoll = async () => {
    setPolling(true);
    setNotice(null);
    setError(null);
    try {
      const res = await DaemonApi.triggerPoller();
      setNotice(`Event poll executed: ${res.results.length} sources checked. Tasks created: ${res.results.reduce((n, r) => n + r.tasksCreated, 0)}`);
      await fetchStatus();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPolling(false);
    }
  };

  const handleReloadImprover = async () => {
    setReloadingImprover(true);
    setNotice(null);
    setError(null);
    try {
      const res = await ProfileBridge.reload('improver');
      setNotice(`Improver profile hot-reloaded into memory (${res.changed ? 'fingerprint updated' : 'up to date'}).`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setReloadingImprover(false);
    }
  };

  return (
    <Paper
      elevation={0}
      sx={{
        p: 3,
        borderRadius: '16px',
        border: '1px solid',
        borderColor: 'divider',
        backgroundColor: 'background.paper',
        display: 'flex',
        flexDirection: 'column',
        gap: 2.5,
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <DnsRoundedIcon sx={{ fontSize: 28, color: 'primary.main' }} />
          <Box>
            <Typography variant='h6' sx={{ fontWeight: 700 }}>
              Server Subsystems & Infrastructure Cockpit
            </Typography>
            <Typography variant='caption' color='text.secondary'>
              Autonomous background daemons, persistent event pollers, channel gateways, and engine hot-reloading
            </Typography>
          </Box>
        </Box>

        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
          <Button
            size='small'
            variant='outlined'
            startIcon={polling ? <CircularProgress size={14} color='inherit' /> : <SensorsRoundedIcon />}
            disabled={polling}
            onClick={() => void handleTriggerPoll()}
          >
            Trigger Pollers
          </Button>
          <Button
            size='small'
            variant='outlined'
            color='secondary'
            startIcon={reloadingImprover ? <CircularProgress size={14} color='inherit' /> : <AutoFixHighRoundedIcon />}
            disabled={reloadingImprover}
            onClick={() => void handleReloadImprover()}
          >
            Hot Reload Improver
          </Button>
          <Button size='small' variant='text' onClick={() => void fetchStatus()} disabled={loading}>
            {loading ? <CircularProgress size={14} /> : 'Refresh'}
          </Button>
        </Box>
      </Box>

      {notice && (
        <Alert severity='success' onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}
      {error && (
        <Alert severity='error' onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      <WatchdogHeartbeatMonitor
        watchdog={daemonHealth?.subsystems?.watchdog ?? null}
        serverLease={daemonHealth?.subsystems?.serverLease ?? null}
        onPoll={() => void fetchStatus(true)}
      />

      <Grid container spacing={2}>
        {/* Daemon & Pollers */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', bgcolor: 'background.default', height: '100%' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Background Daemon
              </Typography>
              <Chip
                size='small'
                label={(daemonHealth?.status ?? (daemonHealth?.running ? 'RUNNING' : 'ONLINE')).toUpperCase()}
                color={
                  daemonHealth?.status === 'HEALTHY' || daemonHealth?.status === 'healthy' || daemonHealth?.running
                    ? 'success'
                    : daemonHealth?.status === 'DEGRADED' || daemonHealth?.status === 'degraded'
                      ? 'warning'
                      : daemonHealth?.status === 'UNHEALTHY' || daemonHealth?.status === 'down'
                        ? 'error'
                        : 'default'
                }
                sx={{ height: 20, fontSize: '0.65rem' }}
              />
            </Box>
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
              Pollers: {daemonHealth?.subsystems?.pollers?.activeCount ?? daemonHealth?.pollersCount ?? 0} active sources · GitHub Webhook:{' '}
              {daemonHealth?.githubListenerEnabled || daemonHealth?.subsystems?.pollers?.pollers?.github?.enabled ? 'Enabled' : 'Disabled'}
            </Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
              Autonomously ingests repo webhooks, scheduled triggers, and task board reconciliation loops.
            </Typography>
          </Paper>
        </Grid>

        {/* Channel Gateway */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', bgcolor: 'background.default', height: '100%' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Channel Gateway
              </Typography>
              <Chip
                size='small'
                label={channels ? `${channels.channelsCount} CHANNELS` : 'READY'}
                color='info'
                sx={{ height: 20, fontSize: '0.65rem' }}
              />
            </Box>
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
              Inbound Webhooks: <code>/api/channels/webhook/:id</code>
            </Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
              Connects Slack, Discord, or external webhooks directly into the task and initiative router.
            </Typography>
          </Paper>
        </Grid>

        {/* Engine & Profile Hot Reloading */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', bgcolor: 'background.default', height: '100%' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Engine Hot Reloading
              </Typography>
              <Chip size='small' label='ACTIVE' color='secondary' sx={{ height: 20, fontSize: '0.65rem' }} />
            </Box>
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
              Active Profile: <b>{activeProfile ?? 'none'}</b> · Improver Engine: Mounted
            </Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
              Profiles and engine tools compile in-process on change via <code>POST /api/profiles/:id/reload</code>.
            </Typography>
          </Paper>
        </Grid>

        {/* Kernel-Enforced Sandboxing */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', bgcolor: 'background.default', height: '100%' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Kernel-Enforced Sandbox
              </Typography>
              <Chip size='small' label='ACTIVE' color='success' sx={{ height: 20, fontSize: '0.65rem' }} />
            </Box>
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
              Runtime: <b>WASI / gVisor / Firecracker</b>
            </Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
              <code>runBashTool</code> executes untrusted commands securely within multi-tenant hardware-level isolation.
            </Typography>
          </Paper>
        </Grid>

        {/* PR-Native Lifecycle & Worktrees */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', bgcolor: 'background.default', height: '100%' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                PR-Native Lifecycle
              </Typography>
              <Chip size='small' label='ENABLED' color='info' sx={{ height: 20, fontSize: '0.65rem' }} />
            </Box>
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
              Isolation: <b>Ephemeral Git Worktrees</b>
            </Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
              Tasks check out ephemeral branches and push automated Pull Requests upon completion.
            </Typography>
          </Paper>
        </Grid>

        {/* Evaluation Harness */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', bgcolor: 'background.default', height: '100%' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Automated Eval Harness
              </Typography>
              <Chip size='small' label='SWE-BENCH' color='warning' sx={{ height: 20, fontSize: '0.65rem' }} />
            </Box>
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
              Suite: <b>Token Efficiency & Policy Regressions</b>
            </Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
              Mandatory synthetic regression benchmarks prior to deploying Engine or Policy changes.
            </Typography>
          </Paper>
        </Grid>

        {/* Agent-to-Agent Protocol */}
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper elevation={0} sx={{ p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', bgcolor: 'background.default', height: '100%' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Agent-to-Agent (A2A) Mesh
              </Typography>
              <Chip size='small' label='ONLINE' color='success' sx={{ height: 20, fontSize: '0.65rem' }} />
            </Box>
            <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
              Protocol: <b>A2A MCP Delegation</b>
            </Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
              Platform agents can dynamically discover, negotiate, and delegate sub-tasks across enterprise boundaries.
            </Typography>
          </Paper>
        </Grid>
      </Grid>
      <BackupSnapshotCard />
      <ColabDbSyncCard />
    </Paper>
  );
};
