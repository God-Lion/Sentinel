import React, { useState, useEffect, useMemo } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import InputAdornment from '@mui/material/InputAdornment';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import Alert from '@mui/material/Alert';
import Grid from '@mui/material/Grid';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import AutoStoriesRoundedIcon from '@mui/icons-material/AutoStoriesRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import AddCircleOutlineRoundedIcon from '@mui/icons-material/AddCircleOutlineRounded';
import EditRoundedIcon from '@mui/icons-material/EditRounded';
import HistoryRoundedIcon from '@mui/icons-material/HistoryRounded';
import VisibilityRoundedIcon from '@mui/icons-material/VisibilityRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import PlaylistAddRoundedIcon from '@mui/icons-material/PlaylistAddRounded';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import PersonRoundedIcon from '@mui/icons-material/PersonRounded';
import UpdateRoundedIcon from '@mui/icons-material/UpdateRounded';
import TagRoundedIcon from '@mui/icons-material/TagRounded';
import AssignmentRoundedIcon from '@mui/icons-material/AssignmentRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';
import { taskIdOf } from '../data/taskLinks.js';
import type { MnemoryArtifact, MnemoryArtifactEdit } from '../../profiles/shared/mnemory_types.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { stripMarkdown } from '../utils/markdown.js';
import type { Catalog } from '../../core/server/catalog.js';
import { agentOptions, resolveAgent, sameAgent, type AgentDisplay } from '../data/agentDirectory.js';

export const DEFAULT_VISIBLE_ARTIFACTS = 6;

/** The agent an artifact is attributed to when the studio itself saves it. */
const STUDIO_AGENT_ID = 'corporate-matrix-studio';

/** Label and colours for a stored agent id, read from the backend catalog. */
export const getAgentDisplay = (id?: string, catalog: Catalog | null = null): AgentDisplay => resolveAgent(catalog, id);

const relTime = (iso?: string) => {
  if (!iso) return 'recently';
  const diffSec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
};

/** The Board task a run's artifact belongs to; opens that task's details. Nothing for an artifact made by hand. */
const TaskLink: React.FC<{ taskId?: string }> = ({ taskId }) => {
  const task = useTaskBoardStore((s) => s.tasks.find((t) => t.id === taskId));
  const openTask = useTaskBoardStore((s) => s.openTask);
  if (!taskId) return null;
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: '0.72rem' }}>
      <AssignmentRoundedIcon sx={{ fontSize: 14, color: 'text.disabled' }} />
      <Typography variant='caption' color='text.secondary'>
        Task:
      </Typography>
      <Chip
        label={task?.title ?? taskId}
        title={task ? taskId : 'This task is no longer on the Board'}
        size='small'
        variant='outlined'
        color='secondary'
        clickable={Boolean(task)}
        onClick={task ? (e) => { e.stopPropagation(); openTask(taskId); } : undefined}
        sx={{ height: 18, fontSize: '0.68rem', fontWeight: 700, maxWidth: 220 }}
      />
    </Box>
  );
};

interface HubProps {
  /** Pre-fills the mission composer with this artifact attached, for a title/prompt the operator wants to edit first. Without it the action is not offered. */
  onUseInTask?: (artifact: MnemoryArtifact) => void;
  /** Files and dispatches a task from this artifact immediately, with no composer step. Without it the action is not offered. */
  onCreateTask?: (artifact: MnemoryArtifact) => void;
}

