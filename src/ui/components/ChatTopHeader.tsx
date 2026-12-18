import React, { useState } from 'react';
import {
  Box,
  Divider,
  IconButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Typography,
} from '@mui/material';
import MenuRoundedIcon from '@mui/icons-material/MenuRounded';
import MoreVertRoundedIcon from '@mui/icons-material/MoreVertRounded';
import AddCommentRoundedIcon from '@mui/icons-material/AddCommentRounded';
import MicRoundedIcon from '@mui/icons-material/MicRounded';
import RecordVoiceOverRoundedIcon from '@mui/icons-material/RecordVoiceOverRounded';
import AutoAwesomeRoundedIcon from '@mui/icons-material/AutoAwesomeRounded';
import TerminalRoundedIcon from '@mui/icons-material/TerminalRounded';
import ViewKanbanRoundedIcon from '@mui/icons-material/ViewKanbanRounded';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import GroupsRoundedIcon from '@mui/icons-material/GroupsRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import SchoolRoundedIcon from '@mui/icons-material/SchoolRounded';
import EventRepeatRoundedIcon from '@mui/icons-material/EventRepeatRounded';
import AutoFixHighRoundedIcon from '@mui/icons-material/AutoFixHighRounded';
import PolicyRoundedIcon from '@mui/icons-material/PolicyRounded';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import { AgentPipelinePath } from '../routes/path.js';

export interface ServerHealthSummary {
  ok: boolean;
  running: number;
  provider: string;
  model: string;
}

export interface ChatTopHeaderProps {
  /** Active session or mode title shown on the left. */
  title: string;
  /** Whether chat history sidebar/drawer is available. */
  showHistoryToggle?: boolean;
  onToggleHistory?: () => void;
  onNewChat?: () => void;
  voiceMode: 'vad' | 'ptt';
  onVoiceModeChange: (mode: 'vad' | 'ptt') => void;
  voiceActive?: boolean;
  onOpenVoiceOrb?: () => void;
  serverHealth?: ServerHealthSummary | null;
  logCount?: number;
  onOpenLogs?: () => void;
  githubAuthState?: 'disconnected' | 'pending_device' | 'authenticated' | 'error';
  githubLogin?: string;
  onOpenGithubAuth?: () => void;
  onNavigate?: (path: string) => void;
}

const WORKSPACE_DESTINATIONS = [
  { label: 'Board', path: AgentPipelinePath.board, icon: ViewKanbanRoundedIcon },
  { label: 'Studio', path: AgentPipelinePath.missionControl, icon: RocketLaunchRoundedIcon },
  { label: 'Roster', path: AgentPipelinePath.teamRoster, icon: GroupsRoundedIcon },
  { label: 'Profiles', path: AgentPipelinePath.profiles, icon: TuneRoundedIcon },
  { label: 'Teach', path: AgentPipelinePath.teach, icon: SchoolRoundedIcon },
  { label: 'Schedules', path: AgentPipelinePath.schedules, icon: EventRepeatRoundedIcon },
  { label: 'Improvements', path: AgentPipelinePath.improvements, icon: AutoFixHighRoundedIcon },
  { label: 'Governance', path: AgentPipelinePath.corporateGovernance, icon: PolicyRoundedIcon },
] as const;

export const TOP_HEADER_HEIGHT = 52;

/**
 * Decluttered 52dp top status header: active session/mode title on the left and a consolidated
 * overflow/settings menu on the right, maximizing vertical viewport space for conversation flow.
 */
