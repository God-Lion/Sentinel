import React from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  List,
  ListItemButton,
  ListItemText,
  Paper,
  Tab,
  Tabs,
  Tooltip,
  Typography,
} from '@mui/material';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import FactCheckRoundedIcon from '@mui/icons-material/FactCheckRounded';
import PlayCircleOutlineRoundedIcon from '@mui/icons-material/PlayCircleOutlineRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { dirtyPaths, useProfileEditorStore } from '../hooks/useProfileEditorStore.js';
import { describeProfile, useProfileStore } from '../hooks/useProfileStore.js';
import { ProfileBridge } from '../services/profileApi.js';
import { ProfileEditor } from '../services/profileEditor.js';
import { AgentsPanel } from '../components/studio/AgentsPanel.js';
import { CheckPanel } from '../components/studio/CheckPanel.js';
import { NewProfileDialog } from '../components/studio/NewProfileDialog.js';
import { SettingsPanel } from '../components/studio/SettingsPanel.js';
import { WorkflowsPanel } from '../components/studio/WorkflowsPanel.js';
import { PersonasPanel } from '../components/studio/PersonasPanel.js';

const UNSAVED_PROMPT = 'You have unsaved changes in this profile. Leave without saving them?';

/**
 * The Profile Studio: pick a profile, read or change its agents, workflows and settings, check that it builds, and make
 * new profiles from existing ones. Built-in profiles are read-only; copy one to change it.
 */
