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
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import DeleteSweepRoundedIcon from '@mui/icons-material/DeleteSweepRounded';
import PsychologyRoundedIcon from '@mui/icons-material/PsychologyRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import SpeedRoundedIcon from '@mui/icons-material/SpeedRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import HealthAndSafetyRoundedIcon from '@mui/icons-material/HealthAndSafetyRounded';
import AddCircleOutlineRoundedIcon from '@mui/icons-material/AddCircleOutlineRounded';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import UploadFileRoundedIcon from '@mui/icons-material/UploadFileRounded';
import SecurityRoundedIcon from '@mui/icons-material/SecurityRounded';
import AccountTreeRoundedIcon from '@mui/icons-material/AccountTreeRounded';
import CodeRoundedIcon from '@mui/icons-material/CodeRounded';
import BusinessCenterRoundedIcon from '@mui/icons-material/BusinessCenterRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { MEMORY_CATEGORIES, type MemoryCategory, type MnemoryHealthCheckResult } from '../../profiles/shared/mnemory_types.js';
import { agentOptions, resolveAgent, sameAgent } from '../data/agentDirectory.js';
import { MemorySnapshotApi } from '../services/memorySnapshotApi.js';
import { MemorySnapshotDialog } from './MemorySnapshotDialog.js';

/** Attribution used when the studio itself stores a fact, and the fallback before the agent list has loaded. */
const STUDIO_AGENT_ID = 'corporate-matrix-studio';

/** Round-trip target for a memory lookup. */
const LATENCY_SLA_MS = 180;

/** `architectural_decision` -> "Architectural Decision". */
const categoryLabel = (category: string) => category.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

const CATEGORY_ICONS: Record<string, React.ReactElement> = {
  architectural_decision: <AccountTreeRoundedIcon fontSize='small' sx={{ color: 'info.main' }} />,
  security_policy: <SecurityRoundedIcon fontSize='small' sx={{ color: 'error.main' }} />,
  codebase_convention: <CodeRoundedIcon fontSize='small' sx={{ color: 'warning.main' }} />,
  business_rule: <BusinessCenterRoundedIcon fontSize='small' sx={{ color: 'success.main' }} />,
  general: <PsychologyRoundedIcon fontSize='small' sx={{ color: 'primary.main' }} />,
};

