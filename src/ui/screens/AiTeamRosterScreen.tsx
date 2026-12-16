import { stripMarkdown } from '../utils/markdown.js';
import React, { useEffect, useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Chip from '@mui/material/Chip';
import Grid from '@mui/material/Grid';
import Button from '@mui/material/Button';
import Alert from '@mui/material/Alert';
import CircularProgress from '@mui/material/CircularProgress';
import TextField from '@mui/material/TextField';
import InputAdornment from '@mui/material/InputAdornment';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import GroupsRoundedIcon from '@mui/icons-material/GroupsRounded';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import TouchAppRoundedIcon from '@mui/icons-material/TouchAppRounded';
import HubRoundedIcon from '@mui/icons-material/HubRounded';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AgentPipelinePath } from '../routes/path.js';
import type { StudioAgentProfile } from '../data/studioRoster.js';
import { AgentPipelineBridge } from '../services/agentPipelineBridge.js';
import { useRoster } from '../hooks/useRoster.js';
import { useAgentPipelineStore, type AgentRunState } from '../hooks/useAgentPipelineStore.js';
import { StatusIcon, STATUS_META, type ActivityStatus } from '../components/StatusBits.js';
import { DelegationPanel } from '../components/DelegationPanel.js';

export type { StudioAgentProfile } from '../data/studioRoster.js';

const ALL_TIERS = 'All';

const statusOf = (agent: StudioAgentProfile, run: AgentRunState | undefined, pipelineRunning: boolean): ActivityStatus => {
  if (run) return run.status;
  return pipelineRunning && agent.stepId ? 'queued' : 'idle';
};