export const ChatTopHeader: React.FC<ChatTopHeaderProps> = ({
  title,
  showHistoryToggle,
  onToggleHistory,
  onNewChat,
  voiceMode,
  onVoiceModeChange,
  voiceActive,
  onOpenVoiceOrb,
  serverHealth,
  logCount,
  onOpenLogs,
  githubAuthState,
  githubLogin,
  onOpenGithubAuth,
  onNavigate,
}) => {
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const menuOpen = Boolean(menuAnchor);

  const closeMenu = () => setMenuAnchor(null);

  return (
    <Box
      component='header'
      data-testid='chat-top-header'
      sx={{
        position: 'sticky',
        top: 0,
        zIndex: 1100,
        height: TOP_HEADER_HEIGHT,
        minHeight: TOP_HEADER_HEIGHT,
        px: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 1,
        backgroundColor: 'rgba(3, 7, 18, 0.86)',
        backdropFilter: 'blur(20px)',
        borderBottom: '1px solid',
        borderColor: 'divider',
        flexShrink: 0,
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, flexGrow: 1 }}>
        {showHistoryToggle && (
          <IconButton
            aria-label='Toggle conversations'
            onClick={onToggleHistory}
            sx={{ width: 44, height: 44, color: 'text.primary', flexShrink: 0 }}
          >
            <MenuRoundedIcon fontSize='small' />
          </IconButton>
        )}
        <Typography
          variant='subtitle1'
          component='h1'
          noWrap
          sx={{
            fontWeight: 700,
            letterSpacing: '-0.015em',
            pl: showHistoryToggle ? 0.25 : 1,
            color: 'text.primary',
            minWidth: 0,
          }}
        >
          {title}
        </Typography>
      </Box>

      <IconButton
        aria-label='Session menu and settings'
        aria-haspopup='menu'
        aria-expanded={menuOpen ? 'true' : undefined}
        onClick={(e) => setMenuAnchor(e.currentTarget)}
        sx={{ width: 44, height: 44, color: 'text.primary', flexShrink: 0 }}
      >
        <MoreVertRoundedIcon fontSize='small' />
      </IconButton>

      <Menu
        anchorEl={menuAnchor}
        open={menuOpen}
        onClose={closeMenu}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: {
            sx: {
              minWidth: 248,
              mt: 0.5,
              borderRadius: 3,
              backgroundColor: '#0f172a',
              border: '1px solid rgba(255, 255, 255, 0.12)',
            },
          },
        }}
      >
        {onNewChat && (
          <MenuItem
            onClick={() => {
              closeMenu();
              onNewChat();
            }}
          >
            <ListItemIcon>
              <AddCommentRoundedIcon fontSize='small' />
            </ListItemIcon>
            <ListItemText primary='New chat' />
          </MenuItem>
        )}

        <Divider sx={{ my: 0.5 }} />
        <Typography variant='overline' sx={{ px: 2, py: 0.5, display: 'block', color: 'text.secondary', lineHeight: 1.5 }}>
          Voice Input
        </Typography>
        <MenuItem
          onClick={() => {
            onVoiceModeChange('vad');
            closeMenu();
          }}
        >
          <ListItemIcon>
            <RecordVoiceOverRoundedIcon fontSize='small' />
          </ListItemIcon>
          <ListItemText primary='Hands-free (auto-detect)' />
          {voiceMode === 'vad' && <CheckRoundedIcon fontSize='small' color='primary' />}
        </MenuItem>
        <MenuItem
          onClick={() => {
            onVoiceModeChange('ptt');
            closeMenu();
          }}
        >
          <ListItemIcon>
            <MicRoundedIcon fontSize='small' />
          </ListItemIcon>
          <ListItemText primary='Push to talk' />
          {voiceMode === 'ptt' && <CheckRoundedIcon fontSize='small' color='primary' />}
        </MenuItem>
        {voiceActive && onOpenVoiceOrb && (
          <MenuItem
            onClick={() => {
              closeMenu();
              onOpenVoiceOrb();
            }}
          >
            <ListItemIcon>
              <AutoAwesomeRoundedIcon fontSize='small' color='primary' />
            </ListItemIcon>
            <ListItemText primary='Open full-screen voice orb' />
          </MenuItem>
        )}

        {(serverHealth !== undefined || onOpenLogs) && <Divider sx={{ my: 0.5 }} />}
        {serverHealth !== undefined && (
          <Box sx={{ px: 2, py: 0.75, display: 'flex', alignItems: 'center', gap: 1 }}>
            <Box
              sx={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                flexShrink: 0,
                backgroundColor: serverHealth?.ok ? '#10B981' : '#F43F5E',
                boxShadow: serverHealth?.ok ? '0 0 8px #10B981' : '0 0 8px #F43F5E',
              }}
            />
            <Typography variant='caption' color='text.secondary' noWrap>
              {serverHealth?.ok ? `${serverHealth.model} (${serverHealth.provider})` : 'Backend offline'}
            </Typography>
          </Box>
        )}
        {onOpenLogs && (
          <MenuItem
            onClick={() => {
              closeMenu();
              onOpenLogs();
            }}
          >
            <ListItemIcon>
              <TerminalRoundedIcon fontSize='small' />
            </ListItemIcon>
            <ListItemText primary={`Live logs${typeof logCount === 'number' ? ` (${logCount})` : ''}`} />
          </MenuItem>
        )}
        {onOpenGithubAuth && (
          <MenuItem
            onClick={() => {
              closeMenu();
              onOpenGithubAuth();
            }}
          >
            <ListItemIcon>
              <VerifiedUserRoundedIcon
                fontSize='small'
                color={
                  githubAuthState === 'authenticated'
                    ? 'success'
                    : githubAuthState === 'pending_device'
                      ? 'warning'
                      : 'inherit'
                }
              />
            </ListItemIcon>
            <ListItemText
              primary='GitHub Auth'
              secondary={
                githubAuthState === 'authenticated'
                  ? githubLogin
                    ? `Connected (@${githubLogin})`
                    : 'Connected'
                  : githubAuthState === 'pending_device'
                    ? 'Waiting for approval'
                    : 'Not connected'
              }
            />
          </MenuItem>
        )}

        {onNavigate && (
          <>
            <Divider sx={{ my: 0.5 }} />
            <Typography variant='overline' sx={{ px: 2, py: 0.5, display: 'block', color: 'text.secondary', lineHeight: 1.5 }}>
              Workspace
            </Typography>
            {WORKSPACE_DESTINATIONS.map(({ label, path, icon: Icon }) => (
              <MenuItem
                key={path}
                onClick={() => {
                  closeMenu();
                  onNavigate(path);
                }}
              >
                <ListItemIcon>
                  <Icon fontSize='small' />
                </ListItemIcon>
                <ListItemText primary={label} />
              </MenuItem>
            ))}
          </>
        )}
      </Menu>
    </Box>
  );
};