export const ArtifactsHubCard: React.FC<HubProps> = ({ onUseInTask, onCreateTask }) => {
  const artifacts = useAgentPipelineStore((state) => state.artifacts);
  const isLoadingArtifacts = useAgentPipelineStore((state) => state.isLoadingArtifacts);
  const selectedArtifact = useAgentPipelineStore((state) => state.selectedArtifact);
  const artifactFilterAgent = useAgentPipelineStore((state) => state.artifactFilterAgent);
  const artifactSearchQuery = useAgentPipelineStore((state) => state.artifactSearchQuery);
  const refreshArtifacts = useAgentPipelineStore((state) => state.refreshArtifacts);
  const saveArtifact = useAgentPipelineStore((state) => state.saveArtifact);
  const selectArtifact = useAgentPipelineStore((state) => state.selectArtifact);
  const setArtifactFilterAgent = useAgentPipelineStore((state) => state.setArtifactFilterAgent);
  const setArtifactSearchQuery = useAgentPipelineStore((state) => state.setArtifactSearchQuery);
  const deleteArtifact = useAgentPipelineStore((state) => state.deleteArtifact);
  const artifactsError = useAgentPipelineStore((state) => state.artifactsError);
  const catalog = useAgentPipelineStore((state) => state.catalog);
  const display = (id?: string) => resolveAgent(catalog, id);

  // Modal State: Create / Edit
  const [openModal, setOpenModal] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [modalArtifactId, setModalArtifactId] = useState('');
  const [modalTitle, setModalTitle] = useState('');
  const [modalContent, setModalContent] = useState('');
  const [modalTags, setModalTags] = useState('');
  const [modalAgentId, setModalAgentId] = useState(STUDIO_AGENT_ID);
  const [modalChangeSummary, setModalChangeSummary] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState(false);

  // History Drawer State & density cap
  const [historyArtifact, setHistoryArtifact] = useState<MnemoryArtifact | null>(null);
  const [showAllArtifacts, setShowAllArtifacts] = useState(false);

  useEffect(() => {
    refreshArtifacts();
  }, [refreshArtifacts]);

  // Every agent the backend defines, plus any agent the stored artifacts already name, so nothing is unfilterable
  const filterOptions = useMemo(() => {
    const named = artifacts.flatMap((a) => [a.createdBy, a.agentId, a.lastEditedBy, ...(a.editHistory ?? []).map((e) => e.agentId)]);
    return [{ id: 'all', label: 'All Author & Editor Agents' }, ...agentOptions(catalog, named)];
  }, [catalog, artifacts]);
  const actorOptions = useMemo(() => agentOptions(catalog, [modalAgentId]), [catalog, modalAgentId]);

  const handleOpenCreate = () => {
    setIsEditing(false);
    setModalArtifactId('');
    setModalTitle('');
    setModalContent('');
    setModalTags('spec, enterprise, v1');
    setModalAgentId(catalog?.agents[0]?.definition ?? STUDIO_AGENT_ID);
    setModalChangeSummary('');
    setSaveError(null);
    setOpenModal(true);
  };

  const handleOpenEdit = (artifact: MnemoryArtifact) => {
    setIsEditing(true);
    setModalArtifactId(artifact.artifactId);
    setModalTitle(artifact.title);
    setModalContent(artifact.content);
    setModalTags((artifact.tags || []).join(', '));
    // Default to last editor or a relevant reviewer
    setModalAgentId(artifact.lastEditedBy || artifact.createdBy || artifact.agentId || catalog?.agents[0]?.definition || STUDIO_AGENT_ID);
    setModalChangeSummary('');
    setSaveError(null);
    setOpenModal(true);
  };

  const handleSave = async () => {
    if (!modalTitle.trim() || !modalContent.trim()) return;
    setIsSaving(true);
    setSaveError(null);
    try {
      const tagList = modalTags
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);

      await saveArtifact({
        artifactId: isEditing ? modalArtifactId : undefined,
        title: modalTitle.trim(),
        content: modalContent.trim(),
        tags: tagList,
        agentId: modalAgentId,
        changeSummary: modalChangeSummary.trim() || (isEditing ? `Updated by ${modalAgentId}` : 'Initial generation'),
      });
      setOpenModal(false);
    } catch (err) {
      // Stay open with what was typed, and say why the backend refused
      setSaveError((err as { message?: string })?.message ?? String(err));
    } finally {
      setIsSaving(false);
    }
  };

  const handleCopy = async (text: string) => {
    if (!(await copyToClipboard(text))) return;
    setCopyFeedback(true);
    setTimeout(() => setCopyFeedback(false), 2000);
  };

  // Filtered artifacts
  const filteredArtifacts = artifacts.filter((a) => {
    const creator = a.createdBy || a.agentId || '';
    const editor = a.lastEditedBy || '';
    const hasHistoryAgent = a.editHistory?.some((e) => sameAgent(catalog, e.agentId, artifactFilterAgent));

    const matchesAgent =
      artifactFilterAgent === 'all' ||
      sameAgent(catalog, creator, artifactFilterAgent) ||
      sameAgent(catalog, editor, artifactFilterAgent) ||
      Boolean(hasHistoryAgent);

    const q = artifactSearchQuery.trim().toLowerCase();
    const matchesSearch =
      !q ||
      a.title.toLowerCase().includes(q) ||
      a.content.toLowerCase().includes(q) ||
      a.tags?.some((t) => t.toLowerCase().includes(q));

    return matchesAgent && matchesSearch;
  });

  return (
    <Paper
      elevation={0}
      sx={{
        p: { xs: 2.5, md: 3.5 },
        borderRadius: '20px',
        border: '1px solid',
        borderColor: 'rgba(129, 140, 248, 0.25)',
        background: 'linear-gradient(135deg, rgba(30, 41, 59, 0.7) 0%, rgba(15, 23, 42, 0.85) 100%)',
        backdropFilter: 'blur(16px)',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.35)',
      }}
    >
      {/* Header Banner */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2, mb: 3 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <Box
            sx={{
              width: 44,
              height: 44,
              borderRadius: '12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'linear-gradient(135deg, #0ea5e9 0%, #6366f1 100%)',
              color: '#ffffff',
              boxShadow: '0 4px 12px rgba(14, 165, 233, 0.4)',
            }}
          >
            <AutoStoriesRoundedIcon sx={{ fontSize: 28 }} />
          </Box>
          <Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
              <Typography variant='h6' sx={{ fontWeight: 800, letterSpacing: '-0.01em' }}>
                Agent Artifacts &amp; Deliverables Hub
              </Typography>
              <Chip
                label={`Total: ${artifacts.length}`}
                size='small'
                color='primary'
                variant='outlined'
                sx={{ fontSize: '0.7rem', fontWeight: 700 }}
              />
              <Chip
                label='Tier-2 Mnemory Storage'
                size='small'
                color='info'
                sx={{ fontSize: '0.7rem', fontWeight: 700 }}
              />
            </Box>
            <Typography variant='caption' sx={{ color: 'text.secondary' }}>
              PRDs, architecture blueprints, design tokens &amp; code specifications generated and edited by agents
            </Typography>
          </Box>
        </Box>

        {/* Action Buttons */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
          <Button
            size='small'
            variant='outlined'
            startIcon={isLoadingArtifacts ? <CircularProgress size={14} /> : <SyncRoundedIcon />}
            onClick={() => refreshArtifacts()}
            sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem' }}
          >
            Refresh
          </Button>

          <Button
            size='small'
            variant='contained'
            color='primary'
            startIcon={<AddCircleOutlineRoundedIcon />}
            onClick={handleOpenCreate}
            sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem', fontWeight: 700 }}
          >
            Create Artifact
          </Button>
        </Box>
      </Box>

      {artifactsError && (
        <Alert
          severity='error'
          action={
            <Button color='inherit' size='small' onClick={() => refreshArtifacts()}>
              Try again
            </Button>
          }
          sx={{ mb: 2.5, borderRadius: '12px' }}
        >
          {artifactsError}
        </Alert>
      )}

      {/* Filter and Search Bar */}
      <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', mb: 3, alignItems: 'center' }}>
        <TextField
          size='small'
          placeholder='Search artifacts by title, tag, or content...'
          value={artifactSearchQuery}
          onChange={(e) => setArtifactSearchQuery(e.target.value)}
          sx={{ flexGrow: 1, minWidth: 260 }}
          InputProps={{
            startAdornment: (
              <InputAdornment position='start'>
                <SearchRoundedIcon sx={{ color: 'text.secondary', fontSize: 20 }} />
              </InputAdornment>
            ),
          }}
        />

        <FormControl size='small' sx={{ minWidth: 220 }}>
          <InputLabel id='agent-filter-label'>Filter by Agent</InputLabel>
          <Select
            labelId='agent-filter-label'
            value={artifactFilterAgent}
            label='Filter by Agent'
            onChange={(e) => setArtifactFilterAgent(e.target.value)}
          >
            {filterOptions.map((opt) => (
              <MenuItem key={opt.id} value={opt.id}>
                {opt.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      </Box>

      {/* Artifacts Grid */}
      {filteredArtifacts.length === 0 ? (
        <Box
          sx={{
            py: 6,
            textAlign: 'center',
            borderRadius: '16px',
            border: '1px dashed rgba(148, 163, 184, 0.2)',
            bgcolor: 'rgba(0, 0, 0, 0.2)',
          }}
        >
          {isLoadingArtifacts ? (
            <CircularProgress size={28} aria-label='Loading artifacts' sx={{ mb: 1.5 }} />
          ) : (
            <AutoStoriesRoundedIcon sx={{ fontSize: 48, color: 'text.secondary', mb: 1.5, opacity: 0.5 }} />
          )}
          <Typography variant='subtitle1' sx={{ fontWeight: 700 }}>
            {isLoadingArtifacts ? 'Loading artifacts...' : 'No artifacts found'}
          </Typography>
          <Typography variant='body2' color='text.secondary' sx={{ mb: 2 }}>
            {artifacts.length === 0
              ? 'No artifacts have been generated or stored yet. They appear here as runs produce them, or when you create one.'
              : 'No artifacts matched your search and filter criteria.'}
          </Typography>
        </Box>
      ) : (
        <>
        <Grid container spacing={2}>
          {(showAllArtifacts ? filteredArtifacts : filteredArtifacts.slice(0, DEFAULT_VISIBLE_ARTIFACTS)).map((art) => {
            const creator = display(art.createdBy || art.agentId);
            const editor = display(art.lastEditedBy || art.createdBy || art.agentId);
            const isMultiEditor = art.lastEditedBy && art.lastEditedBy !== (art.createdBy || art.agentId);
            const version = art.version || 1;
            const preview = stripMarkdown(art.content).replace(/\s+/g, ' ').trim();

            return (
              <Grid key={art.artifactId} size={{ xs: 12, md: 6 }}>
                <Paper
                  elevation={0}
                  onClick={() => selectArtifact(art)}
                  sx={{
                    p: 2,
                    height: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                    borderRadius: '14px',
                    border: '1px solid rgba(148, 163, 184, 0.14)',
                    background: 'rgba(15, 23, 42, 0.55)',
                    backdropFilter: 'blur(12px)',
                    cursor: 'pointer',
                    transition: 'border-color 0.2s ease-in-out',
                    '&:hover': {
                      borderColor: 'rgba(129, 140, 248, 0.42)',
                    },
                  }}
                >
                  {/* Top Bar: Version & Quick Actions */}
                  <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1.5 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Chip
                        label={`v${version}`}
                        size='small'
                        color={version > 1 ? 'info' : 'default'}
                        sx={{ fontWeight: 800, fontSize: '0.7rem', height: 22 }}
                      />
                      <Typography variant='caption' sx={{ fontFamily: 'monospace', color: 'text.secondary' }}>
                        {art.artifactId}
                      </Typography>
                    </Box>

                    <Box sx={{ display: 'flex', gap: 0.5 }} onClick={(e) => e.stopPropagation()}>
                      {onCreateTask && (
                        <Tooltip title='Create Task: files and dispatches a task from this artifact right away'>
                          <IconButton
                            size='small'
                            aria-label={`Create a task from ${art.title}`}
                            onClick={() => onCreateTask(art)}
                            sx={{ color: 'text.secondary', '&:hover': { color: 'primary.light' } }}
                          >
                            <RocketLaunchRoundedIcon fontSize='small' />
                          </IconButton>
                        </Tooltip>
                      )}
                      {onUseInTask && (
                        <Tooltip title='Use in a new task: pre-fills the mission composer so you can edit it first'>
                          <IconButton
                            size='small'
                            aria-label={`Use ${art.title} in a new task`}
                            onClick={() => onUseInTask(art)}
                            sx={{ color: 'text.secondary', '&:hover': { color: 'success.main' } }}
                          >
                            <PlaylistAddRoundedIcon fontSize='small' />
                          </IconButton>
                        </Tooltip>
                      )}
                      {art.editHistory && art.editHistory.length > 0 && (
                        <Tooltip title='View Revision History'>
                          <IconButton
                            size='small'
                            onClick={() => setHistoryArtifact(art)}
                            sx={{ color: 'text.secondary', '&:hover': { color: 'info.main' } }}
                          >
                            <HistoryRoundedIcon fontSize='small' />
                          </IconButton>
                        </Tooltip>
                      )}
                      <Tooltip title='Edit Artifact (Attribute Agent)'>
                        <IconButton
                          size='small'
                          onClick={() => handleOpenEdit(art)}
                          sx={{ color: 'text.secondary', '&:hover': { color: 'primary.light' } }}
                        >
                          <EditRoundedIcon fontSize='small' />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title='Delete'>
                        <IconButton
                          size='small'
                          onClick={() => deleteArtifact(art.artifactId)}
                          sx={{ color: 'text.secondary', '&:hover': { color: 'error.main' } }}
                        >
                          <DeleteOutlineRoundedIcon fontSize='small' />
                        </IconButton>
                      </Tooltip>
                    </Box>
                  </Box>

                  {/* Title */}
                  <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 1, lineHeight: 1.3 }}>
                    {art.title}
                  </Typography>

                  {/* Preview Content */}
                  <Typography
                    variant='body2'
                    color='text.secondary'
                    sx={{
                      display: '-webkit-box',
                      WebkitLineClamp: 3,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                      mb: 2,
                      flexGrow: 1,
                      fontFamily: 'sans-serif',
                      fontSize: '0.82rem',
                    }}
                  >
                    {preview}
                  </Typography>

                  {/* Tags */}
                  {art.tags && art.tags.length > 0 && (
                    <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mb: 2 }}>
                      {art.tags.slice(0, 3).map((tag) => (
                        <Chip
                          key={tag}
                          label={`#${tag}`}
                          size='small'
                          variant='outlined'
                          sx={{ fontSize: '0.65rem', height: 20 }}
                        />
                      ))}
                      {art.tags.length > 3 && (
                        <Typography variant='caption' color='text.secondary' sx={{ alignSelf: 'center' }}>
                          +{art.tags.length - 3}
                        </Typography>
                      )}
                    </Box>
                  )}

                  <Divider sx={{ my: 1, borderColor: 'rgba(255, 255, 255, 0.05)' }} />

                  {/* Creator and Editor Attribution Badges */}
                  <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                    {/* Creator */}
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.72rem' }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                        <PersonRoundedIcon sx={{ fontSize: 14, color: 'text.disabled' }} />
                        <Typography variant='caption' color='text.secondary'>
                          Created by:
                        </Typography>
                        <Chip
                          label={creator.label}
                          size='small'
                          color={creator.color}
                          variant='outlined'
                          sx={{ height: 18, fontSize: '0.68rem', fontWeight: 700 }}
                        />
                      </Box>
                      <Typography variant='caption' color='text.disabled'>
                        {relTime(art.createdAt)}
                      </Typography>
                    </Box>

                    {/* Editor (if different or updated) */}
                    {isMultiEditor ? (
                      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.72rem' }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                          <UpdateRoundedIcon sx={{ fontSize: 14, color: 'info.main' }} />
                          <Typography variant='caption' color='text.secondary'>
                            Last edit by:
                          </Typography>
                          <Chip
                            label={editor.label}
                            size='small'
                            color={editor.color}
                            sx={{ height: 18, fontSize: '0.68rem', fontWeight: 700 }}
                          />
                        </Box>
                        <Typography variant='caption' color='info.light'>
                          {relTime(art.updatedAt)}
                        </Typography>
                      </Box>
                    ) : (
                      art.updatedAt &&
                      art.updatedAt !== art.createdAt && (
                        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.72rem' }}>
                          <Typography variant='caption' color='text.disabled'>
                            Updated
                          </Typography>
                          <Typography variant='caption' color='text.disabled'>
                            {relTime(art.updatedAt)}
                          </Typography>
                        </Box>
                      )
                    )}

                    <TaskLink taskId={taskIdOf(art)} />
                  </Box>
                </Paper>
              </Grid>
            );
          })}
        </Grid>
        {filteredArtifacts.length > DEFAULT_VISIBLE_ARTIFACTS && (
          <Box sx={{ display: 'flex', justifyContent: 'center', mt: 2 }}>
            <Button
              data-testid='artifacts-show-all-toggle'
              size='small'
              variant='outlined'
              color='inherit'
              onClick={() => setShowAllArtifacts((v) => !v)}
              sx={{ borderColor: 'rgba(148, 163, 184, 0.25)', fontSize: '0.78rem' }}
            >
              {showAllArtifacts ? `Show fewer (${DEFAULT_VISIBLE_ARTIFACTS})` : `Show all (${filteredArtifacts.length})`}
            </Button>
          </Box>
        )}
        </>
      )}

      {/* Artifact Reader Drawer */}
      <Drawer
        anchor='right'
        open={Boolean(selectedArtifact)}
        onClose={() => selectArtifact(null)}
        slotProps={{
          paper: {
            sx: {
              width: { xs: '100%', sm: 620 },
              p: 3,
              backgroundColor: '#0b1220',
              backgroundImage: 'none',
              borderLeft: '1px solid rgba(129, 140, 248, 0.2)',
            },
          },
        }}
      >
        {selectedArtifact && (
          <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            {/* Drawer Header */}
            <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', mb: 2 }}>
              <Box sx={{ minWidth: 0, flexGrow: 1 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1, flexWrap: 'wrap' }}>
                  <Chip
                    label={`Revision v${selectedArtifact.version || 1}`}
                    size='small'
                    color='info'
                    sx={{ fontWeight: 800 }}
                  />
                  <Chip
                    label={selectedArtifact.artifactId}
                    size='small'
                    variant='outlined'
                    sx={{ fontFamily: 'monospace', fontSize: '0.7rem' }}
                  />
                </Box>
                <Typography variant='h6' sx={{ fontWeight: 800, lineHeight: 1.25 }}>
                  {selectedArtifact.title}
                </Typography>
              </Box>

              <Box sx={{ display: 'flex', gap: 0.5 }}>
                <Tooltip title={copyFeedback ? 'Copied!' : 'Copy Content'}>
                  <IconButton size='small' onClick={() => handleCopy(selectedArtifact.content)}>
                    {copyFeedback ? <CheckCircleRoundedIcon fontSize='small' color='success' /> : <ContentCopyRoundedIcon fontSize='small' />}
                  </IconButton>
                </Tooltip>
                {onCreateTask && (
                  <Tooltip title='Create Task: files and dispatches a task from this artifact right away'>
                    <IconButton
                      size='small'
                      aria-label='Create a task from this artifact'
                      onClick={() => {
                        onCreateTask(selectedArtifact);
                        selectArtifact(null);
                      }}
                    >
                      <RocketLaunchRoundedIcon fontSize='small' />
                    </IconButton>
                  </Tooltip>
                )}
                {onUseInTask && (
                  <Tooltip title='Use in a new task: pre-fills the mission composer so you can edit it first'>
                    <IconButton
                      size='small'
                      aria-label='Use in a new task'
                      onClick={() => {
                        onUseInTask(selectedArtifact);
                        selectArtifact(null);
                      }}
                    >
                      <PlaylistAddRoundedIcon fontSize='small' />
                    </IconButton>
                  </Tooltip>
                )}
                <Tooltip title='Edit'>
                  <IconButton size='small' onClick={() => handleOpenEdit(selectedArtifact)}>
                    <EditRoundedIcon fontSize='small' />
                  </IconButton>
                </Tooltip>
                <IconButton size='small' onClick={() => selectArtifact(null)}>
                  <CloseRoundedIcon fontSize='small' />
                </IconButton>
              </Box>
            </Box>

            <Divider sx={{ mb: 2, borderColor: 'rgba(255, 255, 255, 0.08)' }} />

            {/* Attribution Banner in Reader */}
            <Paper
              elevation={0}
              sx={{
                p: 2,
                mb: 2.5,
                borderRadius: '12px',
                border: '1px solid rgba(255, 255, 255, 0.06)',
                bgcolor: 'rgba(15, 23, 42, 0.8)',
              }}
            >
              <Typography variant='caption' sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: 'text.secondary', display: 'block', mb: 1 }}>
                Agent Attribution &amp; Audit Trail
              </Typography>
              <Grid container spacing={1.5}>
                <Grid size={{ xs: 6 }}>
                  <Typography variant='caption' color='text.secondary' display='block'>
                    Original Author:
                  </Typography>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mt: 0.5 }}>
                    <PersonRoundedIcon sx={{ fontSize: 16, color: 'primary.light' }} />
                    <Chip
                      label={display(selectedArtifact.createdBy || selectedArtifact.agentId).label}
                      size='small'
                      color={display(selectedArtifact.createdBy || selectedArtifact.agentId).color}
                      variant='outlined'
                      sx={{ fontWeight: 700, height: 22 }}
                    />
                  </Box>
                  <Typography variant='caption' color='text.disabled' sx={{ display: 'block', mt: 0.5 }}>
                    Created {new Date(selectedArtifact.createdAt).toLocaleString()}
                  </Typography>
                </Grid>

                <Grid size={{ xs: 6 }}>
                  <Typography variant='caption' color='text.secondary' display='block'>
                    Last Modified By:
                  </Typography>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mt: 0.5 }}>
                    <UpdateRoundedIcon sx={{ fontSize: 16, color: 'info.main' }} />
                    <Chip
                      label={display(selectedArtifact.lastEditedBy || selectedArtifact.createdBy || selectedArtifact.agentId).label}
                      size='small'
                      color={display(selectedArtifact.lastEditedBy || selectedArtifact.createdBy || selectedArtifact.agentId).color}
                      sx={{ fontWeight: 700, height: 22 }}
                    />
                  </Box>
                  <Typography variant='caption' color='text.disabled' sx={{ display: 'block', mt: 0.5 }}>
                    Updated {new Date(selectedArtifact.updatedAt || selectedArtifact.createdAt).toLocaleString()}
                  </Typography>
                </Grid>
              </Grid>

              <Box sx={{ mt: 1.5 }}>
                <TaskLink taskId={taskIdOf(selectedArtifact)} />
              </Box>

              {/* Tags in reader */}
              {selectedArtifact.tags && selectedArtifact.tags.length > 0 && (
                <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mt: 1.5 }}>
                  {selectedArtifact.tags.map((t) => (
                    <Chip key={t} label={`#${t}`} size='small' sx={{ fontSize: '0.7rem', height: 20 }} />
                  ))}
                </Box>
              )}
            </Paper>

            {/* Content Display */}
            <Typography variant='caption' sx={{ fontWeight: 700, textTransform: 'uppercase', color: 'text.secondary', mb: 1, display: 'block' }}>
              Artifact Specification Document
            </Typography>
            <Box
              component='pre'
              sx={{
                flexGrow: 1,
                overflow: 'auto',
                p: 2,
                borderRadius: '12px',
                bgcolor: 'rgba(0, 0, 0, 0.45)',
                border: '1px solid rgba(255, 255, 255, 0.05)',
                color: '#f8fafc',
                fontSize: '0.85rem',
                fontFamily: 'monospace',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                m: 0,
              }}
            >
              {selectedArtifact.content}
            </Box>

            {/* Quick history toggle at bottom */}
            {selectedArtifact.editHistory && selectedArtifact.editHistory.length > 0 && (
              <Box sx={{ mt: 2, display: 'flex', justifyContent: 'flex-end' }}>
                <Button
                  size='small'
                  variant='outlined'
                  startIcon={<HistoryRoundedIcon />}
                  onClick={() => setHistoryArtifact(selectedArtifact)}
                  sx={{ textTransform: 'none', borderRadius: '10px' }}
                >
                  View Revision History ({selectedArtifact.editHistory.length})
                </Button>
              </Box>
            )}
          </Box>
        )}
      </Drawer>

      {/* Revision History Modal */}
      <Dialog
        open={Boolean(historyArtifact)}
        onClose={() => setHistoryArtifact(null)}
        maxWidth='sm'
        fullWidth
        slotProps={{
          paper: {
            sx: {
              borderRadius: '16px',
              backgroundColor: '#0f172a',
              backgroundImage: 'none',
              border: '1px solid rgba(129, 140, 248, 0.25)',
            },
          },
        }}
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <HistoryRoundedIcon sx={{ color: 'info.main' }} />
            <Typography variant='h6' sx={{ fontWeight: 700 }}>
              Revision History: {historyArtifact?.title}
            </Typography>
          </Box>
          <IconButton size='small' onClick={() => setHistoryArtifact(null)}>
            <CloseRoundedIcon fontSize='small' />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers sx={{ borderColor: 'rgba(255, 255, 255, 0.08)' }}>
          {historyArtifact?.editHistory && historyArtifact.editHistory.length > 0 ? (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {historyArtifact.editHistory.map((item, idx) => {
                const agent = display(item.agentId);
                return (
                  <Paper
                    key={idx}
                    elevation={0}
                    sx={{
                      p: 2,
                      borderRadius: '12px',
                      border: '1px solid rgba(255, 255, 255, 0.06)',
                      bgcolor: 'rgba(0, 0, 0, 0.25)',
                    }}
                  >
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <Chip
                          label={`Rev ${idx + 1}`}
                          size='small'
                          color={idx === 0 ? 'default' : 'primary'}
                          sx={{ height: 20, fontSize: '0.68rem', fontWeight: 800 }}
                        />
                        <Chip
                          label={agent.label}
                          size='small'
                          color={agent.color}
                          variant='outlined'
                          sx={{ height: 20, fontSize: '0.68rem', fontWeight: 700 }}
                        />
                      </Box>
                      <Typography variant='caption' color='text.secondary'>
                        {new Date(item.editedAt).toLocaleString()}
                      </Typography>
                    </Box>
                    <Typography variant='body2' sx={{ color: 'text.primary', fontSize: '0.85rem' }}>
                      {item.changeSummary || 'No change summary recorded'}
                    </Typography>
                  </Paper>
                );
              })}
            </Box>
          ) : (
            <Typography variant='body2' color='text.secondary'>
              No edit history entries recorded.
            </Typography>
          )}
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setHistoryArtifact(null)}>Close</Button>
        </DialogActions>
      </Dialog>

      {/* Create / Edit Artifact Modal */}
      <Dialog
        open={openModal}
        onClose={() => setOpenModal(false)}
        maxWidth='md'
        fullWidth
        slotProps={{
          paper: {
            sx: {
              borderRadius: '16px',
              backgroundColor: '#0f172a',
              backgroundImage: 'none',
              border: '1px solid rgba(129, 140, 248, 0.3)',
            },
          },
        }}
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant='h6' sx={{ fontWeight: 800 }}>
            {isEditing ? `Edit Artifact: ${modalTitle}` : 'Create New Agent Artifact'}
          </Typography>
          <IconButton size='small' onClick={() => setOpenModal(false)}>
            <CloseRoundedIcon fontSize='small' />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers sx={{ borderColor: 'rgba(255, 255, 255, 0.08)', display: 'flex', flexDirection: 'column', gap: 2.5 }}>
          {saveError && (
            <Alert severity='error' sx={{ borderRadius: '10px' }}>
              Could not save: {saveError}
            </Alert>
          )}

          {isEditing && (
            <Alert severity='info' sx={{ borderRadius: '10px' }}>
              Editing this artifact creates a new revision version while preserving original creator attribution and recording your edit summary into the audit history.
            </Alert>
          )}

          <FormControl fullWidth size='small'>
            <InputLabel id='acting-agent-label'>Acting Agent (Creator / Editor)</InputLabel>
            <Select
              labelId='acting-agent-label'
              value={modalAgentId}
              label='Acting Agent (Creator / Editor)'
              onChange={(e) => setModalAgentId(e.target.value)}
            >
              {actorOptions.map((opt) => (
                <MenuItem key={opt.id} value={opt.id}>
                  {opt.label}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          <TextField
            fullWidth
            size='small'
            label='Artifact Title'
            value={modalTitle}
            onChange={(e) => setModalTitle(e.target.value)}
            placeholder='e.g., Lead Architecture Specification: SCIM Broker'
          />

          <TextField
            fullWidth
            size='small'
            label='Tags (comma-separated)'
            value={modalTags}
            onChange={(e) => setModalTags(e.target.value)}
            placeholder='architecture, spec, zero-trust, contracts'
          />

          {isEditing && (
            <TextField
              fullWidth
              size='small'
              label='Change Summary (Why this agent edited it)'
              value={modalChangeSummary}
              onChange={(e) => setModalChangeSummary(e.target.value)}
              placeholder='e.g., Added Zero Standing Privilege (ZSP) 300s TTL constraint and audit logging'
            />
          )}

          <TextField
            fullWidth
            multiline
            rows={10}
            label='Artifact Specification Content (Markdown / Code / JSON)'
            value={modalContent}
            onChange={(e) => setModalContent(e.target.value)}
            placeholder='# Document Title&#10;## 1. Overview&#10;Write detailed specification or code contracts here...'
            InputProps={{
              sx: { fontFamily: 'monospace', fontSize: '0.85rem' },
            }}
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setOpenModal(false)} sx={{ textTransform: 'none' }}>
            Cancel
          </Button>
          <Button
            variant='contained'
            color='primary'
            disabled={isSaving || !modalTitle.trim() || !modalContent.trim()}
            onClick={handleSave}
            startIcon={isSaving ? <CircularProgress size={14} /> : isEditing ? <EditRoundedIcon /> : <AddCircleOutlineRoundedIcon />}
            sx={{ textTransform: 'none', fontWeight: 700 }}
          >
            {isSaving ? 'Saving...' : isEditing ? 'Save Revision' : 'Create Artifact'}
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
};
