import React from 'react';
import { Box, Chip, Divider, ListItemIcon, ListItemText, Menu, MenuItem, Tooltip, Typography } from '@mui/material';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import ErrorOutlineRoundedIcon from '@mui/icons-material/ErrorOutlineRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import GroupsRoundedIcon from '@mui/icons-material/GroupsRounded';
import HubRoundedIcon from '@mui/icons-material/HubRounded';
import AutoFixHighRoundedIcon from '@mui/icons-material/AutoFixHighRounded';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import ShieldRoundedIcon from '@mui/icons-material/ShieldRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import type { ProfileListing } from '../../core/server/app_directory.js';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { describeProfile, useProfileStore } from '../hooks/useProfileStore.js';
import { ProfileBridge } from '../services/profileApi.js';

/** The icon names a profile's `ui.icon` may use; anything else gets the generic one. */
const ICONS: Record<string, React.ElementType> = {
  shield: ShieldRoundedIcon,
  rocket: RocketLaunchRoundedIcon,
  groups: GroupsRoundedIcon,
  hub: HubRoundedIcon,
};
const iconOf = (profile?: ProfileListing): React.ElementType => ICONS[profile?.ui?.icon ?? ''] ?? HubRoundedIcon;

/**
 * Switches the team the Studio works with. The profiles come from the backend (`GET /api/profiles`), so one created on
 * disk shows up here, with the reason when it cannot be used. Switching reloads the roster and the pipeline for the
 * chosen profile; it is held back while a run is executing, since that run is drawing the pipeline view.
 */
export const ProfilePicker: React.FC = () => {
  const overview = useProfileStore((s) => s.overview);
  const active = useProfileStore((s) => s.active);
  const status = useProfileStore((s) => s.status);
  const error = useProfileStore((s) => s.error);
  const running = useAgentPipelineStore((s) => s.executionState === 'running');
  const [anchor, setAnchor] = React.useState<HTMLElement | null>(null);

  // A backend without profiles has nothing to pick
  if (!overview || overview.profiles.length === 0) return null;

  const current = overview.profiles.find((p) => p.id === active);
  const close = () => setAnchor(null);
  // Amber only when the profile in use has a problem; the others are flagged in the menu itself
  const hasProblem = current?.status === 'error';

  return (
    <>
      <Tooltip title={running ? 'A run is executing. Switch profile when it finishes.' : 'Switch the team and workflow the Studio uses'}>
        <span>
          <Chip
            icon={React.createElement(iconOf(current), { sx: { fontSize: 16 } })}
            label={
              <Box sx={{ display: 'flex', alignItems: 'center' }}>
                <Box sx={{ display: { xs: 'none', sm: 'inline' } }}>{current?.name ?? active ?? 'Profile'}</Box>
                <ExpandMoreRoundedIcon sx={{ fontSize: 16, ml: 0.25 }} />
              </Box>
            }
            size='small'
            disabled={running}
            onClick={(event) => setAnchor(event.currentTarget)}
            aria-label={`Profile: ${current?.name ?? 'none'}. Switch profile`}
            aria-haspopup='menu'
            aria-expanded={anchor ? true : undefined}
            color={hasProblem ? 'warning' : 'primary'}
            variant='outlined'
            sx={{ fontWeight: 700, cursor: 'pointer', '& .MuiChip-label': { px: { xs: 0, sm: 1 } } }}
          />
        </span>
      </Tooltip>
      <Menu anchorEl={anchor} open={!!anchor} onClose={close} slotProps={{ paper: { sx: { minWidth: 300, maxWidth: 420 } } }}>
        {overview.profiles.map((profile) => {
          const { selectable, caption, problem } = describeProfile(profile);
          const Icon = iconOf(profile);
          return (
            <MenuItem
              key={profile.id}
              selected={profile.id === active}
              disabled={!selectable}
              onClick={() => {
                close();
                void ProfileBridge.select(profile.id);
              }}
              sx={{ alignItems: 'flex-start', whiteSpace: 'normal' }}
            >
              <ListItemIcon sx={{ mt: 0.5 }}>{profile.id === active ? <CheckRoundedIcon fontSize='small' /> : <Icon fontSize='small' />}</ListItemIcon>
              <ListItemText
                primary={
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                    <span>{profile.name}</span>
                    {profile.builtin && <Chip label='built-in' size='small' sx={{ height: 18, fontSize: '0.65rem' }} />}
                    {profile.runs > 0 && <Chip label={`${profile.runs} run${profile.runs === 1 ? '' : 's'}`} size='small' color='info' sx={{ height: 18, fontSize: '0.65rem' }} />}
                    {problem && <ErrorOutlineRoundedIcon fontSize='small' color='warning' aria-label='Has a problem' />}
                  </Box>
                }
                secondary={caption}
                slotProps={{ secondary: { sx: { color: problem ? 'warning.light' : 'text.secondary', wordBreak: 'break-word' } } }}
              />
            </MenuItem>
          );
        })}
        {overview.problems.length > 0 && <Divider />}
        {overview.problems.map((p) => (
          <Box key={p.folder} sx={{ px: 2, py: 0.75, maxWidth: 400 }}>
            <Typography variant='caption' color='warning.light' sx={{ display: 'block', wordBreak: 'break-word' }}>
              Not a usable profile: {p.folder.split(/[/\\]/).filter(Boolean).pop()} ({p.error})
            </Typography>
          </Box>
        ))}
        <Divider />
        {active && (
          <MenuItem
            onClick={() => {
              close();
              void ProfileBridge.reload(active);
            }}
          >
            <ListItemIcon>
              <SyncRoundedIcon fontSize='small' />
            </ListItemIcon>
            <ListItemText primary={`Hot reload "${current?.name ?? active}"`} secondary='Recompile active profile from disk' />
          </MenuItem>
        )}
        {overview.profiles.some((p) => p.id === 'improver') && active !== 'improver' && (
          <MenuItem
            onClick={() => {
              close();
              void ProfileBridge.reload('improver');
            }}
          >
            <ListItemIcon>
              <AutoFixHighRoundedIcon fontSize='small' color='secondary' />
            </ListItemIcon>
            <ListItemText primary='Hot reload Improver profile' secondary='Recompile self-improvement agent team' />
          </MenuItem>
        )}
        <MenuItem
          onClick={() => {
            close();
            void ProfileBridge.loadProfiles();
          }}
        >
          <ListItemIcon>
            <RefreshRoundedIcon fontSize='small' />
          </ListItemIcon>
          <ListItemText primary='Refresh profiles list' secondary={status === 'error' && error ? error : undefined} />
        </MenuItem>
      </Menu>
    </>
  );
};