export const MnemoryHubCard: React.FC = () => {
  const mnemories = useAgentPipelineStore((state) => state.mnemories);
  const mnemoryLatencyMs = useAgentPipelineStore((state) => state.mnemoryLatencyMs);
  const mnemoryEndpoint = useAgentPipelineStore((state) => state.mnemoryEndpoint);
  const mnemoryConnected = useAgentPipelineStore((state) => state.mnemoryConnected);
  const mnemoryError = useAgentPipelineStore((state) => state.mnemoryError);
  const isLoadingMnemories = useAgentPipelineStore((state) => state.isLoadingMnemories);
  const isMnemorySearching = useAgentPipelineStore((state) => state.isMnemorySearching);
  const mnemorySearchResults = useAgentPipelineStore((state) => state.mnemorySearchResults);
  const mnemorySelectedAgent = useAgentPipelineStore((state) => state.mnemorySelectedAgent);
  const setMnemorySelectedAgent = useAgentPipelineStore((state) => state.setMnemorySelectedAgent);
  const refreshMnemories = useAgentPipelineStore((state) => state.refreshMnemories);
  const searchMnemories = useAgentPipelineStore((state) => state.searchMnemories);
  const storeMnemory = useAgentPipelineStore((state) => state.storeMnemory);
  const runMnemoryHealthCheck = useAgentPipelineStore((state) => state.runMnemoryHealthCheck);
  const deleteMnemory = useAgentPipelineStore((state) => state.deleteMnemory);
  const hardResetMemory = useAgentPipelineStore((state) => state.hardResetMemory);
  const catalog = useAgentPipelineStore((state) => state.catalog);

  // Hard reset: a dialog that wants the word RESET typed, so it cannot be done by a stray click
  const [openResetModal, setOpenResetModal] = useState(false);
  const [resetWord, setResetWord] = useState('');
  const [isResetting, setIsResetting] = useState(false);
  const [resetNotice, setResetNotice] = useState<string | null>(null);

  const handleHardReset = async () => {
    setIsResetting(true);
    try {
      const result = await hardResetMemory();
      if (result) {
        const { memories, artifacts, lessons } = result.removed;
        setResetNotice(`Memory wiped: ${memories} memories, ${artifacts} artifacts and ${lessons} lessons removed.`);
        setOpenResetModal(false);
        setResetWord('');
      }
    } finally {
      setIsResetting(false);
    }
  };

  const [queryText, setQueryText] = useState('');
  const [openAddModal, setOpenAddModal] = useState(false);
  const [newContent, setNewContent] = useState('');
  const [newCategory, setNewCategory] = useState<MemoryCategory>('architectural_decision');
  const [newAgentId, setNewAgentId] = useState(STUDIO_AGENT_ID);
  const [isAdding, setIsAdding] = useState(false);

  const [healthResult, setHealthResult] = useState<MnemoryHealthCheckResult | null>(null);
  const [isHealthChecking, setIsHealthChecking] = useState(false);
  const [openImportModal, setOpenImportModal] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  const handleExportSnapshot = async () => {
    setIsExporting(true);
    try {
      const { fileName } = await MemorySnapshotApi.downloadExport(mnemorySelectedAgent);
      setResetNotice(`Exported memory snapshot: ${fileName}`);
    } finally {
      setIsExporting(false);
    }
  };

  useEffect(() => {
    refreshMnemories();
  }, [refreshMnemories]);

  const handleSearch = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    searchMnemories(queryText);
  };

  const handleSaveMemory = async () => {
    if (!newContent.trim()) return;
    setIsAdding(true);
    try {
      // The dialog stays open, with what was typed, when the backend refuses (the reason is shown above the list)
      if (await storeMnemory(newContent.trim(), newCategory, newAgentId)) {
        setNewContent('');
        setOpenAddModal(false);
      }
    } finally {
      setIsAdding(false);
    }
  };

  const handleHealthCheck = async () => {
    setIsHealthChecking(true);
    try {
      setHealthResult(await runMnemoryHealthCheck());
    } finally {
      setIsHealthChecking(false);
    }
  };

  // Every agent the backend defines, plus any agent the stored memories already name
  const scopeOptions = useMemo(
    () => [
      { id: 'all', label: 'All Agents' },
      ...agentOptions(catalog, [...mnemories, ...mnemorySearchResults].map((m) => m.agentId)),
    ],
    [catalog, mnemories, mnemorySearchResults]
  );
  const targetOptions = useMemo(() => agentOptions(catalog, [newAgentId]), [catalog, newAgentId]);

  // The scope applies to the plain list too, not only to a recall
  const displayedMemories = (queryText.trim() ? mnemorySearchResults : mnemories).filter(
    (m) => mnemorySelectedAgent === 'all' || sameAgent(catalog, m.agentId, mnemorySelectedAgent)
  );

  const handleOpenAdd = () => {
    setNewAgentId(catalog?.agents[0]?.definition ?? STUDIO_AGENT_ID);
    setOpenAddModal(true);
  };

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
      {/* Top Banner */}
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
              background: 'linear-gradient(135deg, #6366f1 0%, #a855f7 100%)',
              color: '#ffffff',
              boxShadow: '0 4px 12px rgba(99, 102, 241, 0.4)',
            }}
          >
            <PsychologyRoundedIcon sx={{ fontSize: 28 }} />
          </Box>
          <Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
              <Typography variant='h6' sx={{ fontWeight: 800, letterSpacing: '-0.01em' }}>
                Mnemory Agent Memory Hub
              </Typography>
              <Chip
                label='MCP Native Protocol'
                size='small'
                color='primary'
                variant='outlined'
                sx={{ fontSize: '0.7rem', fontWeight: 700 }}
              />
            </Box>
            <Typography variant='caption' sx={{ color: 'text.secondary' }}>
              Persistent cross-session cognitive facts &amp; zero-trust context deduping{mnemoryEndpoint && <> &bull; {mnemoryEndpoint}</>}
            </Typography>
          </Box>
        </Box>

        {/* Status badges */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
          <Chip
            icon={<SpeedRoundedIcon />}
            label={mnemoryLatencyMs === null ? 'Latency: not measured yet' : `${mnemoryLatencyMs}ms (SLA < ${LATENCY_SLA_MS}ms)`}
            size='small'
            color={mnemoryLatencyMs === null ? 'default' : mnemoryLatencyMs < LATENCY_SLA_MS ? 'success' : 'warning'}
            variant='outlined'
            sx={{ fontWeight: 600, fontSize: '0.75rem' }}
          />
          <Chip
            label={mnemoryConnected ? 'Mnemory service: reachable' : 'Mnemory service: offline (local store)'}
            size='small'
            color={mnemoryConnected ? 'success' : 'warning'}
            sx={{ fontWeight: 700, fontSize: '0.75rem' }}
          />
          <Button
            size='small'
            variant='outlined'
            startIcon={isHealthChecking ? <CircularProgress size={14} /> : <HealthAndSafetyRoundedIcon />}
            onClick={handleHealthCheck}
            sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem' }}
          >
            Consistency Check (fsck)
          </Button>
          <Button
            size='small'
            variant='outlined'
            startIcon={isExporting ? <CircularProgress size={14} /> : <DownloadRoundedIcon />}
            disabled={isExporting}
            onClick={() => void handleExportSnapshot()}
            sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem' }}
          >
            Export JSON
          </Button>
          <Button
            size='small'
            variant='outlined'
            startIcon={<UploadFileRoundedIcon />}
            onClick={() => setOpenImportModal(true)}
            sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem' }}
          >
            Import Snapshot
          </Button>
          <Button
            size='small'
            variant='contained'
            color='primary'
            startIcon={<AddCircleOutlineRoundedIcon />}
            onClick={handleOpenAdd}
            sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem', fontWeight: 600 }}
          >
            Store Memory Fact
          </Button>
          <Button
            size='small'
            variant='outlined'
            color='error'
            startIcon={<DeleteSweepRoundedIcon />}
            onClick={() => {
              setResetWord('');
              setOpenResetModal(true);
            }}
            sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem', fontWeight: 600 }}
          >
            Hard Reset
          </Button>
        </Box>
      </Box>

      {resetNotice && (
        <Alert severity='success' onClose={() => setResetNotice(null)} sx={{ mb: 2.5, borderRadius: '12px' }}>
          {resetNotice}
        </Alert>
      )}

      {/* Health Check Alert if Run */}
      {healthResult && (
        <Alert
          severity={healthResult.passed ? 'success' : 'warning'}
          onClose={() => setHealthResult(null)}
          sx={{ mb: 2.5, borderRadius: '12px' }}
        >
          <Typography variant='body2' sx={{ fontWeight: 600 }}>
            Mnemory Health Status: {healthResult.passed ? 'PASSED (0 ANOMALIES)' : `ACTION REQUIRED (${healthResult.issues.length} ${healthResult.issues.length === 1 ? 'issue' : 'issues'})`}
          </Typography>
          {healthResult.issues.map((issue) => (
            <Typography key={issue} variant='caption' component='div'>
              &bull; {issue}
            </Typography>
          ))}
          <Typography variant='caption'>
            Checked {healthResult.totalMemories} memories &bull; {healthResult.duplicateCount} duplicate conflicts &bull; {healthResult.contradictionCount} contradictions &bull; Injection detected: {healthResult.promptInjectionDetected ? 'BLOCKED' : 'None'} &bull; {new Date(healthResult.auditTimestamp).toLocaleTimeString()}
          </Typography>
        </Alert>
      )}

      {mnemoryError && (
        <Alert
          severity='error'
          action={
            <Button color='inherit' size='small' onClick={() => refreshMnemories()}>
              Try again
            </Button>
          }
          sx={{ mb: 2.5, borderRadius: '12px' }}
        >
          {mnemoryError}
        </Alert>
      )}

      {/* Search & Filter Toolbar */}
      <Box
        component='form'
        onSubmit={handleSearch}
        sx={{
          display: 'flex',
          gap: 1.5,
          flexDirection: { xs: 'column', sm: 'row' },
          alignItems: 'center',
          mb: 3,
        }}
      >
        <TextField
          fullWidth
          size='small'
          placeholder='Semantic search agent memories (e.g., "audit queue", "CISO policy", "DAG verify", "180ms SLA")...'
          value={queryText}
          onChange={(e) => setQueryText(e.target.value)}
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position='start'>
                  <SearchRoundedIcon sx={{ color: 'text.secondary' }} />
                </InputAdornment>
              ),
            },
          }}
          sx={{
            '& .MuiOutlinedInput-root': {
              borderRadius: '12px',
              backgroundColor: 'rgba(15, 23, 42, 0.6)',
            },
          }}
        />

        <FormControl size='small' sx={{ minWidth: 180 }}>
          <InputLabel id='mnemory-agent-filter-label'>Agent Scope</InputLabel>
          <Select
            labelId='mnemory-agent-filter-label'
            value={mnemorySelectedAgent}
            label='Agent Scope'
            onChange={(e) => {
              setMnemorySelectedAgent(e.target.value);
              searchMnemories(queryText);
            }}
            sx={{ borderRadius: '12px', backgroundColor: 'rgba(15, 23, 42, 0.6)' }}
          >
            {scopeOptions.map((opt) => (
              <MenuItem key={opt.id} value={opt.id}>
                {opt.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        <Button
          type='submit'
          variant='contained'
          color='secondary'
          disabled={isMnemorySearching}
          startIcon={isMnemorySearching ? <CircularProgress size={16} color='inherit' /> : <SearchRoundedIcon />}
          sx={{
            px: 3,
            py: 1,
            borderRadius: '12px',
            textTransform: 'none',
            fontWeight: 700,
            whiteSpace: 'nowrap',
          }}
        >
          {isMnemorySearching ? 'Recalling...' : 'Recall'}
        </Button>

        <Button
          variant='outlined'
          startIcon={<SyncRoundedIcon />}
          onClick={() => {
            setQueryText('');
            refreshMnemories();
          }}
          sx={{
            borderRadius: '12px',
            textTransform: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          Reset
        </Button>
      </Box>

      {/* Memory Cards Display */}
      {displayedMemories.length === 0 ? (
        <Box
          sx={{
            py: 4,
            textAlign: 'center',
            borderRadius: '14px',
            border: '1px dashed',
            borderColor: 'divider',
            backgroundColor: 'rgba(15, 23, 42, 0.3)',
          }}
        >
          {isLoadingMnemories ? (
            <CircularProgress size={28} aria-label='Loading memories' />
          ) : (
            <>
              <PsychologyRoundedIcon sx={{ fontSize: 36, color: 'text.disabled', mb: 1 }} />
              <Typography variant='body1' sx={{ fontWeight: 600, color: 'text.secondary' }}>
                {mnemories.length === 0 ? 'No memories are stored yet' : 'No agent memories match the current query'}
              </Typography>
              <Typography variant='caption' sx={{ color: 'text.disabled' }}>
                {mnemories.length === 0 ? 'Store a cognitive fact above, or let the agents remember as they work.' : 'Try broadening search terms, or pick another agent scope.'}
              </Typography>
            </>
          )}
        </Box>
      ) : (
        <Grid container spacing={2}>
          {displayedMemories.map((mem) => {
            const agentLabel = resolveAgent(catalog, mem.agentId).label;
            return (
              <Grid size={{ xs: 12, md: 6 }} key={mem.id}>
                <Paper
                  elevation={0}
                  sx={{
                    p: 2,
                    height: '100%',
                    borderRadius: '14px',
                    border: '1px solid',
                    borderColor: 'rgba(255, 255, 255, 0.08)',
                    backgroundColor: 'rgba(15, 23, 42, 0.5)',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    transition: 'all 0.2s ease-in-out',
                    '&:hover': {
                      borderColor: 'rgba(99, 102, 241, 0.4)',
                      transform: 'translateY(-2px)',
                      boxShadow: '0 6px 20px rgba(0, 0, 0, 0.25)',
                    },
                  }}
                >
                  <Box>
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 1 }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        {CATEGORY_ICONS[mem.category] || <PsychologyRoundedIcon fontSize='small' />}
                        <Chip
                          label={categoryLabel(mem.category).toUpperCase()}
                          size='small'
                          sx={{ fontSize: '0.65rem', fontWeight: 700 }}
                        />
                      </Box>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                        <Chip
                          label={agentLabel}
                          size='small'
                          variant='outlined'
                          color='primary'
                          sx={{ fontSize: '0.65rem', fontWeight: 600 }}
                        />
                        <Tooltip title='Delete this memory'>
                          <IconButton size='small' aria-label='Delete memory' onClick={() => void deleteMnemory(mem.id)}>
                            <DeleteOutlineRoundedIcon fontSize='small' />
                          </IconButton>
                        </Tooltip>
                      </Box>
                    </Box>

                    <Typography variant='body2' sx={{ color: 'text.primary', lineHeight: 1.5, mt: 1 }}>
                      {mem.content}
                    </Typography>
                  </Box>

                  <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mt: 2, pt: 1, borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                    <Typography variant='caption' sx={{ color: 'text.disabled', fontFamily: 'monospace' }}>
                      ID: {mem.id.slice(0, 16)}...
                    </Typography>
                    <Typography variant='caption' sx={{ color: 'text.secondary' }}>
                      {new Date(mem.createdAt).toLocaleDateString()} {new Date(mem.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </Typography>
                  </Box>
                </Paper>
              </Grid>
            );
          })}
        </Grid>
      )}

      {/* Import Snapshot Dialog */}
      <MemorySnapshotDialog
        open={openImportModal}
        onClose={() => setOpenImportModal(false)}
        onImported={() => refreshMnemories()}
      />

      {/* Hard Reset Dialog */}
      <Dialog open={openResetModal} onClose={() => !isResetting && setOpenResetModal(false)} maxWidth='xs' fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>Wipe all agent memory?</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          <Typography variant='body2' color='text.secondary'>
            This permanently removes every memory, every stored artifact (PRDs, specs, design tokens) and the lessons earlier runs
            learned, including the built-in starter memories. It cannot be undone. To remove just one, use the bin on its card.
          </Typography>
          <TextField
            size='small'
            autoFocus
            label='Type RESET to confirm'
            value={resetWord}
            onChange={(e) => setResetWord(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && resetWord === 'RESET' && !isResetting) void handleHardReset();
            }}
          />
        </DialogContent>
        <DialogActions sx={{ p: 2.5, pt: 0 }}>
          <Button onClick={() => setOpenResetModal(false)} disabled={isResetting} sx={{ textTransform: 'none' }}>
            Cancel
          </Button>
          <Button
            variant='contained'
            color='error'
            disabled={resetWord !== 'RESET' || isResetting}
            onClick={handleHardReset}
            startIcon={isResetting ? <CircularProgress size={16} color='inherit' /> : <DeleteSweepRoundedIcon />}
            sx={{ textTransform: 'none', fontWeight: 700 }}
          >
            {isResetting ? 'Wiping...' : 'Wipe everything'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Add Memory Dialog */}
      <Dialog
        open={openAddModal}
        onClose={() => setOpenAddModal(false)}
        maxWidth='sm'
        fullWidth
        slotProps={{
          paper: {
            sx: {
              borderRadius: '16px',
              backgroundColor: '#0f172a',
              border: '1px solid rgba(129, 140, 248, 0.3)',
            },
          },
        }}
      >
        <DialogTitle sx={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <PsychologyRoundedIcon sx={{ color: 'primary.main' }} />
          Store Memory Fact into Mnemory MCP
        </DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2.5, pt: 2 }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>
            Store an immutable or mutable cognitive fact that will be automatically indexed, deduplicated, and resolved across agent workflows.
          </Typography>

          <Grid container spacing={2}>
            <Grid size={{ xs: 12, sm: 6 }}>
              <FormControl fullWidth size='small'>
                <InputLabel id='dialog-agent-select'>Target Agent</InputLabel>
                <Select
                  labelId='dialog-agent-select'
                  value={newAgentId}
                  label='Target Agent'
                  onChange={(e) => setNewAgentId(e.target.value)}
                  sx={{ borderRadius: '10px' }}
                >
                  {targetOptions.map((opt) => (
                    <MenuItem key={opt.id} value={opt.id}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <FormControl fullWidth size='small'>
                <InputLabel id='dialog-category-select'>Fact Category</InputLabel>
                <Select
                  labelId='dialog-category-select'
                  value={newCategory}
                  label='Fact Category'
                  onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
                  sx={{ borderRadius: '10px' }}
                >
                  {MEMORY_CATEGORIES.map((category) => (
                    <MenuItem key={category} value={category}>
                      {categoryLabel(category)}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Grid>
          </Grid>

          <TextField
            multiline
            rows={4}
            fullWidth
            placeholder='State the fact precisely (e.g., "The studio architecture enforces strict Zero-Trust SLA verification under 180ms for all agent queries.").'
            value={newContent}
            onChange={(e) => setNewContent(e.target.value)}
            sx={{
              '& .MuiOutlinedInput-root': {
                borderRadius: '12px',
              },
            }}
          />
        </DialogContent>
        <DialogActions sx={{ p: 2.5, pt: 0 }}>
          <Button onClick={() => setOpenAddModal(false)} sx={{ textTransform: 'none' }}>
            Cancel
          </Button>
          <Button
            variant='contained'
            color='primary'
            disabled={!newContent.trim() || isAdding}
            onClick={handleSaveMemory}
            startIcon={isAdding ? <CircularProgress size={16} /> : <AddCircleOutlineRoundedIcon />}
            sx={{ textTransform: 'none', borderRadius: '10px', fontWeight: 700 }}
          >
            {isAdding ? 'Storing...' : 'Store Memory Fact'}
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
};
export default MnemoryHubCard;
