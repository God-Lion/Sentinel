import React from 'react';
import {
  Routes,
  Route,
  Navigate,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import {
  ThemeProvider,
  createTheme,
  CssBaseline,
  Box,
  AppBar,
  Toolbar,
  Typography,
  Tabs,
  Tab,
  Chip,
  IconButton,
  Tooltip,
  Container,
  Drawer,
} from '@mui/material';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import PaletteRoundedIcon from '@mui/icons-material/PaletteRounded';
import ShieldRoundedIcon from '@mui/icons-material/ShieldRounded';
import HubRoundedIcon from '@mui/icons-material/HubRounded';
import TerminalRoundedIcon from '@mui/icons-material/TerminalRounded';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import GroupsRoundedIcon from '@mui/icons-material/GroupsRounded';
import PolicyRoundedIcon from '@mui/icons-material/PolicyRounded';
import FolderOpenRoundedIcon from '@mui/icons-material/FolderOpenRounded';
import PsychologyRoundedIcon from '@mui/icons-material/PsychologyRounded';
import SchemaRoundedIcon from '@mui/icons-material/SchemaRounded';
import ViewKanbanRoundedIcon from '@mui/icons-material/ViewKanbanRounded';
import GavelRoundedIcon from '@mui/icons-material/GavelRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import EventRepeatRoundedIcon from '@mui/icons-material/EventRepeatRounded';
import AutoFixHighRoundedIcon from '@mui/icons-material/AutoFixHighRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import SchoolRoundedIcon from '@mui/icons-material/SchoolRounded';
import SmartToyRoundedIcon from '@mui/icons-material/SmartToyRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';

import { BoardScreen } from './screens/BoardScreen.js';
import { MissionControlScreen } from './screens/MissionControlScreen.js';
import { AiTeamRosterScreen } from './screens/AiTeamRosterScreen.js';
import { ProfileStudioScreen } from './screens/ProfileStudioScreen.js';
import { TeachScreen } from './screens/TeachScreen.js';
import { SchedulesScreen } from './screens/SchedulesScreen.js';
import { ImprovementsScreen } from './screens/ImprovementsScreen.js';
import { CorporateGovernanceScreen } from './screens/CorporateGovernanceScreen.js';
import { ChatScreen } from './screens/ChatScreen.js';
import { AgentPipelinePath } from './routes/path.js';
import { useAgentPipelineStore } from './hooks/useAgentPipelineStore.js';
import { useActiveRunIndicator } from './hooks/useActiveRunIndicator.js';
import { useGithubAuth } from './hooks/useGithubAuth.js';
import { fmtMs } from './components/StatusBits.js';
import { AgentPipelineBridge } from './services/agentPipelineBridge.js';
import { InspectorDrawer } from './components/InspectorDrawer.js';
import { TaskOverlays } from './components/TaskOverlays.js';
import { SanitizedLogViewer } from './components/SanitizedLogViewer.js';
import { GithubAuthModal } from './components/GithubAuthModal.js';
import { ProfilePicker } from './components/ProfilePicker.js';
import { ProfileBridge } from './services/profileApi.js';
import { PreferencesBridge } from './services/preferencesApi.js';

// Enterprise Dark Glass Theme
const enterpriseTheme = createTheme({
  palette: {
    mode: 'dark',
    background: {
      default: '#030712',
      paper: 'rgba(17, 24, 39, 0.65)',
    },
    primary: {
      main: '#818cf8',
      light: '#a5b4fc',
      dark: '#4f46e5',
    },
    secondary: {
      main: '#f472b6',
      light: '#f9a8d4',
      dark: '#db2777',
    },
    success: {
      main: '#10b981',
      light: '#34d399',
      dark: '#059669',
    },
    warning: {
      main: '#f59e0b',
      light: '#fbbf24',
      dark: '#d97706',
    },
    error: {
      main: '#f43f5e',
      light: '#fb7185',
      dark: '#e11d48',
    },
    info: {
      main: '#0ea5e9',
      light: '#38bdf8',
      dark: '#0284c7',
    },
    divider: 'rgba(255, 255, 255, 0.12)',
    text: {
      primary: '#f8fafc',
      secondary: '#94a3b8',
      // Explicit (not MUI's alpha default) so captions/icons stay >= 4.5:1 on cards and column tracks.
      disabled: '#8b9ab0',
    },
  },
  typography: {
    fontFamily: ['"Outfit"', '"Inter"', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'sans-serif'].join(','),
    h4: {
      fontWeight: 800,
      letterSpacing: '-0.03em',
    },
    h6: {
      fontWeight: 700,
      letterSpacing: '-0.02em',
    },
    button: {
      textTransform: 'none',
      fontWeight: 600,
      letterSpacing: '0.01em',
    },
  },
  shape: {
    borderRadius: 16,
  },
  components: {
    MuiCssBaseline: {
      styleOverrides: {
        html: { scrollBehavior: 'smooth' },
        body: {
          overflowX: 'hidden',
          backgroundImage:
            'radial-gradient(900px 500px at 8% -10%, rgba(99,102,241,0.14), transparent 60%), radial-gradient(800px 500px at 100% 0%, rgba(168,85,247,0.10), transparent 60%)',
          backgroundRepeat: 'no-repeat',
          backgroundAttachment: 'fixed',
        },
        '*::-webkit-scrollbar': { width: 10, height: 10 },
        '*::-webkit-scrollbar-thumb': { background: 'rgba(148,163,184,0.25)', borderRadius: 8 },
        '*::-webkit-scrollbar-thumb:hover': { background: 'rgba(148,163,184,0.4)' },
        ':focus-visible': { outline: '2px solid #a5b4fc', outlineOffset: 2 },
        '@media (prefers-reduced-motion: reduce)': {
          '*': { animation: 'none !important', transition: 'none !important' },
        },
      },
    },
    MuiButton: {
      styleOverrides: {
        root: {
          borderRadius: 12,
          padding: '8px 24px',
          transition: 'all 0.2s ease-in-out',
          '&:hover': {
            transform: 'translateY(-2px)',
          },
        },
        containedPrimary: {
          background: 'linear-gradient(135deg, #6366F1 0%, #A855F7 100%)',
          boxShadow: '0 8px 20px -6px rgba(99, 102, 241, 0.6)',
          '&:hover': {
            background: 'linear-gradient(135deg, #4F46E5 0%, #9333EA 100%)',
            boxShadow: '0 12px 24px -6px rgba(99, 102, 241, 0.8)',
          },
        },
      },
    },
    MuiPaper: {
      styleOverrides: {
        root: {
          backgroundImage: 'none',
          backdropFilter: 'blur(12px)',
          border: '1px solid rgba(255, 255, 255, 0.10)',
          boxShadow: '0 16px 40px -12px rgba(0, 0, 0, 0.5)',
        },
      },
    },
    MuiChip: {
      styleOverrides: {
        root: {
          fontWeight: 600,
          borderRadius: 8,
          transition: 'all 0.2s',
          '&:hover': {
            transform: 'scale(1.02)',
          },
        },
      },
    },
    MuiTabs: {
      styleOverrides: {
        indicator: {
          height: 3,
          borderRadius: '3px 3px 0 0',
          background: 'linear-gradient(90deg, #6366F1 0%, #A855F7 100%)',
        },
      },
    },
    MuiTab: {
      styleOverrides: {
        root: {
          transition: 'color 0.2s ease-in-out',
          '&.Mui-selected': {
            color: '#F8FAFC',
          },
        },
      },
    },
  },
});

export const App: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();

  const executionState = useAgentPipelineStore((state) => state.executionState);
  const activeInitiative = useAgentPipelineStore((state) => state.activeInitiative);
  const logs = useAgentPipelineStore((state) => state.logs);
  const connectedProjectFolder = useAgentPipelineStore((state) => state.connectedProjectFolder);
  const connectedProjectName = useAgentPipelineStore((state) => state.connectedProjectName);
  const activeRun = useActiveRunIndicator();
  const [logsOpen, setLogsOpen] = React.useState(false);
  const [githubAuthOpen, setGithubAuthOpen] = React.useState(false);
  const githubAuth = useGithubAuth({ autoLoad: true });

  const boardTabTooltip = activeRun.active
    ? `Active: ${activeRun.taskTitle || 'Task'} · ${activeRun.agentName}${activeRun.totalSteps > 0 ? ` (${activeRun.step}/${activeRun.totalSteps})` : ''} · ${fmtMs(activeRun.elapsedMs)}`
    : '';

  // Live Backend & LLM Health State
  const [serverHealth, setServerHealth] = React.useState<{
    ok: boolean;
    running: number;
    provider: string;
    model: string;
    keys: { gemini: boolean; deepseek: boolean; anthropic: boolean };
    claudeCode: string;
  } | null>(null);

  React.useEffect(() => {
    let mounted = true;
    let restored = false;
    const poll = async () => {
      const health = await AgentPipelineBridge.checkHealth();
      if (mounted) setServerHealth(health);
      // The saved choices (which profile, which folder) live on the server: read them before anything below depends on them
      if (health) await PreferencesBridge.load();
      if (!mounted) return;
      // Once the backend answers, go back to the codebase the user last connected (once per page load)
      if (health && !restored) {
        restored = true;
        void AgentPipelineBridge.restoreSavedCodebase();
      }
      // The profiles and the catalog need the backend, which may start after the page: pick them up as soon as it
      // answers, and keep the list (status, runs) current. The list comes first, because the catalog is the chosen profile's.
      if (health) void ProfileBridge.loadProfiles();
    };
    void poll();
    const timer = setInterval(poll, 8000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, []);

  // Determine active tab
  const getTabValue = () => {
    if (location.pathname.includes('/mission-control')) return 1;
    if (location.pathname.includes('/team-roster')) return 2;
    if (location.pathname.includes('/profiles')) return 3;
    if (location.pathname.includes('/teach')) return 4;
    if (location.pathname.includes('/schedules')) return 5;
    if (location.pathname.includes('/improvements')) return 6;
    if (location.pathname.includes('/corporate-governance') || location.pathname.includes('/identity-pam')) return 7;
    if (location.pathname.includes('/chat')) return 8;
    return 0;
  };

  const handleTabChange = (_event: React.SyntheticEvent, newValue: number) => {
    const targets = [
      AgentPipelinePath.board,
      AgentPipelinePath.missionControl,
      AgentPipelinePath.teamRoster,
      AgentPipelinePath.profiles,
      AgentPipelinePath.teach,
      AgentPipelinePath.schedules,
      AgentPipelinePath.improvements,
      AgentPipelinePath.corporateGovernance,
      AgentPipelinePath.chat,
    ];
    navigate(targets[newValue]);
  };

  const isChatRoute = location.pathname.includes('/chat');

  return (
    <ThemeProvider theme={enterpriseTheme}>
      <CssBaseline />
      <Box sx={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', backgroundColor: 'background.default' }}>
        {/* Navigation Bar (hidden on /chat, which uses its own decluttered 52dp header & overflow menu) */}
        {!isChatRoute && (
        <AppBar
          position='sticky'
          elevation={0}
          sx={{
            top: 0,
            backgroundColor: 'rgba(3, 7, 18, 0.78)',
            backdropFilter: 'blur(20px)',
            borderBottom: '1px solid',
            borderColor: 'divider',
            zIndex: 1100,
          }}
        >
          <Container maxWidth={false} sx={{ px: { xs: 2, sm: 3, md: 4, xl: 6 } }}>
            <Toolbar disableGutters sx={{ minHeight: { xs: 64, md: 72 }, gap: 2 }}>
              {/* Brand Logo & Title */}
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, cursor: 'pointer', flexShrink: 0 }} role='link' tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') navigate(AgentPipelinePath.board); }} onClick={() => navigate(AgentPipelinePath.board)}>
                <Box
                  sx={{
                    width: 42,
                    height: 42,
                    borderRadius: '12px',
                    background: 'linear-gradient(135deg, #6366F1 0%, #A855F7 100%)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxShadow: '0 4px 14px rgba(99, 102, 241, 0.4)',
                  }}
                >
                  <HubRoundedIcon sx={{ color: '#FFFFFF', fontSize: 26 }} />
                </Box>
                <Box sx={{ display: { xs: 'none', sm: 'block' } }}>
                  <Typography
                    variant='subtitle1'
                    noWrap
                    sx={{
                      fontWeight: 800,
                      lineHeight: 1.1,
                      letterSpacing: '-0.02em',
                      background: 'linear-gradient(90deg, #F8FAFC, #CBD5E1)',
                      WebkitBackgroundClip: 'text',
                      WebkitTextFillColor: 'transparent',
                    }}
                  >
                    Studio Orchestrator
                  </Typography>
                  <Typography variant='caption' noWrap sx={{ color: 'primary.light', fontWeight: 600, fontSize: '0.7rem', display: 'block' }}>
                    Google ADK 2.0 Studio Framework
                  </Typography>
                </Box>
              </Box>

              {/* Which team the Studio works with (hidden when the backend has no profiles) */}
              <ProfilePicker />

              {/* Navigation Tabs */}
              <Tabs
                value={getTabValue()}
                onChange={handleTabChange}
                textColor='inherit'
                indicatorColor='primary'
                variant='scrollable'
                scrollButtons={false}
                aria-label='Primary navigation'
                sx={{
                  ml: { xs: 0, md: 2 },
                  flexGrow: 1,
                  minWidth: { md: 400 },
                  '& .MuiTab-root': {
                    minHeight: 64,
                    minWidth: 0,
                    px: { xs: 1.5, md: 2 },
                    textTransform: 'none',
                    fontWeight: 600,
                    fontSize: '0.9rem',
                    gap: 1,
                  },
                }}
              >
                <Tab
                  icon={<ViewKanbanRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label={
                    activeRun.active ? (
                      <Tooltip title={boardTabTooltip}>
                        <Box component='span' data-testid='board-tab-active-dot' sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
                          Board
                          <Box
                            component='span'
                            sx={{
                              width: 7,
                              height: 7,
                              borderRadius: '50%',
                              backgroundColor: '#8b5cf6',
                              flexShrink: 0,
                            }}
                          />
                        </Box>
                      </Tooltip>
                    ) : (
                      'Board'
                    )
                  }
                />
                <Tab
                  icon={<RocketLaunchRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Studio'
                />
                <Tab
                  icon={<GroupsRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Roster'
                />
                <Tab
                  icon={<TuneRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Profiles'
                />
                <Tab
                  icon={<SchoolRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Teach'
                />
                <Tab
                  icon={<EventRepeatRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Schedules'
                />
                <Tab
                  icon={<AutoFixHighRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Improvements'
                />
                <Tab
                  icon={<PolicyRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Governance'
                />
                <Tab
                  icon={<SmartToyRoundedIcon sx={{ fontSize: 18 }} />}
                  iconPosition='start'
                  label='Chat'
                />
              </Tabs>

              {/* Status Indicators & Metadata */}
              <Box
                data-testid='topbar-status-strip'
                sx={{ display: { xs: 'none', md: 'flex' }, alignItems: 'center', gap: 1, flexShrink: 0, minWidth: 0, maxWidth: { md: '44%', xl: '48%' }, overflow: 'hidden' }}
              >
                {/* Live Backend Connection Indicator */}
                <Tooltip
                  title={
                    serverHealth
                      ? `API Server: http://127.0.0.1:8787 | Provider: ${serverHealth.provider} | Model: ${serverHealth.model} | Active Runs: ${serverHealth.running} | Claude Code: ${serverHealth.claudeCode}`
                      : 'API Server: checking connection at http://127.0.0.1:8787...'
                  }
                >
                  <Chip
                    icon={
                      <Box
                        sx={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          backgroundColor: serverHealth?.ok ? '#10B981' : '#F43F5E',
                          boxShadow: serverHealth?.ok ? '0 0 8px #10B981' : '0 0 8px #F43F5E',
                          ml: 0.5,
                        }}
                      />
                    }
                    label={serverHealth?.ok ? serverHealth.model : 'Backend Offline'}
                    size='small'
                    sx={{
                      minWidth: 0,
                      maxWidth: { md: 130, lg: 170, xl: 190 },
                      backgroundColor: serverHealth?.ok ? 'rgba(16, 185, 129, 0.12)' : 'rgba(244, 63, 94, 0.12)',
                      border: `1px solid ${serverHealth?.ok ? 'rgba(16, 185, 129, 0.35)' : 'rgba(244, 63, 94, 0.35)'}`,
                      color: serverHealth?.ok ? '#34D399' : '#FB7185',
                      fontWeight: 700,
                      fontSize: '0.72rem',
                      '& .MuiChip-label': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                    }}
                  />
                </Tooltip>

                {/* Duplicate top-bar run pill removed to prevent nav tab clipping; live status is shown via the Board tab dot + tooltip */}
                {executionState === 'paused_approval' && (
                  <Tooltip title='A task is waiting for your decision'>
                    <Chip icon={<GavelRoundedIcon sx={{ fontSize: 16 }} />} label='Needs your approval' color='warning' size='small' onClick={() => navigate(AgentPipelinePath.board)} sx={{ cursor: 'pointer' }} />
                  </Tooltip>
                )}

                <Tooltip title={`Connected codebase: ${connectedProjectFolder} (click to switch in Studio)`}>
                  <Chip
                    icon={<FolderOpenRoundedIcon sx={{ fontSize: 16, color: '#38BDF8 !important' }} />}
                    label={connectedProjectName}
                    size='small'
                    onClick={() => navigate(AgentPipelinePath.missionControl)}
                    sx={{
                      display: { xs: 'none', xl: 'inline-flex' },
                      maxWidth: 160,
                      backgroundColor: 'rgba(56, 189, 248, 0.12)',
                      border: '1px solid rgba(56, 189, 248, 0.35)',
                      color: '#38BDF8',
                      fontWeight: 700,
                      cursor: 'pointer',
                      '&:hover': { backgroundColor: 'rgba(56, 189, 248, 0.2)' },
                    }}
                  />
                </Tooltip>

                <Tooltip title='Agent memory (Mnemory in-process). Opens Studio.'>
                  <IconButton size='small' aria-label='Agent memory' onClick={() => navigate(AgentPipelinePath.missionControl)} sx={{ color: '#C084FC' }}>
                    <PsychologyRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>
                <Tooltip title='Code knowledge graph (Graphify). Opens Studio.'>
                  <IconButton size='small' aria-label='Code graph' onClick={() => navigate(AgentPipelinePath.missionControl)} sx={{ color: '#38BDF8' }}>
                    <SchemaRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>
                <Tooltip title='Zero-Trust: every file operation is sandboxed and every log is sanitized (CWE-532)'>
                  <CheckCircleRoundedIcon sx={{ fontSize: 20, color: 'success.main' }} />
                </Tooltip>

                <Tooltip
                  title={
                    githubAuth.state === 'authenticated'
                      ? `GitHub CLI connected${githubAuth.status?.login ? ` (@${githubAuth.status.login})` : ''}. Click to manage.`
                      : githubAuth.state === 'pending_device'
                        ? 'GitHub device login pending. Click to resume.'
                        : 'GitHub CLI not authenticated. Click to sign in.'
                  }
                >
                  <IconButton
                    size='small'
                    aria-label='GitHub CLI authentication'
                    onClick={() => setGithubAuthOpen(true)}
                    sx={{
                      color:
                        githubAuth.state === 'authenticated'
                          ? '#34D399'
                          : githubAuth.state === 'pending_device'
                            ? '#FBBF24'
                            : '#94A3B8',
                      '&:hover': { color: '#F8FAFC' },
                    }}
                  >
                    <VerifiedUserRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>

                <Tooltip title={`${logs.length} sanitized log events (CWE-532). Click to open live logs.`}>
                  <IconButton
                    size='small'
                    aria-label='Open live logs'
                    onClick={() => setLogsOpen(true)}
                    sx={{ color: '#94A3B8', '&:hover': { color: '#F8FAFC' } }}
                  >
                    <TerminalRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>
              </Box>
            </Toolbar>
          </Container>
        </AppBar>
        )}

        {/* Main Content Area */}
        <Container
          maxWidth={false}
          disableGutters={isChatRoute}
          sx={isChatRoute ? { p: 0, flexGrow: 1, minWidth: 0 } : { py: 3, flexGrow: 1, minWidth: 0, px: { xs: 2, sm: 3, md: 4, xl: 6 } }}
        >
          {/* WCAG 2.1 AA Accessible Live Status Announcer */}
          <Box
            component='div'
            role='status'
            aria-live='polite'
            sx={{
              position: 'absolute',
              width: 1,
              height: 1,
              padding: 0,
              margin: -1,
              overflow: 'hidden',
              clip: 'rect(0, 0, 0, 0)',
              whiteSpace: 'nowrap',
              border: 0,
            }}
          >
            {executionState === 'running' && 'Pipeline execution in progress.'}
            {executionState === 'paused_approval' && 'Pipeline paused awaiting human executive sign-off.'}
            {executionState === 'completed' && 'Pipeline execution completed successfully.'}
            {executionState === 'error' && 'Pipeline execution encountered an error.'}
          </Box>
          <Routes>
            <Route path='/' element={<Navigate to={AgentPipelinePath.board} replace />} />
            <Route path='/agent-pipeline' element={<Navigate to={AgentPipelinePath.board} replace />} />
            <Route path={AgentPipelinePath.board} element={<BoardScreen />} />
            <Route path={AgentPipelinePath.missionControl} element={<MissionControlScreen />} />
            <Route path={AgentPipelinePath.teamRoster} element={<AiTeamRosterScreen />} />
            <Route path={AgentPipelinePath.profiles} element={<ProfileStudioScreen />} />
            <Route path={AgentPipelinePath.teach} element={<TeachScreen />} />
            <Route path={AgentPipelinePath.schedules} element={<SchedulesScreen />} />
            <Route path={AgentPipelinePath.improvements} element={<ImprovementsScreen />} />
            <Route path={AgentPipelinePath.corporateGovernance} element={<CorporateGovernanceScreen />} />
            <Route
              path={AgentPipelinePath.chat}
              element={
                <ChatScreen
                  serverHealth={serverHealth}
                  logCount={logs.length}
                  onOpenLogs={() => setLogsOpen(true)}
                  githubAuthState={githubAuth.state}
                  githubLogin={githubAuth.status?.login}
                  onOpenGithubAuth={() => setGithubAuthOpen(true)}
                />
              }
            />
            <Route path='/agent-pipeline/identity-pam' element={<Navigate to={AgentPipelinePath.corporateGovernance} replace />} />
            <Route path='*' element={<Navigate to={AgentPipelinePath.board} replace />} />
          </Routes>
        </Container>

        <InspectorDrawer />
        <TaskOverlays />
        <GithubAuthModal
          open={githubAuthOpen}
          onClose={() => setGithubAuthOpen(false)}
          auth={githubAuth}
        />
        <Drawer
          anchor='right'
          open={logsOpen}
          onClose={() => setLogsOpen(false)}
          slotProps={{ paper: { sx: { width: { xs: '100%', sm: 720 }, p: 2, backgroundColor: '#0b1220', backgroundImage: 'none' } } }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', mb: 1.5 }}>
            <Typography variant='h6' sx={{ flexGrow: 1 }}>
              Live log
            </Typography>
            <IconButton aria-label='Close log' onClick={() => setLogsOpen(false)}>
              <CloseRoundedIcon />
            </IconButton>
          </Box>
          <SanitizedLogViewer height='calc(100vh - 190px)' />
        </Drawer>
      </Box>
    </ThemeProvider>
  );
};

export default App;