export const ProfileStudioScreen: React.FC = () => {
  const overview = useProfileStore((s) => s.overview);
  const profilesStatus = useProfileStore((s) => s.status);
  const active = useProfileStore((s) => s.active);
  const running = useAgentPipelineStore((s) => s.executionState === 'running');

  const { profileId, builtin, status, error, notice } = useProfileEditorStore();
  const unsaved = useProfileEditorStore((s) => dirtyPaths(s).length);
  const [tab, setTab] = React.useState(1);
  const [dialog, setDialog] = React.useState<{ open: boolean; from?: string }>({ open: false });

  React.useEffect(() => {
    void ProfileEditor.loadMeta();
    void ProfileBridge.loadProfiles();
  }, []);

  // A reload or a closed tab would lose the edits that are not saved
  React.useEffect(() => {
    if (unsaved === 0) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  const confirmLeave = () => unsaved === 0 || window.confirm(UNSAVED_PROMPT);
  const pick = (id: string) => {
    if (id === profileId || !confirmLeave()) return;
    void ProfileEditor.open(id);
  };

  const listing = overview?.profiles.find((p) => p.id === profileId);
  const inUse = profileId !== null && profileId === active;
  const profiles = overview?.profiles ?? [];

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 2, flexWrap: 'wrap' }}>
        <Box>
          <Typography variant='h4'>Profiles</Typography>
          <Typography color='text.secondary'>A profile is a team and how it works: its agents, its workflows, its personas and its settings. Switch between them in the app bar; make your own here.</Typography>
        </Box>
        <Button variant='contained' startIcon={<AddRoundedIcon />} onClick={() => setDialog({ open: true })} disabled={profiles.length === 0}>
          New profile
        </Button>
      </Box>

      {profilesStatus === 'error' && profiles.length === 0 && (
        <Alert severity='warning' action={<Button color='inherit' size='small' onClick={() => void ProfileBridge.loadProfiles()}>Try again</Button>}>
          The profiles could not be loaded from the backend. Start it with &quot;pnpm start&quot;.
        </Alert>
      )}
      {profilesStatus === 'ready' && !overview && <Alert severity='info'>This backend does not manage profiles, so there is nothing to edit here.</Alert>}

      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '280px 1fr' }, gap: 2.5, alignItems: 'start' }}>
        <Paper elevation={0} sx={{ p: 1, borderRadius: '16px' }}>
          <List aria-label='Profiles' dense>
            {profiles.map((p) => {
              const { problem, caption } = describeProfile(p);
              return (
                <ListItemButton key={p.id} selected={p.id === profileId} onClick={() => pick(p.id)} sx={{ borderRadius: 2, alignItems: 'flex-start' }}>
                  <ListItemText
                    primary={
                      <Box sx={{ display: 'flex', gap: 0.75, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span>{p.name}</span>
                        {p.id === active && <Chip size='small' color='success' label='in use' sx={{ height: 18, fontSize: '0.65rem' }} />}
                        {p.builtin && <Chip size='small' label='built-in' sx={{ height: 18, fontSize: '0.65rem' }} />}
                        {problem && <Chip size='small' color='warning' label='problem' sx={{ height: 18, fontSize: '0.65rem' }} />}
                      </Box>
                    }
                    secondary={problem ? caption : p.extends ? `Based on ${p.extends}` : p.description}
                    slotProps={{ secondary: { noWrap: !problem, sx: { color: problem ? 'warning.light' : 'text.secondary' } } }}
                  />
                </ListItemButton>
              );
            })}
          </List>
        </Paper>

        <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          {!profileId && profiles.length > 0 && status !== 'loading' && (
            <Paper elevation={0} sx={{ p: 4, borderRadius: '16px', textAlign: 'center' }}>
              <Typography color='text.secondary'>Pick a profile to read or change it, or make a new one from an existing profile.</Typography>
            </Paper>
          )}
          {status === 'loading' && !listing && <CircularProgress size={28} aria-label='Loading the profile' />}

          {profileId && (
            <>
              <Paper elevation={0} sx={{ p: 2, borderRadius: '16px', display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
                  <Typography variant='h5' sx={{ flexGrow: 1, minWidth: 0 }}>{listing?.name ?? profileId}</Typography>
                  {builtin && <Chip size='small' label='built-in, read-only' />}
                  {inUse && <Chip size='small' color='success' label='in use' />}
                  {unsaved > 0 && <Chip size='small' color='warning' label={`${unsaved} unsaved`} />}
                </Box>
                <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                  <Button size='small' variant='outlined' startIcon={<FactCheckRoundedIcon />} disabled={status !== 'idle'} onClick={() => void ProfileEditor.check()}>
                    Check{unsaved > 0 ? ' with my changes' : ''}
                  </Button>
                  <Button
                    size='small'
                    variant='outlined'
                    startIcon={<SyncRoundedIcon />}
                    disabled={status !== 'idle'}
                    onClick={async () => {
                      if (unsaved > 0 && !window.confirm('You have unsaved changes in this profile. Reloading from disk will discard unsaved in-memory edits. Continue?')) {
                        return;
                      }
                      try {
                        const res = await ProfileBridge.reload(profileId);
                        useProfileEditorStore.getState().patch({
                          notice: `Profile "${listing?.name ?? profileId}" hot-reloaded from disk (${res.changed ? 'fingerprint updated' : 'no changes'}).`,
                          error: null,
                        });
                        await ProfileEditor.open(profileId);
                      } catch (err: any) {
                        useProfileEditorStore.getState().patch({ error: err?.message ?? String(err) });
                      }
                    }}
                  >
                    Reload from disk
                  </Button>
                  <Tooltip title={running ? 'A run is executing. Switch when it finishes.' : inUse ? 'The Studio already uses this profile' : ''}>
                    <span>
                      <Button size='small' variant='outlined' startIcon={<PlayCircleOutlineRoundedIcon />} disabled={inUse || running || (!!listing && !describeProfile(listing).selectable)} onClick={() => void ProfileBridge.select(profileId)}>
                        Use this profile
                      </Button>
                    </span>
                  </Tooltip>
                  <Button size='small' startIcon={<ContentCopyRoundedIcon />} onClick={() => setDialog({ open: true, from: profileId })}>
                    {builtin ? 'Make a copy to change' : 'Make a copy'}
                  </Button>
                  {!builtin && (
                    <Button
                      size='small'
                      color='error'
                      startIcon={<DeleteOutlineRoundedIcon />}
                      disabled={status !== 'idle'}
                      onClick={() => {
                        if (window.confirm(`Delete the profile "${listing?.name ?? profileId}"? Its folder and everything in it is removed. Runs already started keep going.`)) void ProfileEditor.remove(profileId);
                      }}
                    >
                      Delete profile
                    </Button>
                  )}
                </Box>
                <CheckPanel />
              </Paper>

              {builtin && (
                <Alert severity='info'>
                  Built-in profiles are part of the program and cannot be changed. <b>Make a copy</b> to change one: extend it to keep following the original, or copy it to stand on your own.
                </Alert>
              )}
              {error && <Alert severity='error' onClose={() => useProfileEditorStore.getState().patch({ error: null })}>{error}</Alert>}
              {notice && !error && <Alert severity='success' onClose={() => useProfileEditorStore.getState().patch({ notice: null })}>{notice}</Alert>}

              <Tabs value={tab} onChange={(_e, value) => setTab(value)} aria-label='Parts of the profile'>
                <Tab label='Settings' />
                <Tab label='Agents' />
                <Tab label='Workflows' />
                <Tab label='Personas' />
              </Tabs>
              {tab === 0 && <SettingsPanel />}
              {tab === 1 && <AgentsPanel />}
              {tab === 2 && <WorkflowsPanel />}
              {tab === 3 && <PersonasPanel />}
            </>
          )}
        </Box>
      </Box>

      <NewProfileDialog open={dialog.open} from={dialog.from} onClose={() => setDialog({ open: false })} />
    </Box>
  );
};

export default ProfileStudioScreen;