export const AiTeamRosterScreen: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const agentRuns = useAgentPipelineStore((s) => s.agentRuns);
  const executionState = useAgentPipelineStore((s) => s.executionState);
  const activeInitiative = useAgentPipelineStore((s) => s.activeInitiative);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  const catalogStatus = useAgentPipelineStore((s) => s.catalogStatus);
  const catalogError = useAgentPipelineStore((s) => s.catalogError);
  const roster = useRoster();
  // Groups come from the roster, in the order work flows through the pipeline
  const tiers = useMemo(() => [ALL_TIERS, ...new Set(roster.map((a) => a.tier))], [roster]);
  const [selectedTier, setSelectedTier] = useState<string>(ALL_TIERS);
  const [searchQuery, setSearchQuery] = useState('');

  // Deep link from the command palette (`?agent=<runtime name>`): open that agent once the roster has loaded
  const requestedAgent = searchParams.get('agent');
  useEffect(() => {
    if (!requestedAgent || roster.length === 0) return;
    if (roster.some((a) => a.id === requestedAgent)) openInspector({ kind: 'agent', id: requestedAgent });
    setSearchParams((prev) => { prev.delete('agent'); return prev; }, { replace: true });
  }, [requestedAgent, roster, openInspector, setSearchParams]);

  const pipelineRunning = executionState === 'running';
  const query = searchQuery.toLowerCase();

  const filteredAgents = roster.filter((agent) => {
    const matchesTier = selectedTier === ALL_TIERS || agent.tier === selectedTier;
    const matchesQuery =
      agent.name.toLowerCase().includes(query) ||
      agent.role.toLowerCase().includes(query) ||
      agent.description.toLowerCase().includes(query) ||
      agent.assignedTools.some((t) => t.toLowerCase().includes(query));
    return matchesTier && matchesQuery;
  });

  const [delegationOpen, setDelegationOpen] = useState(false);

  const workingCount = roster.filter((a) => agentRuns[a.id]?.status === 'running').length;

  return (
    <Box sx={{ py: { xs: 1, md: 2 }, display: 'flex', flexDirection: 'column', gap: 3 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
            <GroupsRoundedIcon sx={{ fontSize: 34, color: 'primary.main' }} />
            <Typography variant='h4' component='h1' sx={{ fontSize: { xs: '1.6rem', md: '2.1rem' } }}>
              AI Team Roster
            </Typography>
            <Chip label={`${roster.length} agents`} color='primary' size='small' sx={{ fontWeight: 700, borderRadius: '6px' }} />
            {workingCount > 0 && <Chip label={`${workingCount} working now`} color='success' size='small' sx={{ fontWeight: 700, borderRadius: '6px' }} />}
          </Box>
          <Typography color='text.secondary' sx={{ mt: 0.5 }}>
            Click any agent to see what it is doing right now, what it produced and which tools it used.
          </Typography>
        </Box>

        <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', flexWrap: 'wrap' }}>
          <Button variant='outlined' startIcon={<HubRoundedIcon />} onClick={() => setDelegationOpen(true)}>
            Peer Delegation
          </Button>
          <Button variant='contained' startIcon={<RocketLaunchRoundedIcon />} onClick={() => navigate(AgentPipelinePath.board)}>
            Give the team a task
          </Button>
        </Box>
      </Box>

      {pipelineRunning && (
        <Paper elevation={0} sx={{ p: 2, px: 2.5, borderRadius: '16px', display: 'flex', alignItems: 'center', gap: 1.5, borderColor: 'primary.main' }}>
          <StatusIcon status='running' />
          <Typography variant='body2'>
            The team is working on <b>{activeInitiative?.title ?? 'a task'}</b>.
          </Typography>
        </Paper>
      )}

      <Paper elevation={0} sx={{ p: 2, borderRadius: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          {tiers.map((tier) => (
            <Chip
              key={tier}
              label={tier}
              clickable
              onClick={() => setSelectedTier(tier)}
              color={selectedTier === tier ? 'primary' : 'default'}
              variant={selectedTier === tier ? 'filled' : 'outlined'}
              sx={{ fontWeight: 600, fontSize: '0.8rem' }}
            />
          ))}
        </Box>
        <TextField
          size='small'
          placeholder='Search agents, roles, tools...'
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position='start'>
                  <SearchRoundedIcon sx={{ color: 'text.secondary', fontSize: 20 }} />
                </InputAdornment>
              ),
            },
          }}
          sx={{ width: { xs: '100%', sm: 280 } }}
        />
      </Paper>

      {roster.length === 0 && catalogStatus === 'loading' && (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
          <CircularProgress size={28} aria-label='Loading the team' />
        </Box>
      )}

      {roster.length === 0 && catalogStatus !== 'loading' && (
        <Alert
          severity={catalogStatus === 'error' ? 'warning' : 'info'}
          action={
            <Button color='inherit' size='small' onClick={() => void AgentPipelineBridge.loadCatalog(true)}>
              Try again
            </Button>
          }
        >
          {catalogStatus === 'error'
            ? `The team could not be loaded from the backend: ${catalogError}`
            : 'The team is read from the backend. Start it with "pnpm start" and it will appear here.'}
        </Alert>
      )}

      {roster.length > 0 && filteredAgents.length === 0 && (
        <Typography color='text.secondary' sx={{ textAlign: 'center', py: 4 }}>
          No agents match &ldquo;{searchQuery}&rdquo;.
        </Typography>
      )}

      <Grid container spacing={2.5}>
        {filteredAgents.map((agent) => {
          const run = agentRuns[agent.id];
          const status = statusOf(agent, run, pipelineRunning);
          const meta = STATUS_META[status];
          const lastTool = run?.toolCalls[run.toolCalls.length - 1];
          const open = () => openInspector({ kind: 'agent', id: agent.id });
          return (
            <Grid key={agent.id} size={{ xs: 12, md: 6, lg: 4 }}>
              <Paper
                elevation={0}
                role='button'
                tabIndex={0}
                aria-label={`See what ${agent.name} is doing`}
                onClick={open}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    open();
                  }
                }}
                sx={{
                  p: 2.5,
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  borderRadius: '16px',
                  cursor: 'pointer',
                  borderColor: status === 'running' ? agent.accentColor : 'divider',
                  boxShadow: status === 'running' ? `0 0 0 1px ${agent.accentColor}, 0 8px 24px -6px ${agent.accentColor}55` : undefined,
                  transition: 'transform 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease',
                  '&:hover': { transform: 'translateY(-3px)', borderColor: agent.accentColor, boxShadow: `0 8px 24px -6px ${agent.accentColor}40` },
                }}
              >
                <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1, mb: 1.5 }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
                    <Box sx={{ width: 44, height: 44, flexShrink: 0, borderRadius: '12px', backgroundColor: `${agent.accentColor}18`, color: agent.accentColor, display: 'flex', alignItems: 'center', justifyContent: 'center', border: `1px solid ${agent.accentColor}40` }}>
                      {agent.icon}
                    </Box>
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant='subtitle1' sx={{ fontWeight: 800, lineHeight: 1.2 }}>
                        {agent.name}
                      </Typography>
                      <Typography variant='caption' sx={{ color: 'text.secondary', fontWeight: 600 }}>
                        {agent.role}
                      </Typography>
                    </Box>
                  </Box>
                  <Chip
                    icon={<StatusIcon status={status} size={14} />}
                    label={status === 'idle' ? 'Standby' : meta.label}
                    color={status === 'idle' ? 'default' : meta.color}
                    variant={status === 'idle' ? 'outlined' : 'filled'}
                    size='small'
                    sx={{ flexShrink: 0, fontSize: '0.68rem', height: 22 }}
                  />
                </Box>

                <Box sx={{ display: 'flex', gap: 0.75, mb: 1.5, flexWrap: 'wrap' }}>
                  <Chip label={agent.tier} size='small' variant='outlined' sx={{ fontSize: '0.7rem', fontWeight: 600 }} />
                  <Chip label={agent.model} size='small' sx={{ fontSize: '0.7rem', fontFamily: 'monospace', fontWeight: 600, backgroundColor: 'rgba(99, 102, 241, 0.12)', color: 'primary.light' }} />
                </Box>

                <Typography variant='body2' color='text.secondary' sx={{ mb: 2, flexGrow: 1, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {agent.description}
                </Typography>

                {/* Live line: the last thing this agent did in the current run */}
                <Box sx={{ p: 1.25, borderRadius: '8px', backgroundColor: 'rgba(0, 0, 0, 0.25)', border: '1px solid rgba(255, 255, 255, 0.05)', minHeight: 54 }}>
                  <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary', textTransform: 'uppercase', display: 'block' }}>
                    {status === 'running' ? 'Doing now' : run ? 'Last result' : 'Activity'}
                  </Typography>
                  <Typography variant='caption' sx={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', fontFamily: status === 'running' && lastTool ? 'monospace' : undefined }}>
                    {status === 'running' && lastTool
                      ? `calling ${lastTool.tool}(${lastTool.args})`
                      : (run?.summary && stripMarkdown(run.summary)) || (status === 'queued' ? 'Waiting for its turn.' : 'Not called in the current run.')}
                  </Typography>
                </Box>

                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mt: 1.5, color: 'text.disabled' }}>
                  <TouchAppRoundedIcon sx={{ fontSize: 14 }} />
                  <Typography variant='caption'>Click for live details, output and directives</Typography>
                </Box>
              </Paper>
            </Grid>
          );
        })}
      </Grid>
      <DelegationPanel open={delegationOpen} onClose={() => setDelegationOpen(false)} agents={roster} />
    </Box>
  );
};

export default AiTeamRosterScreen;
