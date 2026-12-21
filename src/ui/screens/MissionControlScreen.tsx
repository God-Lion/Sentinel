import React, { useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Chip from '@mui/material/Chip';
import Grid from '@mui/material/Grid';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import Switch from '@mui/material/Switch';
import FormControlLabel from '@mui/material/FormControlLabel';
import Slider from '@mui/material/Slider';
import Tabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import Accordion from '@mui/material/Accordion';
import AccordionSummary from '@mui/material/AccordionSummary';
import AccordionDetails from '@mui/material/AccordionDetails';
import Collapse from '@mui/material/Collapse';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import ExpandLessRoundedIcon from '@mui/icons-material/ExpandLessRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import AutoAwesomeRoundedIcon from '@mui/icons-material/AutoAwesomeRounded';
import AssignmentTurnedInRoundedIcon from '@mui/icons-material/AssignmentTurnedInRounded';
import AccountTreeRoundedIcon from '@mui/icons-material/AccountTreeRounded';
import GroupsRoundedIcon from '@mui/icons-material/GroupsRounded';
import SecurityRoundedIcon from '@mui/icons-material/SecurityRounded';
import TerminalRoundedIcon from '@mui/icons-material/TerminalRounded';
import MonetizationOnRoundedIcon from '@mui/icons-material/MonetizationOnRounded';
import FolderOpenRoundedIcon from '@mui/icons-material/FolderOpenRounded';
import LinkRoundedIcon from '@mui/icons-material/LinkRounded';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import CodeRoundedIcon from '@mui/icons-material/CodeRounded';
import StorageRoundedIcon from '@mui/icons-material/StorageRounded';
import DescriptionRoundedIcon from '@mui/icons-material/DescriptionRounded';
import Badge from '@mui/material/Badge';
import Alert from '@mui/material/Alert';
import CircularProgress from '@mui/material/CircularProgress';
import InputAdornment from '@mui/material/InputAdornment';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { AgentPipelineBridge } from '../services/agentPipelineBridge.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';
import { sameFolder, useSavedFoldersStore } from '../hooks/useSavedFoldersStore.js';
import { AgentPipelinePath } from '../routes/path.js';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AdkPipelineTracker } from '../components/AdkPipelineTracker.js';
import { ExecutiveBriefCard } from '../components/ExecutiveBriefCard.js';
import { SanitizedLogViewer } from '../components/SanitizedLogViewer.js';
import { MnemoryHubCard } from '../components/MnemoryHubCard.js';
import { ArtifactsHubCard } from '../components/ArtifactsHubCard.js';
import { ArtifactReferencePicker, MAX_REFERENCE_ARTIFACTS } from '../components/ArtifactReferencePicker.js';
import { GraphifyExplorerCard } from '../components/GraphifyExplorerCard.js';
import { QuickSuggestions } from '../components/QuickSuggestions.js';
import { WorkspaceIdentityCard } from '../components/WorkspaceIdentityCard.js';
import { EntityVitalsPanel } from '../components/EntityVitalsPanel.js';
import { ModelDispatcherStrip } from '../components/ModelDispatcherStrip.js';
import { RunScorecardStrip } from '../components/RunScorecardStrip.js';
import { LiveTelemetryStrip } from '../components/LiveTelemetryStrip.js';
import type { CatalogPreset } from '../../core/server/catalog.js';
import type { MnemoryArtifact } from '../../profiles/shared/mnemory_types.js';
import { describeVerificationPolicy, isPermittedVerification, verifySuggestions } from '../data/verification.js';

const parseVerifyCommands = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean);

/** Package manager of the connected project, judged by its lockfile; empty when it is not a Node project. */
function packageManagerOf(files: string[]): 'pnpm' | 'yarn' | 'npm' | null {
  if (!files.includes('package.json')) return null;
  if (files.includes('pnpm-lock.yaml')) return 'pnpm';
  if (files.includes('yarn.lock')) return 'yarn';
  return 'npm';
}

const defaultVerifyCommand = (files: string[]): string => {
  const pm = packageManagerOf(files);
  return pm ? `${pm} test` : '';
};

export type MissionControlDensity = 'calm' | 'war-room';
export const MISSION_CONTROL_DENSITY_KEY = 'studio-mission-control-density';

export function readMissionControlDensity(): MissionControlDensity {
  if (typeof localStorage === 'undefined') return 'calm';
  try {
    return localStorage.getItem(MISSION_CONTROL_DENSITY_KEY) === 'war-room' ? 'war-room' : 'calm';
  } catch {
    return 'calm';
  }
}

export function writeMissionControlDensity(density: MissionControlDensity): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(MISSION_CONTROL_DENSITY_KEY, density);
  } catch {
    // Ignore storage errors
  }
}

export const MissionControlScreen: React.FC = () => {
  const navigate = useNavigate();
  const [density, setDensity] = useState<MissionControlDensity>(() => readMissionControlDensity());
  const isCalm = density === 'calm';
  const [codebaseExpanded, setCodebaseExpanded] = useState(!isCalm);
  const [advancedExpanded, setAdvancedExpanded] = useState(!isCalm);
  const [briefExpanded, setBriefExpanded] = useState(!isCalm);
  const prd =useAgentPipelineStore((state) => state.prd);
  const brief = useAgentPipelineStore((state) => state.brief);
  const architectureSpec = useAgentPipelineStore((state) => state.architectureSpec);
  const qualityGate = useAgentPipelineStore((state) => state.qualityGate);
  const logCount = useAgentPipelineStore((state) => state.logs.length);
  const artifacts = useAgentPipelineStore((state) => state.artifacts);
  // A link from a task's details (`?tools=artifacts`) lands on the Agent Artifacts tab
  const [searchParams] = useSearchParams();
  const openedArtifactsLink = searchParams.get('tools') === 'artifacts';
  const [toolsTab, setToolsTab] = useState(openedArtifactsLink ? 1 : 0);
  const [toolsExpanded, setToolsExpanded] = useState(openedArtifactsLink || !isCalm);
  const toolsRef = useRef<HTMLDivElement>(null);

  const handleDensityChange = (_e: React.MouseEvent<HTMLElement>, next: MissionControlDensity | null) => {
    if (!next) return;
    setDensity(next);
    writeMissionControlDensity(next);
    const warRoom = next === 'war-room';
    setCodebaseExpanded(warRoom);
    setAdvancedExpanded(warRoom);
    setBriefExpanded(warRoom);
    setToolsExpanded(warRoom);
  };

  useEffect(() => {
    if (searchParams.get('tools') === 'artifacts') {
      setToolsTab(1);
      setToolsExpanded(true);
      toolsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [searchParams]);
  // Everything the Studio offers (agents, ready-made tasks, verification rules, folders) is read from the backend
  const catalog = useAgentPipelineStore((state) => state.catalog);
  const presets: CatalogPreset[] = catalog?.presets ?? [];
  const folderName = (folder: string) => folder.split(/[/\\]/).filter(Boolean).pop() ?? folder;
  const folderChoices = [...new Set([catalog?.workspaceRoot, ...(catalog?.allowedRoots ?? [])].filter((f): f is string => Boolean(f)))].map((path) => ({
    path,
    label: path === catalog?.workspaceRoot ? `${folderName(path)} (server workspace)` : folderName(path),
  }));

  // Connected Codebase & Target Project State
  const connectedProjectFolder = useAgentPipelineStore((state) => state.connectedProjectFolder);
  const connectedProjectName = useAgentPipelineStore((state) => state.connectedProjectName);
  const connectedProjectFiles = useAgentPipelineStore((state) => state.connectedProjectFiles);
  const connectedProjectDirs = useAgentPipelineStore((state) => state.connectedProjectDirs);
  const isConnectedProjectValid = useAgentPipelineStore((state) => state.isConnectedProjectValid);
  const [customFolderPath, setCustomFolderPath] = useState(connectedProjectFolder);
  // A folder the active profile may not use (its allowed roots; empty means any): shown greyed out, with the reason, instead of failing on click
  const folderAllowed = (folder: string) => {
    const roots = catalog?.allowedRoots ?? [];
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return roots.length === 0 || roots.some((root) => norm(folder) === norm(root) || norm(folder).startsWith(`${norm(root)}/`));
  };
  const isCurrentFolder = (path: string) => (connectedProjectFolder ? sameFolder(connectedProjectFolder, path) : path === catalog?.workspaceRoot);
  // Folders the user connected before: offered next to the server's own, each removable
  const savedFolders = useSavedFoldersStore((state) => state.folders);
  const removeSavedFolder = useSavedFoldersStore((state) => state.remove);
  const savedChoices = savedFolders.filter((path) => !folderChoices.some((c) => sameFolder(c.path, path))).map((path) => ({ path, label: folderName(path) }));

  // A folder restored after a reload (or connected elsewhere) fills the path box too
  useEffect(() => {
    if (connectedProjectFolder) setCustomFolderPath(connectedProjectFolder);
  }, [connectedProjectFolder]);
  const [isConnectingFolder, setIsConnectingFolder] = useState(false);
  const [connectionFeedback, setConnectionFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const handleConnectCodebase = async (folderToConnect: string) => {
    setIsConnectingFolder(true);
    setConnectionFeedback(null);
    try {
      let reason = '';
      const ok = await AgentPipelineBridge.connectCodebaseFolder(folderToConnect, { onError: (message) => (reason = message) });
      if (ok) {
        setCustomFolderPath(folderToConnect);
        setConnectionFeedback({
          type: 'success',
          message: `Successfully connected AI Studio Orchestrator to "${folderToConnect}"!`,
        });
      } else {
        setConnectionFeedback({
          type: 'error',
          message: reason
            ? `Failed to connect to folder "${folderToConnect}": ${reason}`
            : `Failed to connect to folder "${folderToConnect}". Verify path exists.`,
        });
      }
    } catch (err: any) {
      setConnectionFeedback({
        type: 'error',
        message: err.message || 'Error connecting to codebase folder.',
      });
    } finally {
      setIsConnectingFolder(false);
    }
  };

  // Composer mode: 0 = Custom Studio Mission Prompt, 1 = Preset Initiatives Catalog
  const [composerMode, setComposerMode] = useState<number>(0);

  // Custom Mission State
  const [customTitle, setCustomTitle] = useState('');
  const [customDescription, setCustomDescription] = useState('');
  const [targetDirectory, setTargetDirectory] = useState('');
  const [isHighImpact, setIsHighImpact] = useState(false);
  const [allocatedBudgetUsd, setAllocatedBudgetUsd] = useState<number>(0);
  const [selectedPresetIndex, setSelectedPresetIndex] = useState(0);
  // Earlier deliverables the team reads before it starts: picked here or sent over from the Artifacts Hub
  const [referenceIds, setReferenceIds] = useState<string[]>([]);
  const composerRef = useRef<HTMLDivElement>(null);
  const useArtifactInTask = (artifactId: string) => {
    setComposerMode(0);
    setReferenceIds((ids) => (ids.includes(artifactId) || ids.length >= MAX_REFERENCE_ARTIFACTS ? ids : [...ids, artifactId]));
    composerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Verification: the commands the DevOps tier runs after the engineers finish. Without any, the
  // gate cannot say whether the change works ("Tests: NOT RUN"). Prefilled from the connected project.
  const [verifyText, setVerifyText] = useState('');
  const [verifyEdited, setVerifyEdited] = useState(false);
  const [requireChanges, setRequireChanges] = useState(true);
  const suggestedVerifyCommand = defaultVerifyCommand(connectedProjectFiles);

  useEffect(() => {
    if (!verifyEdited) setVerifyText(suggestedVerifyCommand);
  }, [suggestedVerifyCommand, verifyEdited]);

  const verificationCommands = parseVerifyCommands(verifyText);
  // The backend publishes what it will run; until the catalog loads it cannot be checked here (the server still checks)
  const verification = catalog?.verification;
  const invalidVerifyCommands = verification ? verificationCommands.filter((c) => !isPermittedVerification(verification, c)) : [];

  const applyPreset = (preset: CatalogPreset) => {
    setCustomTitle(preset.title);
    setCustomDescription(preset.description);
    setTargetDirectory(preset.targetDirectory ?? '');
    setIsHighImpact(preset.isHighImpact);
    setAllocatedBudgetUsd(preset.allocatedBudgetUsd ?? 0);
  };

  // Start the form from the first ready-made task, once, and only if nothing has been typed meanwhile
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || presets.length === 0) return;
    seeded.current = true;
    if (!customTitle && !customDescription) applyPreset(presets[0]);
  });

  // The Studio does not run its own pipeline: it files a task on the Board, so both screens
  // always show the same run and only one task can be in progress at a time.
  const addTask = useTaskBoardStore((state) => state.addTask);
  const runTask = useTaskBoardStore((state) => state.runTask);
  const openTask = useTaskBoardStore((state) => state.openTask);
  const teamBusy = useTaskBoardStore((state) => state.tasks.some((t) => t.status === 'running'));
  const [dispatched, setDispatched] = useState<{ id: string; title: string; queued: boolean } | null>(null);

  const handleLaunchInitiative = async () => {
    const preset = presets[selectedPresetIndex];
    const input =
      composerMode === 0 || !preset
        ? {
            title: customTitle.trim() || 'Custom Studio AI Team Initiative',
            prompt: customDescription.trim() || customTitle.trim() || 'Custom initiative dispatched by studio orchestrator operator.',
            highImpact: isHighImpact,
            autonomous: !isHighImpact,
            budgetUsd: allocatedBudgetUsd,
            targetDirectory,
            referenceArtifactIds: referenceIds,
          }
        : {
            title: preset.title,
            prompt: preset.description,
            highImpact: preset.isHighImpact,
            autonomous: !preset.isHighImpact,
            budgetUsd: preset.allocatedBudgetUsd,
            targetDirectory: preset.targetDirectory || undefined,
          };

    const queued = teamBusy;
    const id = await addTask({ ...input, verificationCommands, requireChanges });
    // Nothing was filed: the reason is on the Board, and there is no run to announce
    if (!id) return;
    setDispatched({ id, title: input.title, queued });
    if (!queued) await runTask(id);
  };

  /** Files and dispatches a task straight from an Artifacts Hub deliverable, with no composer step. */
  const handleCreateTaskFromArtifact = async (artifact: MnemoryArtifact) => {
    const title = `Build on: ${artifact.title}`;
    const queued = teamBusy;
    const id = await addTask({
      title,
      prompt: `Continue and build on the attached reference artifact "${artifact.title}" (id: ${artifact.artifactId}). Read it first, then carry its intent through to a working result.`,
      highImpact: false,
      autonomous: true,
      budgetUsd: allocatedBudgetUsd,
      targetDirectory,
      referenceArtifactIds: [artifact.artifactId],
      verificationCommands,
      requireChanges,
    });
    if (!id) return;
    setDispatched({ id, title, queued });
    if (!queued) await runTask(id);
  };

  const canDispatch = (composerMode === 1 ? presets.length > 0 : customTitle.trim().length > 0) && invalidVerifyCommands.length === 0;
  const dispatchLabel = teamBusy ? 'Team busy: add to Board queue' : 'Dispatch AI Studio Team';

  // Ctrl/Cmd+Enter dispatches from anywhere on the screen
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canDispatch) {
        e.preventDefault();
        void handleLaunchInitiative();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <Box sx={{ py: { xs: 1, md: 2 }, display: 'flex', flexDirection: 'column', gap: 3 }}>
      {/* Page Header */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
            <RocketLaunchRoundedIcon sx={{ fontSize: 34, color: 'primary.main' }} />
            <Typography variant='h4' component='h1' sx={{ fontWeight: 800, letterSpacing: '-0.02em', fontSize: { xs: '1.6rem', md: '2.1rem' } }}>
              Mission Control
            </Typography>
            <Chip
              label='ADK 2.0 Multi-Agent Studio'
              color='primary'
              size='small'
              sx={{ fontWeight: 700, borderRadius: '6px' }}
            />
          </Box>
          <Typography variant='body1' color='text.secondary' sx={{ mt: 0.5 }}>
            {catalog ? `Connect a codebase, describe a mission, and dispatch the ${catalog.agents.length}-agent studio team.` : 'Connect a codebase, describe a mission, and dispatch the studio team.'}
          </Typography>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
          <ToggleButtonGroup
            data-testid='mission-density-toggle'
            size='small'
            exclusive
            value={density}
            onChange={handleDensityChange}
            aria-label='Mission Control layout density'
            sx={{
              backgroundColor: 'rgba(15, 23, 42, 0.7)',
              borderRadius: '10px',
              '& .MuiToggleButton-root': {
                px: 1.5,
                py: 0.5,
                textTransform: 'none',
                fontWeight: 700,
                fontSize: '0.78rem',
              },
            }}
          >
            <ToggleButton value='calm'>Calm Dispatch</ToggleButton>
            <ToggleButton value='war-room'>War Room</ToggleButton>
          </ToggleButtonGroup>
        </Box>
      </Box>

      {/* Single low-contrast telemetry ribbon: dual-model SLM strip + compact Quality Gate pill */}
      <Box
        data-testid='mission-telemetry-ribbon'
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 1.5,
          px: 1.75,
          py: 1,
          borderRadius: '14px',
          border: '1px solid rgba(148, 163, 184, 0.14)',
          backgroundColor: 'rgba(15, 23, 42, 0.45)',
        }}
      >
        <ModelDispatcherStrip density={density} />
        <RunScorecardStrip density={density} />
        <LiveTelemetryStrip density={density} />
        {qualityGate && (
          <Chip
            data-testid='mission-quality-gate-pill'
            size='small'
            icon={<AssignmentTurnedInRoundedIcon sx={{ fontSize: 15 }} />}
            color={qualityGate.passed ? 'success' : 'warning'}
            variant='outlined'
            label={`Gate: ${qualityGate.zeroTrustAuditPassed ? 'Zero-Trust OK' : 'Flagged'} · Tests: ${!qualityGate.testValidationPassed ? 'Failed' : qualityGate.verificationSkipped ? 'Not run' : 'Passed'}${qualityGate.filesChanged !== undefined ? ` · ${qualityGate.filesChanged} files` : ''}`}
            sx={{ fontWeight: 700, fontSize: '0.72rem' }}
          />
        )}
      </Box>

      {dispatched && (
        <Alert
          severity={dispatched.queued ? 'info' : 'success'}
          onClose={() => setDispatched(null)}
          action={
            <>
              <Button color='inherit' size='small' onClick={() => openTask(dispatched.id)}>
                Watch live
              </Button>
              <Button color='inherit' size='small' onClick={() => navigate(AgentPipelinePath.board)}>
                Open board
              </Button>
            </>
          }
        >
          {dispatched.queued
            ? `"${dispatched.title}" was added to the Board backlog. The team runs one task at a time: press Run on it once the current task finishes.`
            : `"${dispatched.title}" was added to the Board and the team is on it.`}
        </Alert>
      )}

      {/* Living Physiological Telemetry & Cognitive Cortex Monologue */}
      <EntityVitalsPanel density={density} />

      <Grid container spacing={3} alignItems='flex-start'>
        <Grid size={{ xs: 12, lg: 8 }}>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
      {/* Active Codebase: compact 1-line pill in Calm mode, expandable workspace picker & ledger */}
      <Paper
        elevation={0}
        sx={{
          p: codebaseExpanded ? 2.5 : 1.5,
          px: 2.5,
          borderRadius: '18px',
          border: '1px solid',
          borderColor: isConnectedProjectValid ? 'rgba(56, 189, 248, 0.2)' : 'error.main',
          background: 'linear-gradient(135deg, rgba(15, 23, 42, 0.6) 0%, rgba(30, 41, 59, 0.4) 100%)',
          backdropFilter: 'blur(16px)',
          boxShadow: '0 12px 32px -12px rgba(0, 0, 0, 0.4)',
          display: 'flex',
          flexDirection: 'column',
          gap: codebaseExpanded ? 2 : 0,
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0 }}>
            <FolderOpenRoundedIcon sx={{ color: '#38BDF8', fontSize: 20, flexShrink: 0 }} />
            <Typography variant='subtitle2' sx={{ fontWeight: 800, whiteSpace: 'nowrap' }}>
              Active Codebase
            </Typography>
            <Chip
              icon={<CheckCircleRoundedIcon sx={{ fontSize: 14 }} />}
              label={connectedProjectFolder ? connectedProjectName : connectedProjectName ? `${connectedProjectName} (server)` : 'Not connected'}
              size='small'
              color='info'
              sx={{
                fontWeight: 700,
                fontSize: '0.72rem',
                backgroundColor: 'rgba(56, 189, 248, 0.12)',
                borderColor: 'rgba(56, 189, 248, 0.3)',
              }}
              variant='outlined'
            />
          </Box>

          <Button
            data-testid='codebase-picker-toggle'
            size='small'
            color='inherit'
            endIcon={codebaseExpanded ? <ExpandLessRoundedIcon fontSize='small' /> : <ExpandMoreRoundedIcon fontSize='small' />}
            onClick={() => setCodebaseExpanded((v) => !v)}
            sx={{ py: 0.25, px: 1.25, fontSize: '0.74rem', flexShrink: 0 }}
          >
            {codebaseExpanded ? 'Hide workspace picker' : 'Switch workspace · Verify ledger'}
          </Button>
        </Box>

        <Collapse in={codebaseExpanded}>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1.5, borderTop: '1px solid rgba(255,255,255,0.06)' }}>
          {/* Quick Preset Selector Buttons */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary' }}>
              Quick Switch:
            </Typography>
            {[...folderChoices.map((c) => ({ ...c, saved: false })), ...savedChoices.map((c) => ({ ...c, saved: true }))].map((preset) => (
              <Chip
                key={preset.path}
                label={preset.label}
                title={folderAllowed(preset.path) ? preset.path : `${preset.path}: this profile may not use this folder. Switch profile, or add it to the profile's allowed roots.`}
                size='small'
                clickable
                disabled={!folderAllowed(preset.path)}
                onClick={() => handleConnectCodebase(preset.path)}
                onDelete={preset.saved ? () => removeSavedFolder(preset.path) : undefined}
                sx={{
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  backgroundColor: isCurrentFolder(preset.path) ? 'rgba(99, 102, 241, 0.25)' : 'rgba(255, 255, 255, 0.05)',
                  border: '1px solid',
                  borderColor: isCurrentFolder(preset.path) ? 'primary.main' : 'rgba(255, 255, 255, 0.1)',
                  color: isCurrentFolder(preset.path) ? 'primary.light' : 'text.primary',
                }}
              />
            ))}
          </Box>

        {/* Input Bar & Connect Button */}
        <Grid container spacing={1.5} alignItems='center'>
          <Grid size={{ xs: 12, md: 8 }}>
            <TextField
              fullWidth
              size='small'
              placeholder={catalog?.workspaceRoot ? `Enter or paste a directory path (server default: ${catalog.workspaceRoot})` : 'Enter or paste any directory path'}
              value={customFolderPath}
              onChange={(e) => setCustomFolderPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  handleConnectCodebase(customFolderPath);
                }
              }}
              InputProps={{
                startAdornment: (
                  <InputAdornment position='start'>
                    <FolderOpenRoundedIcon sx={{ color: '#38BDF8', fontSize: 18 }} />
                  </InputAdornment>
                ),
              }}
              sx={{
                '& .MuiOutlinedInput-root': {
                  fontFamily: 'monospace',
                  fontSize: '0.85rem',
                  backgroundColor: 'rgba(0, 0, 0, 0.3)',
                },
              }}
            />
          </Grid>
          <Grid size={{ xs: 12, md: 4 }}>
            <Button
              fullWidth
              variant='contained'
              color='info'
              size='medium'
              disabled={isConnectingFolder || !customFolderPath.trim()}
              startIcon={isConnectingFolder ? <CircularProgress size={16} color='inherit' /> : <LinkRoundedIcon />}
              onClick={() => handleConnectCodebase(customFolderPath)}
              sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}
            >
              Connect Codebase
            </Button>
          </Grid>
        </Grid>

        {/* Feedback Alert if any */}
        {connectionFeedback && (
          <Alert
            severity={connectionFeedback.type}
            onClose={() => setConnectionFeedback(null)}
            sx={{ py: 0.5, borderRadius: '10px' }}
          >
            {connectionFeedback.message}
          </Alert>
        )}

        {/* Detected Codebase Structure Strip */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', pt: 0.5 }}>
          <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary', display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <CodeRoundedIcon sx={{ fontSize: 15, color: '#38BDF8' }} />
            Active Codebase Files ({connectedProjectFiles.length} detected):
          </Typography>
          {connectedProjectFiles.slice(0, 12).map((file, idx) => (
            <Chip
              key={idx}
              label={file}
              size='small'
              sx={{
                fontFamily: 'monospace',
                fontSize: '0.7rem',
                height: 22,
                backgroundColor: 'rgba(255, 255, 255, 0.04)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
              }}
            />
          ))}
          {connectedProjectFiles.length > 12 && (
            <Typography variant='caption' sx={{ color: 'text.secondary', fontSize: '0.72rem' }}>
              +{connectedProjectFiles.length - 12} more
            </Typography>
          )}
        </Box>

        {/* The crypto id this workspace was given and the ledger of everything done in it */}
        <WorkspaceIdentityCard />
          </Box>
        </Collapse>
      </Paper>

      {/* Studio Mission Composer & Prompt Deck */}
      <Paper
        ref={composerRef}
        elevation={0}
        sx={{
          borderRadius: '24px',
          border: '1px solid',
          borderColor: 'rgba(255, 255, 255, 0.05)',
          background: 'rgba(17, 24, 39, 0.5)',
          backdropFilter: 'blur(16px)',
          boxShadow: '0 16px 40px -12px rgba(0, 0, 0, 0.4)',
          overflow: 'hidden',
        }}
      >
        <Box sx={{ p: 2.5, px: 3, borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <AutoAwesomeRoundedIcon sx={{ color: 'primary.light' }} />
            <Typography variant='h6' sx={{ fontWeight: 700 }}>
              AI Studio Team Mission Composer
            </Typography>
          </Box>
          <Tabs
            value={composerMode}
            onChange={(_e, v) => setComposerMode(v)}
            sx={{
              minHeight: 36,
              '& .MuiTab-root': {
                minHeight: 36,
                py: 0.5,
                px: 2,
                textTransform: 'none',
                fontWeight: 600,
                fontSize: '0.85rem',
              },
            }}
          >
            <Tab label='Studio Mission Prompt' />
            <Tab label='Preset Initiatives Catalog' />
          </Tabs>
        </Box>

        <Box sx={{ p: 3 }}>
          {composerMode === 0 ? (
            /* Mode 0: Custom Studio Mission Prompt — clean Title + Prompt + Dispatch by default */
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <Box>
                <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 0.75 }}>
                  Initiative Title & Scope
                </Typography>
                <TextField
                  fullWidth
                  size='small'
                  placeholder='e.g., OAuth 2.1 PKCE Gateway with Biometric WebAuthn Attestation'
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                />
              </Box>

              <Box>
                <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 0.75 }}>
                  Strategic Prompt & Architectural Requirements
                </Typography>
                <TextField
                  fullWidth
                  multiline
                  rows={2.5}
                  placeholder='Describe the architectural goal, zero-trust constraints, or operational requirements for the AI team...'
                  value={customDescription}
                  onChange={(e) => setCustomDescription(e.target.value)}
                />
              </Box>

              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }}>
                <Typography variant='caption' color='text.secondary'>
                  Ctrl+Enter to dispatch &middot; {isHighImpact ? 'Human approval gate ON' : 'Autonomous delegation ON'}
                  {referenceIds.length > 0 ? ` · ${referenceIds.length} reference artifact(s)` : ''}
                </Typography>
                <Button
                  variant='contained'
                  color='primary'
                  size='medium'
                  disabled={!canDispatch}
                  title='Ctrl+Enter'
                  startIcon={teamBusy ? <AutoAwesomeRoundedIcon /> : <PlayArrowRoundedIcon />}
                  onClick={handleLaunchInitiative}
                  sx={{
                    px: 3,
                    py: 1,
                    fontWeight: 700,
                    textTransform: 'none',
                    borderRadius: '12px',
                    boxShadow: '0 4px 14px rgba(99, 102, 241, 0.35)',
                  }}
                >
                  {dispatchLabel}
                </Button>
              </Box>

              {/* Advanced options accordion: target dir, artifacts, quick missions, delegation, budget */}
              <Accordion
                data-testid='composer-advanced-accordion'
                expanded={advancedExpanded || invalidVerifyCommands.length > 0}
                onChange={(_e, exp) => setAdvancedExpanded(exp)}
                disableGutters
                elevation={0}
                sx={{
                  borderRadius: '14px !important',
                  border: '1px solid',
                  borderColor: 'divider',
                  backgroundColor: 'rgba(0, 0, 0, 0.18)',
                  '&:before': { display: 'none' },
                }}
              >
                <AccordionSummary expandIcon={<ExpandMoreRoundedIcon />}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <TuneRoundedIcon sx={{ fontSize: 18, color: 'text.secondary' }} />
                    <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                      Advanced options (directory, reference artifacts, budget, verification)
                    </Typography>
                  </Box>
                </AccordionSummary>
                <AccordionDetails sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <Box>
                    <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 0.75 }}>
                      Target Codebase Directory / Subsystem
                    </Typography>
                    <TextField
                      fullWidth
                      size='small'
                      placeholder='e.g. src, src/components, app, or .'
                      value={targetDirectory}
                      onChange={(e) => setTargetDirectory(e.target.value)}
                      InputProps={{
                        startAdornment: (
                          <InputAdornment position='start'>
                            <CodeRoundedIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                          </InputAdornment>
                        ),
                      }}
                    />
                    <Box sx={{ display: 'flex', gap: 0.5, mt: 0.75, flexWrap: 'wrap' }}>
                      {[...connectedProjectDirs.filter((d) => !d.startsWith('.') && d !== 'node_modules').slice(0, 5), '.'].map((dir) => (
                        <Chip
                          key={dir}
                          label={dir === '.' ? './ (root)' : dir}
                          size='small'
                          onClick={() => setTargetDirectory(dir)}
                          sx={{
                            fontSize: '0.68rem',
                            height: 20,
                            cursor: 'pointer',
                            backgroundColor: targetDirectory === dir ? 'rgba(99, 102, 241, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                            color: targetDirectory === dir ? 'primary.light' : 'text.secondary',
                          }}
                        />
                      ))}
                    </Box>
                  </Box>

                  <ArtifactReferencePicker value={referenceIds} onChange={setReferenceIds} />

                  <QuickSuggestions
                    kind='missions'
                    label='Quick Missions:'
                    fallback={presets}
                    max={4}
                    onPick={(mission) => {
                      applyPreset(mission);
                      if (mission.referenceArtifactIds?.length) {
                        setReferenceIds((ids) => [...new Set([...ids, ...mission.referenceArtifactIds!])].slice(0, MAX_REFERENCE_ARTIFACTS));
                      }
                    }}
                  />

                  <Grid container spacing={2} alignItems='center'>
                    <Grid size={{ xs: 12, sm: 6 }}>
                      <Paper
                        elevation={0}
                        sx={{
                          p: 1.5,
                          px: 2,
                          borderRadius: '12px',
                          backgroundColor: 'rgba(0, 0, 0, 0.2)',
                          border: '1px solid',
                          borderColor: 'divider',
                        }}
                      >
                        <FormControlLabel
                          control={
                            <Switch
                              checked={!isHighImpact}
                              onChange={(e) => setIsHighImpact(!e.target.checked)}
                              color='success'
                              inputProps={{ 'aria-label': 'Autonomous Delegation' }}
                            />
                          }
                          label={
                            <Box>
                              <Typography variant='subtitle2' sx={{ fontWeight: 700, fontSize: '0.85rem' }}>
                                Autonomous Delegation: {isHighImpact ? 'OFF' : 'ON'}
                              </Typography>
                              <Typography variant='caption' color='text.secondary'>
                                {isHighImpact
                                  ? 'Pauses for human signature before changes'
                                  : 'Runs start to finish with no human checkpoint'}
                              </Typography>
                            </Box>
                          }
                        />
                      </Paper>
                    </Grid>

                    <Grid size={{ xs: 12, sm: 6 }}>
                      <Paper
                        elevation={0}
                        sx={{
                          p: 1.5,
                          px: 2,
                          borderRadius: '12px',
                          backgroundColor: 'rgba(0, 0, 0, 0.2)',
                          border: '1px solid',
                          borderColor: 'divider',
                        }}
                      >
                        <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.5 }}>
                          <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary' }}>
                            FinOps Budget Cap:
                          </Typography>
                          <Typography variant='caption' sx={{ fontWeight: 800, color: 'primary.light' }}>
                            ${allocatedBudgetUsd.toLocaleString()} USD
                          </Typography>
                        </Box>
                        <Slider
                          value={allocatedBudgetUsd}
                          min={1000}
                          max={50000}
                          step={1000}
                          onChange={(_e, v) => setAllocatedBudgetUsd(v as number)}
                          size='small'
                          sx={{ py: 0.5 }}
                        />
                      </Paper>
                    </Grid>
                  </Grid>
                </AccordionDetails>
              </Accordion>
            </Box>
          ) : (
            /* Mode 1: Preset Catalog */
            <Grid container spacing={3} alignItems='center'>
              <Grid size={{ xs: 12, md: 8 }}>
                <FormControl fullWidth size='small'>
                  <InputLabel id='initiative-select-label'>Select a ready-made task</InputLabel>
                  <Select
                    labelId='initiative-select-label'
                    value={presets.length > 0 ? selectedPresetIndex : ''}
                    label='Select a ready-made task'
                    disabled={presets.length === 0}
                    onChange={(e) => setSelectedPresetIndex(Number(e.target.value))}
                  >
                    {presets.map((item, idx) => (
                      <MenuItem key={item.title} value={idx}>
                        {item.title}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
                {presets.length === 0 ? (
                  <Typography variant='body2' color='text.secondary' sx={{ mt: 1.5 }}>
                    {catalog ? 'The backend has no ready-made tasks configured. Write your own in the Studio Mission Prompt tab.' : 'Ready-made tasks are loaded from the backend, which is not reachable yet.'}
                  </Typography>
                ) : (
                  <>
                    <Typography variant='body2' color='text.secondary' sx={{ mt: 1.5 }}>
                      {presets[selectedPresetIndex]?.description}
                    </Typography>
                    <Box sx={{ display: 'flex', gap: 1, mt: 1.5, flexWrap: 'wrap' }}>
                      {presets[selectedPresetIndex]?.requestedBy && (
                        <Chip label={`Requested by: ${presets[selectedPresetIndex].requestedBy}`} size='small' variant='outlined' sx={{ fontSize: '0.75rem' }} />
                      )}
                      <Chip
                        label={presets[selectedPresetIndex]?.isHighImpact ? 'High Impact' : 'Standard'}
                        size='small'
                        color={presets[selectedPresetIndex]?.isHighImpact ? 'warning' : 'default'}
                        sx={{ fontSize: '0.75rem', fontWeight: 600 }}
                      />
                      <Chip
                        label={`Budget: $${presets[selectedPresetIndex]?.allocatedBudgetUsd?.toLocaleString() || 0}`}
                        size='small'
                        variant='outlined'
                        sx={{ fontSize: '0.75rem' }}
                      />
                      {presets[selectedPresetIndex]?.targetDirectory && (
                        <Chip label={`Target: ${presets[selectedPresetIndex].targetDirectory}`} size='small' sx={{ fontSize: '0.75rem', fontFamily: 'monospace' }} />
                      )}
                    </Box>
                  </>
                )}
              </Grid>

              <Grid size={{ xs: 12, md: 4 }} sx={{ display: 'flex', justifyContent: { xs: 'flex-start', md: 'flex-end' } }}>
                <Button
                  variant='contained'
                  color='primary'
                  size='large'
                  fullWidth
                  startIcon={teamBusy ? <AutoAwesomeRoundedIcon /> : <PlayArrowRoundedIcon />}
                  onClick={handleLaunchInitiative}
                  sx={{
                    py: 1.5,
                    fontWeight: 700,
                    textTransform: 'none',
                    borderRadius: '12px',
                    boxShadow: '0 4px 14px rgba(99, 102, 241, 0.35)',
                  }}
                >
                  {dispatchLabel}
                </Button>
              </Grid>
            </Grid>
          )}

          {/* Implementation & verification: tucked under Advanced in Calm mode, visible in War Room or on validation error */}
          <Collapse in={advancedExpanded || invalidVerifyCommands.length > 0}>
          <Box sx={{ mt: 2.5, pt: 2, borderTop: '1px solid', borderColor: 'divider', display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <TerminalRoundedIcon sx={{ fontSize: 18, color: 'primary.light' }} />
              <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                Implementation & Verification
              </Typography>
            </Box>
            <FormControlLabel
              control={<Switch checked={requireChanges} onChange={(e) => setRequireChanges(e.target.checked)} color='primary' />}
              label={
                <Box>
                  <Typography variant='subtitle2' sx={{ fontWeight: 700, fontSize: '0.85rem' }}>
                    Require code changes
                  </Typography>
                  <Typography variant='caption' color='text.secondary'>
                    {requireChanges
                      ? 'The Quality Gate fails if the engineering tier changes no files'
                      : 'A run that changes nothing can still pass the Quality Gate'}
                  </Typography>
                </Box>
              }
            />
            <TextField
              fullWidth
              multiline
              minRows={2}
              size='small'
              label='Verification commands (one per line)'
              placeholder='pnpm test'
              value={verifyText}
              onChange={(e) => {
                setVerifyEdited(true);
                setVerifyText(e.target.value);
              }}
              error={invalidVerifyCommands.length > 0}
              helperText={
                invalidVerifyCommands.length > 0
                  ? `Not allowed: ${invalidVerifyCommands.join(', ')}. Use "${describeVerificationPolicy(verification!)}".`
                  : verificationCommands.length === 0
                    ? 'Empty: nothing will be built or tested, so the gate reports "Tests: NOT RUN". Runs after the engineers finish; a failure rolls the changes back.'
                    : 'Runs in the connected codebase after the engineers finish; a failure rolls the changes back.'
              }
              slotProps={{ input: { sx: { fontFamily: 'monospace', fontSize: '0.85rem' } } }}
            />
            <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', alignItems: 'center' }}>
              <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary', mr: 0.5 }}>
                Add:
              </Typography>
              {verifySuggestions(verification).map((sub) => {
                const command = `${packageManagerOf(connectedProjectFiles) ?? 'npm'} ${sub}`;
                return (
                  <Chip
                    key={sub}
                    label={command}
                    size='small'
                    clickable
                    disabled={verificationCommands.includes(command)}
                    onClick={() => {
                      setVerifyEdited(true);
                      setVerifyText([...verificationCommands, command].join('\n'));
                    }}
                    sx={{ fontSize: '0.7rem', height: 20, fontFamily: 'monospace' }}
                  />
                );
              })}
            </Box>
          </Box>
          </Collapse>
        </Box>
      </Paper>

            {brief && (
              <Accordion
                data-testid='executive-brief-accordion'
                expanded={briefExpanded}
                onChange={(_e, exp) => setBriefExpanded(exp)}
                disableGutters
                elevation={0}
                sx={{
                  borderRadius: '16px !important',
                  border: '1px solid rgba(148, 163, 184, 0.14)',
                  backgroundColor: 'background.paper',
                  '&:before': { display: 'none' },
                }}
              >
                <AccordionSummary expandIcon={<ExpandMoreRoundedIcon />}>
                  <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                    Executive & Governance Briefing
                  </Typography>
                </AccordionSummary>
                <AccordionDetails sx={{ p: 0 }}>
                  <ExecutiveBriefCard />
                </AccordionDetails>
              </Accordion>
            )}
      {/* PRD and Architecture Spec Accordions */}
      {(prd || architectureSpec) && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {prd && (
            <Accordion
              defaultExpanded
              sx={{
                borderRadius: '16px !important',
                border: '1px solid',
                borderColor: 'divider',
                backgroundColor: 'background.paper',
                '&:before': { display: 'none' },
              }}
            >
              <AccordionSummary expandIcon={<ExpandMoreRoundedIcon />}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                  <AssignmentTurnedInRoundedIcon sx={{ color: 'primary.main' }} />
                  <Typography variant='subtitle1' sx={{ fontWeight: 700 }}>
                    Specification / Requirements Document: {prd.title}
                  </Typography>
                </Box>
              </AccordionSummary>
              <AccordionDetails>
                <Typography variant='body1' sx={{ mb: 2, color: 'text.secondary' }}>
                  {prd.executiveSummary}
                </Typography>
                <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 1 }}>
                  User Stories:
                </Typography>
                <Box component='ul' sx={{ pl: 3, m: 0, mb: 2 }}>
                  {prd.userStories.map((story, i) => (
                    <Typography component='li' variant='body2' key={i} sx={{ mb: 0.5 }}>
                      {story}
                    </Typography>
                  ))}
                </Box>
                <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 1 }}>
                  Acceptance Criteria:
                </Typography>
                <Box component='ul' sx={{ pl: 3, m: 0 }}>
                  {prd.acceptanceCriteria.map((crit, i) => (
                    <Typography component='li' variant='body2' key={i} sx={{ mb: 0.5 }}>
                      {crit}
                    </Typography>
                  ))}
                </Box>
              </AccordionDetails>
            </Accordion>
          )}

          {architectureSpec && (
            <Accordion
              defaultExpanded
              sx={{
                borderRadius: '16px !important',
                border: '1px solid',
                borderColor: 'divider',
                backgroundColor: 'background.paper',
                '&:before': { display: 'none' },
              }}
            >
              <AccordionSummary expandIcon={<ExpandMoreRoundedIcon />}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                  <AccountTreeRoundedIcon sx={{ color: 'info.main' }} />
                  <Typography variant='subtitle1' sx={{ fontWeight: 700 }}>
                    Lead System Architecture Specification
                  </Typography>
                </Box>
              </AccordionSummary>
              <AccordionDetails>
                <Typography variant='body2' sx={{ mb: 2 }}>
                  {architectureSpec.interfaceSpecifications}
                </Typography>
                <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 1 }}>
                  Impacted Subsystems:
                </Typography>
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 2 }}>
                  {architectureSpec.subsystemsImpacted.map((sub, i) => (
                    <Chip key={i} label={sub} size='small' variant='outlined' />
                  ))}
                </Box>
                <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 1 }}>
                  Engineering Directives:
                </Typography>
                <Box component='ul' sx={{ pl: 3, m: 0 }}>
                  {architectureSpec.engineeringDirectives.map((dir, i) => (
                    <Typography component='li' variant='body2' key={i} sx={{ mb: 0.5 }}>
                      {dir}
                    </Typography>
                  ))}
                </Box>
              </AccordionDetails>
            </Accordion>
          )}
        </Box>
      )}

          </Box>
        </Grid>
        <Grid size={{ xs: 12, lg: 4 }} sx={{ position: { lg: 'sticky' }, top: { lg: 88 } }}>
          <AdkPipelineTracker defaultCollapsed={isCalm} />
        </Grid>
      </Grid>

      {/* Workspace tools: memory, artifacts, code graph and live logs share one collapsible tabbed panel */}
      <Box ref={toolsRef} data-testid='workspace-tools-deck'>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid', borderColor: 'divider', mb: toolsExpanded ? 2 : 0 }}>
          <Tabs
            value={toolsExpanded ? toolsTab : false}
            onChange={(_e, v) => {
              setToolsTab(v);
              setToolsExpanded(true);
            }}
            variant='scrollable'
            aria-label='Workspace tools'
            sx={{ minHeight: 48 }}
          >
            <Tab icon={<StorageRoundedIcon sx={{ fontSize: 18 }} />} iconPosition='start' label='Agent Memory' sx={{ minHeight: 48 }} />
            <Tab
              icon={<DescriptionRoundedIcon sx={{ fontSize: 18 }} />}
              iconPosition='start'
              label={
                <Badge color='primary' badgeContent={artifacts.length} max={99} sx={{ '& .MuiBadge-badge': { right: -14, top: 2 } }}>
                  <span>Agent Artifacts</span>
                </Badge>
              }
              sx={{ minHeight: 48, pr: 3 }}
            />
            <Tab icon={<AccountTreeRoundedIcon sx={{ fontSize: 18 }} />} iconPosition='start' label='Code Graph' sx={{ minHeight: 48 }} />
            <Tab
              icon={<TerminalRoundedIcon sx={{ fontSize: 18 }} />}
              iconPosition='start'
              label={
                <Badge color='primary' badgeContent={logCount} max={99} sx={{ '& .MuiBadge-badge': { right: -14, top: 2 } }}>
                  <span>Live Logs</span>
                </Badge>
              }
              sx={{ minHeight: 48, pr: 3 }}
            />
          </Tabs>
          <Button
            data-testid='workspace-tools-toggle'
            size='small'
            color='inherit'
            endIcon={toolsExpanded ? <ExpandLessRoundedIcon fontSize='small' /> : <ExpandMoreRoundedIcon fontSize='small' />}
            onClick={() => setToolsExpanded((v) => !v)}
            sx={{ flexShrink: 0, ml: 1, fontSize: '0.74rem' }}
          >
            {toolsExpanded ? 'Collapse' : 'Expand'}
          </Button>
        </Box>
        <Collapse in={toolsExpanded}>
          {toolsTab === 0 && <MnemoryHubCard />}
          {toolsTab === 1 && <ArtifactsHubCard onUseInTask={(a) => useArtifactInTask(a.artifactId)} onCreateTask={(a) => void handleCreateTaskFromArtifact(a)} />}
          {toolsTab === 2 && <GraphifyExplorerCard />}
          {toolsTab === 3 && <SanitizedLogViewer />}
        </Collapse>
      </Box>
    </Box>
  );
};

export default MissionControlScreen;
